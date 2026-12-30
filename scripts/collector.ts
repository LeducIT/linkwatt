// Fetches from Conso API outside Cloudflare, and pushes to a Linkwatt instance. See docs/sync.md.
// Runs with plain Node 24 and no installed package: `node scripts/collector.ts`. Node only strips
// the types, so everything imported here keeps its `.ts` extension and uses no npm package.
//
// Its output can be public, for instance in GitHub Actions. Only fixed sentences, dataset names,
// counts and HTTP statuses may be printed: never an error, a URL, a body or a measure.
import { pathToFileURL } from 'node:url'
import { chunkBundle } from '../src/domain/bundle.ts'
import type { CallResult, Coverage, PlannedCall } from '../src/domain/collection.ts'
import { daysBetween } from '../src/domain/dates.ts'
import { meterFingerprint, METER_HEADER } from '../src/domain/meter.ts'
import { assertConsoRequest, ConsoError, fetchConso } from '../src/worker/ingest/conso.ts'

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
  log?: (line: string) => void
}

/** Carries a sentence that is safe to print. Any other error is reported as unexpected. */
class Failure extends Error {}

type Config = { token: string; prm: string; pushToken: string; origin: string }

function readConfig(values: Record<(typeof SECRETS)[number], string>): Config {
  const invalid = (name: string, expected: string) => new Failure(`${name} is invalid: ${expected}.`)
  if (/\s/.test(values.CONSO_API_TOKEN)) throw invalid('CONSO_API_TOKEN', 'it contains spaces')
  if (!/^\d{14}$/.test(values.CONSO_PRM)) throw invalid('CONSO_PRM', '14 digits expected')
  if (!/^lw_[\w-]+$/.test(values.LINKWATT_PUSH_TOKEN)) {
    throw invalid('LINKWATT_PUSH_TOKEN', 'a Linkwatt token starts with lw_')
  }
  const url = URL.canParse(values.LINKWATT_URL) ? new URL(values.LINKWATT_URL) : null
  const plain = url !== null && url.href === `${url.origin}/`
  if (
    !plain ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
  ) {
    throw invalid('LINKWATT_URL', 'an https:// origin without a path expected')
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
function connect(config: Config, fingerprint: string, io: Required<Io>) {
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

/** Why the instance did not do what was asked, in a sentence that says nothing about it. */
function explain(answer: Answer | null): string {
  if (answer === null) return 'The Linkwatt instance did not answer.'
  const { status } = answer
  if (status >= 300 && status < 400) {
    return 'Cloudflare Access stopped the request: the api/ingest path needs a Bypass policy.'
  }
  if (status === 401) return 'The Linkwatt instance refused LINKWATT_PUSH_TOKEN (HTTP 401).'
  if (status === 403) {
    return 'LINKWATT_PUSH_TOKEN needs the push scope, or the instance needs an update (HTTP 403).'
  }
  if (errorCode(answer) === 'other_meter') return 'The Linkwatt instance holds another meter.'
  if (status === 404 || status === 503) {
    return `The Linkwatt instance has no collector endpoint: update it (HTTP ${status}).`
  }
  return `Unexpected answer from the Linkwatt instance (HTTP ${status}).`
}

function readCoverage(answer: Answer | null): Coverage {
  const body = answer?.body as Partial<Coverage> | null | undefined
  if (answer?.status !== 200 || !body) throw new Failure(explain(answer))
  if (!body.budget || !body.ban || !Array.isArray(body.next) || !Array.isArray(body.datasets)) {
    throw new Failure('The Linkwatt instance sent an unreadable coverage.')
  }
  return body as Coverage
}

const WORKER_BAN =
  'Conso API refused the Worker, and its back-off also stops this collector. If the collector runs ' +
  'from another address, the owner can allow it: see "A ban received by the Worker" in docs/sync.md.'

/** What a refused reservation means for the run. None of them is a failure of this run. */
const REFUSALS: Record<string, string> = {
  paused: 'The collector is paused in the settings of the instance.',
  budget_used: 'The calls of the day are already used.',
  busy: 'Another call has not been reported yet: no call before tomorrow.',
  already_asked: 'These days were already asked for today.',
  banned: 'A back-off is in force after a refusal by Conso API.',
}

/** How Conso API answered, for the instance and for the log. */
function classify(error: unknown): { result: CallResult; status: number; text: string } {
  if (!(error instanceof ConsoError)) {
    return { result: 'error', status: 0, text: 'Conso API did not answer.' }
  }
  const { status, blocked, unavailable } = error
  if (blocked) {
    const text = `Conso API refused the call (HTTP ${status}). No call for several days.`
    return { result: 'blocked', status, text }
  }
  if (unavailable) return { result: unavailable, status, text: '' }
  if (status === 401) {
    return { result: 'unauthorized', status, text: 'Conso API refused CONSO_API_TOKEN (HTTP 401).' }
  }
  return { result: 'error', status, text: `Conso API failed (HTTP ${status}).` }
}

async function collect(config: Config, io: Required<Io>, warn: (line: string) => void, mask: boolean) {
  const { log } = io
  const fingerprint = await meterFingerprint(config.prm)
  if (mask) {
    // GitHub hides the secrets as they were typed. This adds what is derived from them.
    const { token, prm, pushToken, origin } = config
    for (const value of [token, prm, pushToken, origin, new URL(origin).host, fingerprint]) {
      log(`::add-mask::${value}`)
    }
  }
  const instance = connect(config, fingerprint, io)
  const coverage = readCoverage(await instance.patiently('/api/ingest/coverage'))
  const { budget, ban, busy, next } = coverage

  if (budget.limit === 0) return log(REFUSALS.paused)
  if (ban.active && !ban.ignored) {
    // The owner has something to do about the first one. The other was reported when it happened.
    if (ban.by === 'worker') throw new Failure(WORKER_BAN)
    return warn(REFUSALS.banned)
  }
  if (busy) return warn(REFUSALS.busy)
  if (budget.remaining === 0) return log(REFUSALS.budget_used)
  if (next.length === 0) return log('Nothing to fetch.')

  const exhausted = new Set<string>()
  for (const call of next) {
    // The other ranges of the run are older than the one that was refused as too old.
    if (exhausted.has(call.dataset)) continue
    const after = await collectOne(call, config, instance, io, warn)
    if (after === 'stop') return
    if (after === 'out_of_history') exhausted.add(call.dataset)
  }
  log('Done.')
}

/** Reserves, fetches, stores and reports one call. Throws when the run has failed. */
async function collectOne(
  call: PlannedCall,
  { token, prm }: Config,
  instance: ReturnType<typeof connect>,
  { fetcher, log }: Required<Io>,
  warn: (line: string) => void,
): Promise<'next' | 'out_of_history' | 'stop'> {
  const { dataset, start, end, lane } = call
  const request = { base: CONSO_BASE, token, prm, dataset, start, end }
  try {
    assertConsoRequest(request)
  } catch {
    throw new Failure('The Linkwatt instance suggested an invalid range.')
  }

  // Sent once: if the answer is lost, the call may be counted, but it is not made.
  const reserved = await instance.once('/api/ingest/reserve', { dataset, start, end, lane })
  const { id } = (reserved?.body ?? {}) as { id?: unknown }
  if (reserved?.status !== 201 || typeof id !== 'string') {
    const refusal = REFUSALS[errorCode(reserved)]
    if (reserved?.status !== 409 || !refusal) throw new Failure(explain(reserved))
    warn(refusal)
    return 'stop'
  }
  const report = async (result: CallResult, status: number) => {
    const answer = await instance.patiently('/api/ingest/outcome', { id, result, status })
    // Already closed: an earlier attempt got through, and its answer was lost.
    return answer?.status === 200 || errorCode(answer) === 'unknown_call'
  }
  const fail = async (result: CallResult, status: number, text: string): Promise<never> => {
    const recorded = await report(result, status)
    throw new Failure(recorded ? text : `${text} The instance could not record it.`)
  }

  let body: unknown
  try {
    body = await fetchConso(request, fetcher)
  } catch (error) {
    const { result, status, text } = classify(error)
    if (result !== 'no_data' && result !== 'out_of_history') return fail(result, status, text)
    if (!(await report(result, status))) throw new Failure('The instance did not record the call.')
    log(`${dataset}: Enedis has no data for this range.`)
    return result === 'no_data' ? 'next' : result
  }

  let chunks: ReturnType<typeof chunkBundle>
  try {
    chunks = chunkBundle({ [dataset]: body })
  } catch {
    return fail('error', 200, 'Conso API sent unreadable data.')
  }
  const filled = chunks.filter((chunk) => chunk[dataset]?.grandeur.some((entry) => entry.points.length))
  for (const [index, chunk] of filled.entries()) {
    const pushed = await instance.patiently('/api/ingest/push', chunk)
    if (pushed?.status !== 200) {
      return fail('push_failed', 200, `Push ${index + 1} of ${filled.length} failed. ${explain(pushed)}`)
    }
  }
  if (!(await report('ok', 200))) throw new Failure('The instance did not record the call.')
  log(
    filled.length === 0
      ? `${dataset}: nothing published yet.`
      : `${dataset}: ${daysBetween(start, end)} day(s) asked for, ${filled.length} push(es) stored.`,
  )
  return 'next'
}

/** One run. Returns the exit code, and never throws. */
export async function runCollector(env: Env, io: Io = {}): Promise<number> {
  const { fetcher = fetch, log = console.log } = io
  const sleep = io.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const inActions = env.GITHUB_ACTIONS === 'true'
  const annotate = (level: string) => (line: string) => log(inActions ? `::${level}::${line}` : line)
  try {
    const values = Object.fromEntries(SECRETS.map((name) => [name, env[name]?.trim() ?? '']))
    const missing = SECRETS.filter((name) => !values[name])
    if (missing.length === SECRETS.length) {
      log('The collector is not set up here: none of its secrets exists. Nothing to do.')
      return 0
    }
    if (missing.length > 0) throw new Failure(`Missing secrets: ${missing.join(', ')}.`)
    const config = readConfig(values as Record<(typeof SECRETS)[number], string>)
    await collect(config, { fetcher, sleep, log }, annotate('warning'), inActions)
    return 0
  } catch (error) {
    annotate('error')(error instanceof Failure ? error.message : 'Unexpected error.')
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCollector(process.env)
}
