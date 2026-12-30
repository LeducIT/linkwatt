// One run of the collector: `collector.ts` starts it. The instance holds the state and plans the calls.
// Everything printed goes through `collector-log.ts`, which only knows fixed messages.
import { chunkBundle } from '../src/domain/bundle.ts'
import type { CallResult, Coverage, PlannedCall } from '../src/domain/collection.ts'
import { meterFingerprint, METER_HEADER } from '../src/domain/meter.ts'
import { meterDatasets } from '../src/domain/readings.ts'
import { assertConsoRequest, ConsoError, fetchConso } from '../src/worker/ingest/conso.ts'
import { createLog, maskInActions, type Log, type Message, type Write } from './collector-log.ts'

const CONSO_BASE = 'https://conso.boris.sh'
const SECRETS = ['CONSO_API_TOKEN', 'CONSO_PRM', 'LINKWATT_PUSH_TOKEN', 'LINKWATT_URL'] as const
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const INSTANCE_TIMEOUT_MS = 20_000
/** For the instance only, whose requests are safe to repeat. Conso API is never called again. */
const RETRY_DELAYS_MS = [2_000, 5_000]

type Env = Record<string, string | undefined>
export type Io = {
  fetcher?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  write?: Write
}
type Network = Required<Pick<Io, 'fetcher' | 'sleep'>>

type Line = [message: Message, status?: number]

/** Ends the run with these messages. Any other error is reported as unexpected. */
class Failure extends Error {
  readonly lines: Line[]
  constructor(...lines: Line[]) {
    super()
    this.lines = lines
  }
}

type Config = { token: string; prm: string; pushToken: string; origin: string }

function readConfig(values: Record<(typeof SECRETS)[number], string>): Config {
  const url = URL.canParse(values.LINKWATT_URL) ? new URL(values.LINKWATT_URL) : null
  if (
    // Visible ASCII only: anything else cannot be sent in a header.
    !/^[!-~]+$/.test(values.CONSO_API_TOKEN) ||
    !/^\d{14}$/.test(values.CONSO_PRM) ||
    !/^lw_[\w-]+$/.test(values.LINKWATT_PUSH_TOKEN) ||
    url?.href !== `${url?.origin}/` ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
  ) {
    throw new Failure(['invalid'])
  }
  return {
    token: values.CONSO_API_TOKEN,
    prm: values.CONSO_PRM,
    pushToken: values.LINKWATT_PUSH_TOKEN,
    origin: url.origin,
  }
}

type Answer = { status: number; body: unknown }

/** The requests to the instance. Its answers are read, and never printed. */
function connect(config: Config, fingerprint: string, io: Network) {
  const headers = {
    Authorization: `Bearer ${config.pushToken}`,
    'Content-Type': 'application/json',
    [METER_HEADER]: fingerprint,
  }
  /** Null when no usable answer came back. */
  const once = async (path: string, body?: unknown): Promise<Answer | null> => {
    try {
      const response = await io.fetcher(new URL(path, config.origin), {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(INSTANCE_TIMEOUT_MS),
      })
      const text = await response.text()
      try {
        return { status: response.status, body: JSON.parse(text) }
      } catch {
        return { status: response.status, body: null }
      }
    } catch {
      return null
    }
  }
  const patiently = async (path: string, body?: unknown): Promise<Answer | null> => {
    for (let attempt = 0; ; attempt++) {
      const answer = await once(path, body)
      const delay = RETRY_DELAYS_MS[attempt]
      const transient = answer === null || answer.status === 429 || answer.status >= 500
      if (!transient || delay === undefined) return answer
      await io.sleep(delay)
    }
  }
  return { once, patiently }
}

function errorCode(answer: Answer | null): string {
  const body = answer?.body
  return typeof body === 'object' && body && 'error' in body ? String(body.error) : ''
}

/** What failed, then why when the answer tells. */
function explain(failed: Message, answer: Answer | null): Line[] {
  if (answer === null) return [[failed], ['unreachable']]
  const { status } = answer
  const line: Line = [failed, status]
  if (status >= 300 && status < 400) return [line, ['redirected']]
  if (status === 401 || status === 403) return [line, ['tokenRefused']]
  return errorCode(answer) === 'other_meter' ? [line, ['otherMeter']] : [line]
}

function readCoverage(answer: Answer | null): Coverage {
  const body = answer?.body as Partial<Coverage> | null | undefined
  if (
    answer?.status !== 200 ||
    !body?.budget ||
    !body.ban ||
    !Array.isArray(body.next) ||
    !Array.isArray(body.datasets)
  ) {
    throw new Failure(...explain('coverageFailed', answer))
  }
  return body as Coverage
}

/** What a refused reservation means for the run. None of them is a failure of this run. */
const REFUSALS = new Map<string, Message>([
  ['paused', 'paused'],
  ['budget_used', 'budgetUsed'],
  ['busy', 'busy'],
  ['already_asked', 'alreadyAsked'],
  ['banned', 'backOff'],
])

/** How Conso API answered, for the instance and for the log. */
function classify(error: unknown): { result: CallResult; status: number; line: Line } {
  if (!(error instanceof ConsoError)) {
    return { result: 'error', status: 0, line: ['upstreamUnreachable'] }
  }
  const { status, blocked, unavailable } = error
  if (blocked) return { result: 'blocked', status, line: ['upstreamRefused', status] }
  if (status === 401) return { result: 'unauthorized', status, line: ['upstreamToken', status] }
  // JSON that is not the answer to the question.
  const line: Line = status < 300 ? ['upstreamInvalid'] : ['upstreamFailed', status]
  return { result: unavailable ?? 'error', status, line }
}

async function collect(config: Config, io: Network, log: Log, mask: boolean, write?: Write) {
  const fingerprint = await meterFingerprint(config.prm)
  if (mask) {
    // GitHub hides the secrets as they were typed. This adds what is derived from them.
    const { token, prm, pushToken, origin } = config
    maskInActions([token, prm, pushToken, origin, new URL(origin).host, fingerprint], write)
  }
  const instance = connect(config, fingerprint, io)
  const coverage = readCoverage(await instance.patiently('/api/ingest/coverage'))
  const { budget, ban, busy, next } = coverage

  if (budget.limit === 0) return log('paused')
  if (ban.active && !ban.ignored) {
    // The owner has something to do about the first one. The other was reported when it happened.
    if (ban.by === 'worker') throw new Failure(['workerBan'])
    return log('backOff')
  }
  if (busy) return log('busy')
  if (budget.remaining === 0) return log('budgetUsed')
  if (next.length === 0) return log('nothing')

  /** First day of the range that was refused as too old, per dataset. */
  const tooOld = new Map<string, string>()
  for (const call of next) {
    // What is older than a refused range would be refused too. Newer days are still asked for.
    if (call.end <= (tooOld.get(call.dataset) ?? '')) continue
    const after = await collectOne(call, config, instance, io.fetcher, log)
    if (after === 'stop') return
    if (after === 'out_of_history' && call.start > (tooOld.get(call.dataset) ?? '')) {
      tooOld.set(call.dataset, call.start)
    }
  }
  log('ok')
}

/**
 * Reserves, fetches, stores and reports one call. Throws when the run has failed. What the call
 * brought is not printed: how much Enedis holds is already personal.
 */
async function collectOne(
  call: PlannedCall,
  { token, prm }: Config,
  instance: ReturnType<typeof connect>,
  fetcher: typeof fetch,
  log: Log,
): Promise<'next' | 'out_of_history' | 'stop'> {
  const { dataset, start, end, lane } = call
  const request = { base: CONSO_BASE, token, prm, dataset, start, end }
  try {
    if (!meterDatasets.includes(dataset)) throw new Error()
    assertConsoRequest(request)
  } catch {
    // The instance suggested a call that Conso API would refuse.
    throw new Failure(['coverageFailed'])
  }

  // Sent once: if the answer is lost, the call may be counted, but it is not made.
  const reserved = await instance.once('/api/ingest/reserve', { dataset, start, end, lane })
  const { id } = (reserved?.body ?? {}) as { id?: unknown }
  if (reserved?.status !== 201 || typeof id !== 'string') {
    const refusal = REFUSALS.get(errorCode(reserved))
    if (reserved?.status !== 409 || !refusal) {
      throw new Failure(...explain('reservationFailed', reserved))
    }
    log(refusal)
    return 'stop'
  }
  const report = async (result: CallResult, status: number): Promise<Line[]> => {
    const answer = await instance.patiently('/api/ingest/outcome', { id, result, status })
    // Already closed: an earlier attempt got through, and its answer was lost.
    const recorded = answer?.status === 200 || errorCode(answer) === 'unknown_call'
    return recorded ? [] : explain('outcomeFailed', answer)
  }
  const finish = async (result: CallResult, status: number, ...lines: Line[]): Promise<void> => {
    const all = [...lines, ...(await report(result, status))]
    if (all.length > 0) throw new Failure(...all)
  }

  let body: unknown
  try {
    body = await fetchConso(request, fetcher)
  } catch (error) {
    const { result, status, line } = classify(error)
    const unavailable = result === 'no_data' || result === 'out_of_history'
    await finish(result, status, ...(unavailable ? [] : [line]))
    return result === 'out_of_history' ? result : 'next'
  }

  let chunks: ReturnType<typeof chunkBundle> = []
  try {
    chunks = chunkBundle({ [dataset]: body })
  } catch {
    await finish('error', 200, ['upstreamInvalid'])
  }
  const filled = chunks.filter((chunk) =>
    chunk[dataset]?.grandeur.some((entry) =>
      entry.points.some(({ d, v }) => Boolean(d) && v != null && v !== '' && Number.isFinite(Number(v))),
    ),
  )
  // An answer without a single value says the same as a refusal for lack of data.
  if (filled.length === 0) {
    await finish('no_data', 200)
    return 'next'
  }
  for (const chunk of filled) {
    const pushed = await instance.patiently('/api/ingest/push', chunk)
    if (pushed?.status !== 200) await finish('push_failed', 200, ...explain('pushFailed', pushed))
  }
  await finish('ok', 200)
  return 'next'
}

/** One run. Returns the exit code, and never throws. */
export async function runCollector(env: Env, io: Io = {}): Promise<number> {
  const { fetcher = fetch, write } = io
  const sleep = io.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = createLog(write)
  try {
    const values = Object.fromEntries(SECRETS.map((name) => [name, env[name]?.trim() ?? '']))
    const missing = SECRETS.filter((name) => !values[name])
    if (missing.length === SECRETS.length) {
      log('notConfigured')
      return 0
    }
    if (missing.length > 0) throw new Failure(['incomplete'])
    const config = readConfig(values as Record<(typeof SECRETS)[number], string>)
    await collect(config, { fetcher, sleep }, log, env.GITHUB_ACTIONS === 'true', write)
    return 0
  } catch (error) {
    const lines: Line[] = error instanceof Failure ? error.lines : [['unexpected']]
    for (const line of lines) log(...line)
    return 1
  }
}
