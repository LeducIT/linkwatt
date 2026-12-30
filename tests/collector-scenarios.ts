// What can go wrong around the collector, with invented personal data in every answer and error.
// The tests read this table. The collector's own process also loads this file, with `--import`, to
// replace the network: no real request can leave. Plain Node runs it, so it imports nothing.

/** Every sentence that may be printed. Written again here so that a new one is a deliberate choice. */
export const allowedMessages = [
  'collector not configured',
  'configuration incomplete',
  'configuration invalid',
  'sync ok',
  'nothing to fetch',
  'collector paused',
  'daily budget used',
  'another call is pending',
  'already asked today',
  'back-off active',
  'worker ban active',
  'coverage failed',
  'reservation failed',
  'push failed',
  'outcome not recorded',
  'instance unreachable',
  'instance redirected the request',
  'push token refused',
  'meter mismatch',
  'upstream refused',
  'upstream token refused',
  'upstream failed',
  'upstream unreachable',
  'upstream data invalid',
  'runtime warning',
  'run interrupted',
  'unexpected error',
]

export const isAllowed = (line: string) => allowedMessages.includes(line.replace(/ \([1-5]xx\)$/, ''))

export const fakeSecrets = {
  CONSO_API_TOKEN: 'fake-conso-token%41',
  CONSO_PRM: '00000000000000',
  LINKWATT_PUSH_TOKEN: 'lw_fake-push-token',
  LINKWATT_URL: 'https://linkwatt.example.com',
}

const NAME = 'Camille Example'
const DATE = '2026-01-07'
const WATTS = '4321'
/** Personal-looking text, spread over several lines as an error page or a stack would be. */
const PRIVATE = `${NAME}, 12 rue Exemple, ${WATTS} W on ${DATE}
${Object.values(fakeSecrets).join('\n')}
https://conso.boris.sh/api/x?pointId=${fakeSecrets.CONSO_PRM}&dateDebut=${DATE}`
/** None of these may ever be printed. */
export const privateParts = [
  ...Object.values(fakeSecrets),
  ...[NAME, 'Exemple', WATTS, DATE, 'example.com', 'boris.sh', 'pointId'],
]

type Step = 'coverage' | 'reserve' | 'conso' | 'push' | 'outcome'
/** Replaces the answer to a step. `count` is 1 for its first request. */
type Answers = Partial<Record<Step, (count: number) => Response | Promise<Response> | undefined>>
type Scenario = { answers: Answers; output: string[]; code: number }

const json = (body: object | null, status = 200) => Response.json(body, { status })
const html = (status: number) => new Response(`<html>${PRIVATE}</html>`, { status })
const redirect = () =>
  new Response(PRIVATE, { status: 302, headers: { Location: `https://login.example.com/${DATE}` } })
/** Its parse error quotes the text. */
const malformed = (status = 200) => new Response(`${NAME} {"v":"${WATTS}"`, { status })
const cutShort = () =>
  new Response(
    new ReadableStream({
      start: (stream) => stream.error(new Error(PRIVATE)),
    }),
  )
const network = (): never => {
  throw new TypeError(`fetch failed ${PRIVATE}`, { cause: new Error(PRIVATE) })
}
const timeout = (): never => {
  throw new DOMException(PRIVATE, 'TimeoutError')
}
const refused = (error: string, status = 409) => json({ error, detail: PRIVATE }, status)
const enedis = (status: number, error: string) =>
  json({ message: PRIVATE, error: { error, error_description: PRIVATE } }, status)
const never = () => new Promise<Response>(() => {})

const plan = { dataset: 'load_curve', lane: 'recent', start: '2026-01-05', end: '2026-01-12' }
const coverage = (change: object = {}) =>
  json({
    today: '2026-01-12',
    budget: { limit: 3, used: 0, remaining: 3 },
    busy: false,
    ban: { active: false, until: null, by: null, ignored: false },
    datasets: [],
    next: [plan],
    note: PRIVATE,
    ...change,
  })
const ban = (by: string) =>
  coverage({ ban: { active: true, until: `${DATE}T08:00:00Z`, by, ignored: false } })

/** Seven half-hourly days, sent in three pushes. */
const curve = (points = 48): object => ({
  idPrm: fakeSecrets.CONSO_PRM,
  owner: PRIVATE,
  grandeur: [
    {
      grandeurMetier: 'CONS',
      grandeurPhysique: 'PA',
      unite: 'W',
      points: Array.from({ length: 7 * points }, (_, i) => {
        const minutes = (i % points) * 30
        const time = [Math.floor(minutes / 60) % 24, minutes % 60, 0]
        const clock = time.map((part) => String(part).padStart(2, '0')).join(':')
        return { v: WATTS, d: `2026-01-${String(5 + Math.floor(i / points)).padStart(2, '0')} ${clock}` }
      }),
    },
  ],
})

const usual: Required<Answers> = {
  coverage: () => coverage(),
  reserve: () => json({ id: '00000000-0000-4000-8000-000000000000', note: PRIVATE }, 201),
  conso: () => json(curve()),
  push: () => json({ stored: { load_curve: 144 }, note: PRIVATE }),
  outcome: () => json({ ok: true, note: PRIVATE }),
}

const ends = (answers: Answers, ...output: string[]): Scenario => ({ answers, output, code: 0 })
const fails = (answers: Answers, ...output: string[]): Scenario => ({ answers, output, code: 1 })
const signal = (name: NodeJS.Signals, code: number): Scenario => ({
  answers: {
    conso: () => {
      setInterval(() => {}, 1000)
      process.kill(process.pid, name)
      return never()
    },
  },
  output: ['run interrupted'],
  code,
})

export const scenarios: Record<string, Scenario> = {
  'a successful run': ends({}, 'sync ok'),
  'an empty answer': ends({ conso: () => json({ note: PRIVATE, grandeur: [] }) }, 'sync ok'),
  'nothing missing': ends({ coverage: () => coverage({ next: [] }) }, 'nothing to fetch'),
  'a paused collector': ends(
    { coverage: () => coverage({ budget: { limit: 0, used: 0, remaining: 0 } }) },
    'collector paused',
  ),
  'a used budget': ends(
    { coverage: () => coverage({ budget: { limit: 3, used: 3, remaining: 0 } }) },
    'daily budget used',
  ),
  'a pending call': ends({ coverage: () => coverage({ busy: true }) }, 'another call is pending'),
  'a back-off': ends({ coverage: () => ban('collector') }, 'back-off active'),
  'a ban of the Worker': fails({ coverage: () => ban('worker') }, 'worker ban active'),

  'coverage: 502 page': fails({ coverage: () => html(502) }, 'coverage failed (5xx)'),
  'coverage: redirect': fails(
    { coverage: redirect },
    'coverage failed (3xx)',
    'instance redirected the request',
  ),
  'coverage: 401': fails(
    { coverage: () => refused(PRIVATE, 401) },
    'coverage failed (4xx)',
    'push token refused',
  ),
  'coverage: 403': fails({ coverage: () => html(403) }, 'coverage failed (4xx)', 'push token refused'),
  'coverage: other meter': fails(
    { coverage: () => refused('other_meter') },
    'coverage failed (4xx)',
    'meter mismatch',
  ),
  'coverage: malformed JSON': fails({ coverage: () => malformed() }, 'coverage failed (2xx)'),
  'coverage: another shape': fails({ coverage: () => json({ note: PRIVATE }) }, 'coverage failed (2xx)'),
  'coverage: network error': fails({ coverage: network }, 'coverage failed', 'instance unreachable'),
  'coverage: timeout': fails({ coverage: timeout }, 'coverage failed', 'instance unreachable'),
  'coverage: broken body': fails({ coverage: cutShort }, 'coverage failed', 'instance unreachable'),
  'coverage: unknown dataset': fails(
    { coverage: () => coverage({ next: [{ ...plan, dataset: PRIVATE }] }) },
    'coverage failed',
  ),
  'coverage: invalid range': fails(
    { coverage: () => coverage({ next: [{ ...plan, start: PRIVATE }] }) },
    'coverage failed',
  ),
  'coverage: unreadable call': fails({ coverage: () => coverage({ next: [null] }) }, 'unexpected error'),

  'reserve: budget used': ends({ reserve: () => refused('budget_used') }, 'daily budget used'),
  'reserve: already asked': ends({ reserve: () => refused('already_asked') }, 'already asked today'),
  'reserve: back-off': ends({ reserve: () => refused('banned') }, 'back-off active'),
  'reserve: other meter': fails(
    { reserve: () => refused('other_meter') },
    'reservation failed (4xx)',
    'meter mismatch',
  ),
  'reserve: unknown refusal': fails({ reserve: () => refused(PRIVATE) }, 'reservation failed (4xx)'),
  'reserve: refusal named like a property': fails(
    { reserve: () => refused('constructor') },
    'reservation failed (4xx)',
  ),
  'reserve: 500': fails({ reserve: () => html(500) }, 'reservation failed (5xx)'),
  'reserve: malformed JSON': fails({ reserve: () => malformed(201) }, 'reservation failed (2xx)'),
  'reserve: network error': fails({ reserve: network }, 'reservation failed', 'instance unreachable'),

  'Conso: 403 page': fails({ conso: () => html(403) }, 'upstream refused (4xx)'),
  'Conso: 403 JSON': fails({ conso: () => enedis(403, 'no_data_found') }, 'upstream refused (4xx)'),
  'Conso: 429': fails({ conso: () => enedis(429, PRIVATE) }, 'upstream refused (4xx)'),
  'Conso: redirect': fails({ conso: redirect }, 'upstream refused (3xx)'),
  'Conso: page in place of JSON': fails({ conso: () => html(200) }, 'upstream refused (2xx)'),
  'Conso: malformed JSON': fails({ conso: () => malformed() }, 'upstream refused (2xx)'),
  'Conso: 401': fails({ conso: () => enedis(401, PRIVATE) }, 'upstream token refused (4xx)'),
  'Conso: unknown 400': fails({ conso: () => enedis(400, PRIVATE) }, 'upstream failed (4xx)'),
  'Conso: 500': fails({ conso: () => enedis(500, PRIVATE) }, 'upstream failed (5xx)'),
  'Conso: 502 page': fails({ conso: () => html(502) }, 'upstream failed (5xx)'),
  'Conso: network error': fails({ conso: network }, 'upstream unreachable'),
  'Conso: timeout': fails({ conso: timeout }, 'upstream unreachable'),
  'Conso: broken body': fails({ conso: cutShort }, 'upstream unreachable'),
  'Conso: no data': ends({ conso: () => enedis(404, 'no_data_found') }, 'sync ok'),
  'Conso: too old': ends({ conso: () => enedis(400, 'greater than the history deadline') }, 'sync ok'),
  'Conso: other meter': fails(
    { conso: () => json({ idPrm: '11111111111111', note: PRIVATE, grandeur: [] }) },
    'upstream data invalid',
  ),
  'Conso: unreadable data': fails({ conso: () => json({ grandeur: PRIVATE }) }, 'upstream data invalid'),
  // Its error names the day.
  'Conso: too many points in a day': fails({ conso: () => json(curve(200)) }, 'upstream data invalid'),
  'Conso: null': fails({ conso: () => json(null) }, 'upstream data invalid'),

  'push: refused data': fails({ push: () => refused(PRIVATE, 400) }, 'push failed (4xx)'),
  'push: second one fails': fails(
    { push: (count) => (count > 1 ? html(500) : undefined) },
    'push failed (5xx)',
  ),
  'push: redirect': fails({ push: redirect }, 'push failed (3xx)', 'instance redirected the request'),
  'push: network error': fails({ push: network }, 'push failed', 'instance unreachable'),

  'outcome: 500': fails({ outcome: () => html(500) }, 'outcome not recorded (5xx)'),
  'outcome: malformed JSON': fails({ outcome: () => malformed(500) }, 'outcome not recorded (5xx)'),
  'outcome: already recorded': ends({ outcome: () => refused('unknown_call') }, 'sync ok'),
  'outcome: lost after a refusal': fails(
    { conso: () => html(403), outcome: network },
    'upstream refused (4xx)',
    'outcome not recorded',
    'instance unreachable',
  ),
  'outcome: lost after a failed push': fails(
    { push: () => html(503), outcome: timeout },
    'push failed (5xx)',
    'outcome not recorded',
    'instance unreachable',
  ),

  'an unhandled rejection': fails(
    {
      conso: () => {
        void Promise.reject(new Error(PRIVATE))
        return never()
      },
    },
    'unexpected error',
  ),
  'an uncaught exception': fails(
    {
      conso: () => {
        setImmediate(() => {
          throw new Error(PRIVATE)
        })
        return never()
      },
    },
    'unexpected error',
  ),
  'a thrown value that is not an error': fails(
    {
      push: () => {
        setImmediate(() => {
          throw PRIVATE
        })
        return never()
      },
    },
    'unexpected error',
  ),
  // The run goes on, so that what was fetched is stored and reported.
  'a warning of Node': fails(
    {
      conso: () => {
        process.emitWarning(PRIVATE, { type: 'DeprecationWarning', detail: PRIVATE })
        return undefined
      },
    },
    'sync ok',
    'runtime warning',
  ),
  'a run that never ends': fails({ conso: never }, 'unexpected error'),
  'a cancelled run (SIGINT)': signal('SIGINT', 130),
  'a cancelled run (SIGTERM)': signal('SIGTERM', 143),
  'a closed terminal (SIGHUP)': signal('SIGHUP', 129),
}

const active = process.env.COLLECTOR_SCENARIO
if (active) {
  const { answers } = scenarios[active]
  const counts: Partial<Record<Step, number>> = {}
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const { origin, pathname } = new URL(String(input))
    const step = origin === 'https://conso.boris.sh' ? 'conso' : (pathname.split('/').at(-1) as Step)
    const count = (counts[step] = (counts[step] ?? 0) + 1)
    return (await answers[step]?.(count)) ?? (await usual[step](count))!
  }
  // The pauses between two tries of the instance.
  globalThis.setTimeout = ((done: () => void) => setImmediate(done)) as unknown as typeof setTimeout
}
