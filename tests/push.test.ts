import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { meterFingerprint, METER_HEADER } from '../src/domain/meter'
import { createApiToken } from '../src/worker/auth/tokens'
import { MAX_PUSH_BYTES } from '../src/worker/ingest/routes'
import { MAX_BUNDLE_POINTS } from '../src/worker/ingest/source'
import { migrate, startWorker } from './worker-env'

// Invented meter numbers.
const PRM = '00000000000000'
const OTHER_PRM = '11111111111111'

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
let readToken: string
let pushToken: string
let headers: Record<string, string>
beforeAll(async () => {
  worker = await startWorker({
    bindings: {
      ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com',
      ACCESS_AUD: 'test-aud',
      CONSO_PRM: PRM,
    },
  })
  db = worker.db
  await migrate(db)
  readToken = (await createApiToken(db, { name: 'Reader', scope: 'read' })).token
  pushToken = (await createApiToken(db, { name: 'Collector', scope: 'push' })).token
  headers = {
    Authorization: `Bearer ${pushToken}`,
    'Content-Type': 'application/json',
    [METER_HEADER]: await meterFingerprint(PRM),
  }
}, 60_000)
afterAll(() => worker?.stop())
beforeEach(() =>
  db.batch(
    [
      'DELETE FROM interval',
      'DELETE FROM day',
      'DELETE FROM weather',
      'DELETE FROM settings',
      "UPDATE sync_job SET status = 'idle', source = NULL, last_error = NULL",
    ].map((sql) => db.prepare(sql)),
  ),
)

const rows = async (sql: string) => (await db.prepare(sql).all()).results
const push = (body: unknown, change: Record<string, string> = {}) =>
  worker.mf.dispatchFetch('http://localhost/api/ingest/push', {
    method: 'POST',
    headers: { ...headers, ...change },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const daily = (points: object[], extra: object = {}) => ({
  daily: { ...extra, grandeur: [{ grandeurPhysique: 'EA', unite: 'Wh', points }] },
})
const day = { v: '6100', d: '2026-05-01' }
const many = (count: number) =>
  daily(
    Array.from({ length: count }, (_, i) => ({
      v: 5000,
      d: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
    })),
  )

describe('POST /api/ingest/push', () => {
  it('stores a bundle, and storing it twice changes nothing', async () => {
    for (let i = 0; i < 2; i++) {
      const response = await push(daily([day]))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ stored: { daily: 1 } })
    }
    expect(await rows('SELECT date, official_wh FROM day')).toEqual([
      { date: '2026-05-01', official_wh: 6100 },
    ])
    expect(await rows("SELECT dataset, source FROM sync_job WHERE status = 'ok'")).toEqual([
      { dataset: 'daily', source: 'push' },
    ])
    // Pushing never spends the Conso API budget.
    expect(worker.outbound).toEqual([])
    expect(await rows('SELECT * FROM api_budget')).toEqual([])
  })

  it.each([
    ['no token', () => '', 401],
    ['an unknown token', () => `Bearer lw_${'A'.repeat(43)}`, 401],
    ['a read token', () => `Bearer ${readToken}`, 403],
  ])('refuses %s', async (_, authorization, status) => {
    const { Authorization: _dropped, ...anonymous } = headers
    const value = authorization()
    const response = await worker.mf.dispatchFetch('http://localhost/api/ingest/push', {
      method: 'POST',
      headers: value ? { ...anonymous, Authorization: value } : anonymous,
      body: JSON.stringify(daily([day])),
    })
    expect(response.status).toBe(status)
    expect(await rows('SELECT * FROM day')).toEqual([])
  })

  it('takes a full bundle and answers 413 above it', async () => {
    expect((await push(many(MAX_BUNDLE_POINTS))).status).toBe(200)
    await db.prepare('DELETE FROM day').run()
    const response = await push(many(MAX_BUNDLE_POINTS + 1))
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: expect.stringContaining('150 points') })
    expect(await rows('SELECT * FROM day')).toEqual([])
  })

  it('answers 413 to a huge body without parsing it', async () => {
    const response = await push('x'.repeat(MAX_PUSH_BYTES + 1))
    expect(response.status).toBe(413)
  })

  it.each([
    ['invalid JSON', '{', {}, 400],
    ['an unknown dataset', { gas: {} }, {}, 400],
    ['an empty bundle', {}, {}, 400],
    ['a negative reading', daily([{ v: -1, d: '2026-05-01' }]), {}, 400],
    ['another content type', daily([day]), { 'Content-Type': 'text/plain' }, 415],
  ])('refuses %s', async (_, body, change, status) => {
    const response = await push(body, change)
    expect(response.status).toBe(status)
    expect(await response.json()).toHaveProperty('error')
    expect(await rows('SELECT * FROM day')).toEqual([])
  })

  it('does not report the daily sync as failed because of a malformed push', async () => {
    await push({ daily: { grandeur: 'none' } })
    expect(await rows("SELECT * FROM sync_job WHERE status = 'error'")).toEqual([])
  })

  it('checks which meter the data comes from', async () => {
    const other = await meterFingerprint(OTHER_PRM)
    expect((await push(daily([day]), { [METER_HEADER]: other })).status).toBe(409)
    expect((await push(daily([day], { idPrm: OTHER_PRM }))).status).toBe(409)
    expect((await push(daily([day]), { [METER_HEADER]: '' })).status).toBe(400)
    expect(await rows('SELECT * FROM day')).toEqual([])
    // A collector that forwards raw responses needs no header.
    expect((await push(daily([day], { idPrm: PRM }), { [METER_HEADER]: '' })).status).toBe(200)
    // The meter number itself is not kept.
    expect(JSON.stringify(await rows('SELECT * FROM settings'))).not.toContain(PRM)
  })
})

describe('the meter of a push, without CONSO_PRM', () => {
  // Nothing to compare with: whatever is accepted first owns the instance.
  let open: Awaited<ReturnType<typeof startWorker>>
  beforeAll(async () => {
    open = await startWorker({ bindings: { DEV_AUTH_BYPASS: '1' } })
    await migrate(open.db)
  }, 60_000)
  afterAll(() => open?.stop())
  beforeEach(() => open.db.prepare('DELETE FROM settings').run())

  const send = (body: unknown, meter?: string) =>
    open.mf.dispatchFetch('http://localhost/api/ingest/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(meter === undefined ? {} : { [METER_HEADER]: meter }),
      },
      body: JSON.stringify(body),
    })
  const claimed = async () =>
    (await open.db.prepare("SELECT value FROM settings WHERE key = 'meter_fingerprint'").all()).results

  it.each([
    ['a PRM in clear as the header', daily([day]), PRM],
    ['an arbitrary header', daily([day]), 'my-meter'],
    ['a truncated fingerprint', daily([day]), 'a'.repeat(63)],
    ['a fingerprint that is not hexadecimal', daily([day]), 'g'.repeat(64)],
    ['a short idPrm', daily([day], { idPrm: '1234' }), undefined],
    ['an idPrm that is not a number', daily([day], { idPrm: {} }), undefined],
    ['a null idPrm and no header', daily([day], { idPrm: null }), undefined],
    ['an empty idPrm and no header', daily([day], { idPrm: '' }), undefined],
  ])('refuses %s, and claims nothing', async (_, body, meter) => {
    const response = await send(body, meter)
    expect(response.status).toBe(400)
    expect(await response.json()).toHaveProperty('error')
    expect(await claimed()).toEqual([])
  })

  it('ignores a null idPrm next to a valid header, in either case', async () => {
    const fingerprint = await meterFingerprint(PRM)
    const response = await send(daily([day], { idPrm: null }), fingerprint.toUpperCase())
    expect(response.status).toBe(200)
    expect(await claimed()).toEqual([{ value: fingerprint }])
    // The instance is still usable by the same meter.
    expect((await send(daily([day], { idPrm: PRM }))).status).toBe(200)
  })
})

it('GET /api/weather adds heating degree days', async () => {
  await db.prepare("INSERT INTO weather VALUES ('2026-05-01', 9.5, 5, 13)").run()
  const get = (query: string, token: string) =>
    worker.mf.dispatchFetch(`http://localhost/api/weather${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  const response = await get('?date=2026-05-02&days=7', readToken)
  expect(await response.json()).toEqual({
    days: [{ date: '2026-05-01', tmean: 9.5, tmin: 5, tmax: 13, hdd: 9 }],
  })
  expect((await get('?days=0', readToken)).status).toBe(400)
  expect((await get('', pushToken)).status).toBe(403)
})

describe('sync routes', () => {
  let local: Awaited<ReturnType<typeof startWorker>>
  beforeAll(async () => {
    local = await startWorker({ bindings: { DEV_AUTH_BYPASS: '1' } })
    await migrate(local.db)
  }, 60_000)
  afterAll(() => local?.stop())
  const call = (path: string, method = 'GET', body?: unknown) =>
    local.mf.dispatchFetch('http://localhost' + path, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })

  it('reports the sync status without calling anything', async () => {
    const response = await call('/api/sync')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      configured: false,
      missingConfig: ['CONSO_API_TOKEN', 'CONSO_PRM'],
      budget: { limit: 3, used: 0, remaining: 3 },
      ban: { active: false, until: null, reason: null, count: 0 },
      datasets: ['daily', 'load_curve', 'max_power', 'tempo', 'weather'].map((dataset) => ({ dataset })),
      gaps: { days: expect.any(Array) },
    })
    expect(local.outbound).toEqual([])
  })

  it('changes one setting at a time, never above three calls', async () => {
    const patched = await call('/api/sync/settings', 'PATCH', { consoDailyBudget: 1 })
    expect(patched.status).toBe(200)
    await call('/api/sync/settings', 'PATCH', { datasets: ['daily'] })
    const expected = { consoDailyBudget: 1, datasets: ['daily'], collectorDailyBudget: 3 }
    expect(await (await call('/api/sync/settings')).json()).toEqual(expected)

    for (const body of [
      { consoDailyBudget: 4 },
      { consoDailyBudget: -1 },
      { consoDailyBudget: null },
      { collectorDailyBudget: 4 },
      { datasets: [] },
      { datasets: ['daily', 'daily'] },
      { datasets: ['gas'] },
      { unknown: 1 },
      {},
    ]) {
      const response = await call('/api/sync/settings', 'PATCH', body)
      expect(response.status).toBe(400)
      expect(await response.json()).toHaveProperty('error')
    }
    expect((await call('/api/sync/settings', 'PATCH')).status).toBe(415)
    expect(await (await call('/api/sync/settings')).json()).toEqual(expected)
  })

  it('has no route that starts a sync', async () => {
    expect((await call('/api/sync', 'POST', {})).status).toBe(503)
    expect(local.outbound).toEqual([])
  })

  it('keeps push and read tokens out of the sync routes', async () => {
    for (const token of [readToken, pushToken]) {
      for (const path of ['/api/sync', '/api/sync/settings']) {
        const response = await worker.mf.dispatchFetch('http://localhost' + path, {
          headers: { Authorization: `Bearer ${token}` },
        })
        expect(response.status).toBe(403)
      }
    }
  })
})
