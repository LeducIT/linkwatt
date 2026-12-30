import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest'
import { runCollector } from '../scripts/collector'
import { addDays, addMonths, eachDate } from '../src/domain/dates'
import { meterFingerprint } from '../src/domain/meter'
import { meterDatasets, type MeterDataset } from '../src/domain/readings'
import worker from '../src/worker'
import type { Bindings } from '../src/worker/auth/middleware'
import { createApiToken } from '../src/worker/auth/tokens'
import { ingest } from '../src/worker/ingest'
import { bundleSource, chunkBundle } from '../src/worker/ingest/source'
import { collectorCoverage } from '../src/worker/sync/collector'
import { consoDatasets, measure, PRM } from './conso-mock'
import { migrate, startWorker } from './worker-env'

// Every value is invented. The Worker runs here in Node, on a real D1, with a clock that moves.
export const ORIGIN = 'https://linkwatt.example.com'
export const CONSO_TOKEN = 'fake-conso-token'
export const TODAY = '2026-05-10'

/* The environment of the collector tests. Importing it sets up the hooks of the test file. */

let local: Awaited<ReturnType<typeof startWorker>>
export let db: D1Database
export let env: Bindings
export let pushToken: string
export let readToken: string
export let fingerprint: string
export let logs: string[] = []

export const at = (date: string, time = '08:43:00') => new Date(`${date}T${time}Z`)
export const rows = async <T = Record<string, unknown>>(sql: string) =>
  (await db.prepare(sql).all<T>()).results
export const used = () => db.prepare("SELECT used FROM api_budget WHERE service = 'conso'").first('used')

// Each run makes dozens of D1 requests, which is slow on a busy CI runner.
vi.setConfig({ testTimeout: 30_000 })
beforeAll(async () => {
  local = await startWorker()
  db = local.db
  await migrate(db)
  fingerprint = await meterFingerprint(PRM)
  env = {
    DB: db,
    ASSETS: {} as Fetcher,
    CONSO_API_BASE: 'https://conso.boris.sh',
    ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com',
    ACCESS_AUD: 'test-aud',
  }
  pushToken = (await createApiToken(db, { name: 'Collector', scope: 'push' })).token
  readToken = (await createApiToken(db, { name: 'Reader', scope: 'read' })).token
}, 60_000)
afterAll(() => local?.stop())
beforeEach(async () => {
  logs = []
  vi.useFakeTimers({ toFake: ['Date'], now: at(TODAY) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const tables = ['interval', 'day', 'max_power', 'settings', 'sync_job_day', 'api_budget']
  await db.batch(
    [...tables, 'conso_call', 'conso_unavailable']
      .map((table) => `DELETE FROM ${table}`)
      .concat(
        `UPDATE sync_job SET status = 'idle', source = NULL, last_attempt_at = NULL, last_success_at = NULL,
         last_error = NULL, blocked_until = NULL, blocked_reason = NULL, blocked_by = NULL, block_count = 0,
         collector_since = NULL`,
      )
      .map((sql) => db.prepare(sql)),
  )
})
afterEach(() => {
  vi.useRealTimers()
  // Whatever a test did, nothing private reached the log. Masking commands are never displayed.
  const text = logs.filter((line) => !line.startsWith('::add-mask::')).join('\n')
  const secrets = [PRM, fingerprint, CONSO_TOKEN, pushToken, 'example.com', 'boris.sh', 'at file:']
  // The values that the mock measures.
  for (const secret of [...secrets, '6100', '2475']) expect(text).not.toContain(secret)
})

export type Call = { dataset: MeterDataset; start: string; end: string }
export type Answer = Response | undefined

/** Conso API and the instance, as the collector sees them. */
export function network(
  options: {
    conso?: (call: Call) => Answer | Promise<Answer>
    /** Replaces the answer of the instance, which has then done its work or not. */
    instance?: (path: string, forward: () => Promise<Response>) => Promise<Response> | undefined
  } = {},
) {
  const calls: Call[] = []
  const requests: string[] = []
  const conso = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://conso.boris.sh')
    const call = {
      dataset: consoDatasets[url.pathname.replace('/api/', '')],
      start: url.searchParams.get('dateDebut')!,
      end: url.searchParams.get('dateFin')!,
    }
    calls.push(call)
    return (await options.conso?.(call)) ?? Response.json(measure(call.dataset, call.start, call.end))
  })
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== ORIGIN) return conso(input, init)
    requests.push(`${init?.method} ${url.pathname}`)
    const forward = async () => worker.fetch(new Request(url, init), env)
    return (await options.instance?.(url.pathname, forward)) ?? forward()
  }
  return { calls, requests, conso, fetcher }
}

export const secrets = () => ({
  CONSO_API_TOKEN: CONSO_TOKEN,
  CONSO_PRM: PRM,
  LINKWATT_PUSH_TOKEN: pushToken,
  LINKWATT_URL: ORIGIN,
})
export const io = (fetcher: typeof fetch) => ({
  fetcher,
  sleep: async () => {},
  log: (line: string) => void logs.push(line),
})
export const run = (fetcher: typeof fetch, change: Record<string, string> = {}) =>
  runCollector({ ...secrets(), ...change }, io(fetcher))

/** Stores days as an import would, except those left out. */
export async function store(
  dataset: MeterDataset,
  start: string,
  end: string,
  except: readonly string[] = [],
): Promise<void> {
  const body = measure(dataset, start, end) as { grandeur: { points: { d: string }[] }[] }
  if (dataset !== 'load_curve') {
    const [grandeur] = body.grandeur
    grandeur.points = grandeur.points.filter(({ d }) => !except.includes(d.slice(0, 10)))
    for (const chunk of chunkBundle({ [dataset]: body })) await ingest(db, bundleSource('push', chunk))
    return
  }
  // Two years of intervals would be slow, and only the rollup is read.
  const days = eachDate(start, end).filter((date) => !except.includes(date))
  await db
    .prepare(
      `INSERT INTO day (date, expected_minutes, covered_minutes, curve_rev, rollup_rev)
       SELECT value, 1440, 1440, 1, 1 FROM json_each(?1) WHERE true
       ON CONFLICT (date) DO UPDATE SET covered_minutes = expected_minutes, curve_rev = 1, rollup_rev = 1`,
    )
    .bind(JSON.stringify(days))
    .run()
}

/** Everything that Enedis keeps, except the days left out. */
export async function storeAll(except: Partial<Record<MeterDataset, string[]>> = {}, today = TODAY) {
  for (const dataset of meterDatasets) {
    const start = addMonths(today, dataset === 'load_curve' ? -24 : -36)
    await store(dataset, start, today, except[dataset])
  }
}

export const coverage = async () => {
  const result = await collectorCoverage(db, new Date())
  return { ...result, of: (name: MeterDataset) => result.datasets.find((d) => d.dataset === name)! }
}
export const page = '<html>Sorry, you have been blocked</html>'
export const enedis = (status: number, error: object) =>
  Response.json({ status, message: 'The Enedis API returned an error', error }, { status })
