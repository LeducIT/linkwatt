import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Availability } from '../src/domain/availability'
import { countMissing, noMissingDays, type MissingGroup } from '../src/domain/availability'
import { createApiToken } from '../src/worker/auth/tokens'
import {
  FIRST_CURVE,
  FIRST_DAY,
  NOW,
  storeCollector,
  storePartialHistory,
  TARIFF_FROM,
} from './partial-history'
import { migrate, startWorker } from './worker-env'

const none = noMissingDays()

describe('why a day is missing', () => {
  const group = (change: Partial<MissingGroup> = {}): MissingGroup => ({
    days: 3,
    recent: false,
    daily: { mark: 'never', reach: true },
    load_curve: { mark: 'never', reach: true },
    max_power: { mark: 'present', reach: true },
    ...change,
  })

  it('promises nothing when nothing fetches data', () => {
    for (const status of ['off', 'paused', 'blocked', 'silent'] as const) {
      const { energy } = countMissing([group(), group({ recent: true })], status)
      expect(energy).toEqual({ ...none, [status === 'off' ? 'unknown' : 'stopped']: 6 })
    }
  })

  it('never lists stored data, and needs neither curve nor total when the other is whole', () => {
    const { energy, loadCurve, maxPower } = countMissing(
      [group({ daily: { mark: 'present', reach: true } })],
      'active',
    )
    expect([energy, loadCurve, maxPower]).toEqual([none, { ...none, pending: 3 }, none])
    expect(
      countMissing([group({ load_curve: { mark: 'present', reach: true } })], 'active').energy,
    ).toEqual(none)
  })

  it('keeps what Enedis refused apart from what is out of reach', () => {
    const state = (
      daily: MissingGroup['daily'],
      load_curve = { mark: 'never', reach: false } as const,
    ) =>
      Object.entries(countMissing([group({ daily, load_curve })], 'active').energy).find(
        ([, n]) => n,
      )![0]
    expect(state({ mark: 'out_of_history', reach: true })).toBe('tooOld')
    expect(state({ mark: 'no_data', reach: true })).toBe('noData')
    expect(state({ mark: 'never', reach: false })).toBe('unknown')
    expect(state({ mark: 'given_up', reach: true })).toBe('unknown')
    expect(state({ mark: 'asked', reach: true })).toBe('retrying')
  })
})

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
let token: string
const run = (...sql: string[]) => db.batch(sql.map((statement) => db.prepare(statement)))
const request = (query: string, bearer: string | null = token) =>
  worker.mf.dispatchFetch('http://localhost/api/availability?' + query, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  })
async function get(period: string, date: string): Promise<Availability> {
  const response = await request(`period=${period}&date=${date}`)
  expect(response.status).toBe(200)
  return (await response.json()) as Availability
}

// No secret for the Worker's own sync: only the external collector can fetch.
beforeAll(async () => {
  worker = await startWorker({
    now: NOW,
    bindings: { ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com', ACCESS_AUD: 'test-aud' },
  })
  db = worker.db
  await migrate(db)
  token = (await createApiToken(db, { name: 'Reader', scope: 'read' })).token
}, 60_000)
afterAll(() => worker?.stop())

describe('an empty instance', () => {
  it('has no range, no wider period and nothing to promise', async () => {
    const empty = await get('month', '2026-05-01')
    expect(empty).toMatchObject({ first: null, last: null, previous: null, next: null, wider: [] })
    expect(empty.tariffFrom).toBeNull()
    expect(empty.stored.energy).toEqual({ first: null, last: null, days: 0 })
    expect(empty.collection).toMatchObject({ status: 'off', failing: false })
    expect(empty.collection.missing.energy).toEqual({ ...none, unknown: 9 })
  })

  it('is refused without a read token', async () => {
    const push = (await createApiToken(db, { name: 'Push', scope: 'push' })).token
    expect((await request('period=month', null)).status).toBe(401)
    expect((await request('period=month', push)).status).toBe(403)
    expect((await request('period=decade')).status).toBe(400)
    expect((await request('period=day&date=2026-05-11')).status).toBe(400)
  })
})

describe('an incomplete history', () => {
  beforeAll(() => storePartialHistory(db), 60_000)
  beforeEach(() =>
    run(
      'DELETE FROM settings',
      'DELETE FROM sync_job_day',
      'DELETE FROM conso_unavailable',
      "UPDATE sync_job SET status = 'ok', source = 'file', blocked_until = NULL, blocked_by = NULL",
    ),
  )

  it('gives the stored range of each dataset, and the days of the period', async () => {
    const april = await get('month', '2026-04-20')
    expect(april).toMatchObject({ first: FIRST_DAY, last: '2026-05-08', tariffFrom: TARIFF_FROM })
    expect(april.stored).toEqual({
      energy: { first: FIRST_DAY, last: '2026-05-08', days: 27 },
      loadCurve: { first: FIRST_CURVE, last: '2026-05-08', days: 17 },
      maxPower: { first: '2026-04-12', last: '2026-05-08', days: 19 },
      weather: { first: '2026-03-01', last: '2026-05-08', days: 30 },
    })
    expect(april).toMatchObject({ previous: '2026-03-31', next: '2026-05-01', wider: [] })
  })

  it('points from an empty week to the periods around it that have data', async () => {
    const week = await get('week', '2025-12-17')
    expect(week.stored.energy.days).toBe(0)
    expect(week).toMatchObject({ previous: '2025-12-09', next: '2025-12-22' })
    expect(week.wider).toEqual([
      { period: 'month', date: '2025-12-31', days: 19 },
      { period: 'year', date: '2025-12-31', days: 75 },
    ])
    expect((await get('day', '2025-12-21')).wider.map(({ period }) => period)).toEqual(['month', 'year'])
    expect((await get('day', '2026-04-09')).wider[0]).toEqual({
      period: 'week',
      date: '2026-04-12',
      days: 4,
    })
  })

  it('includes older imports and other datasets in the range', async () => {
    await run(
      "INSERT INTO day (date, official_wh, expected_minutes) VALUES ('2019-02-03', 0, 1440)",
      "INSERT INTO max_power VALUES ('2018-06-01', 3000, '2018-06-01 12:00:00', '')",
      "INSERT INTO weather (date, tmean) VALUES ('2026-05-09', 12)",
    )
    try {
      const found = await get('year', '2018-01-01')
      expect(found).toMatchObject({ first: '2018-06-01', last: '2026-05-09', next: '2019-02-03' })
      // A measured zero is data.
      expect((await get('month', '2019-02-01')).stored.energy.days).toBe(1)
    } finally {
      await run(
        "DELETE FROM day WHERE date = '2019-02-03'",
        "DELETE FROM max_power WHERE date = '2018-06-01'",
        "DELETE FROM weather WHERE date = '2026-05-09'",
      )
    }
  })

  it('tells what the collector is still fetching from what Enedis does not have', async () => {
    await storeCollector(db)
    const { missing, status } = (await get('month', '2025-12-01')).collection
    expect(status).toBe('active')
    expect(missing.energy).toEqual({ ...none, retrying: 12 })
    expect(missing.loadCurve).toEqual({ ...none, pending: 31 })
    expect(missing.maxPower).toEqual({ ...none, noData: 31 })
    const may = (await get('month', '2026-05-01')).collection.missing
    expect(may.energy).toEqual({ ...none, recent: 1 })
    expect(may.loadCurve).toEqual({ ...none, recent: 2 })
  })

  it('writes nothing, and reads no interval', async () => {
    await storeCollector(db)
    const state = async () =>
      JSON.stringify(
        await db.batch([
          db.prepare('SELECT * FROM settings ORDER BY key'),
          db.prepare('SELECT * FROM sync_job'),
        ]),
        (key, value) => (key === 'meta' ? undefined : value),
      )
    const before = await state()
    await run('ALTER TABLE interval RENAME TO unavailable')
    try {
      for (const period of ['day', 'week', 'month', 'year']) await get(period, '2025-12-17')
    } finally {
      await run('ALTER TABLE unavailable RENAME TO interval')
    }
    expect(await state()).toBe(before)
    expect(before).toContain('"collector_since":null')
  })

  it.each([
    ['paused', ["INSERT INTO settings VALUES ('sync_collector_daily_budget', '0')"]],
    ['silent', ["UPDATE settings SET value = '2026-05-01T08:00:00Z' WHERE key = 'collector_last_seen'"]],
    [
      'blocked',
      ["UPDATE sync_job SET blocked_until = '2026-05-20T00:00:00Z', blocked_by = 'collector'"],
    ],
  ])('does not promise history while the collector is %s', async (status, sql) => {
    await storeCollector(db)
    await run(...sql)
    const { collection } = await get('month', '2025-10-01')
    expect(collection.status).toBe(status)
    expect(collection.missing.energy).toEqual({ ...none, stopped: 5 })
    // What Enedis answered stays true.
    expect((await get('month', '2026-01-01')).collection.missing.maxPower).toEqual({
      ...none,
      noData: 31,
    })
  })

  it('goes on after a ban of the Worker that the owner chose to ignore', async () => {
    await storeCollector(db)
    const until = '2026-05-20T00:00:00Z'
    await run(`UPDATE sync_job SET blocked_until = '${until}', blocked_by = 'worker'`)
    expect((await get('month', '2025-10-01')).collection.status).toBe('blocked')
    await run(`INSERT INTO settings VALUES ('collector_ignored_worker_ban', '${until}')`)
    expect((await get('month', '2025-10-01')).collection.status).toBe('active')
  })

  it('says nothing about a disabled dataset, nor about days older than Enedis keeps', async () => {
    await storeCollector(db)
    await run(`INSERT INTO settings VALUES ('sync_datasets', '["daily"]')`)
    const { missing } = (await get('month', '2025-10-01')).collection
    expect(missing.energy.pending).toBe(5)
    expect(missing.loadCurve).toEqual({ ...none, unknown: 31 })
    expect((await get('month', '2020-01-01')).collection.missing.energy).toEqual({
      ...none,
      unknown: 31,
    })
    await run(
      "INSERT INTO conso_unavailable VALUES ('daily', 'out_of_history', '2000-01-01', '2023-05-12', NULL)",
    )
    expect((await get('month', '2020-01-01')).collection.missing.energy).toEqual({ ...none, tooOld: 31 })
  })

  it('lets stored data win over an unavailable range', async () => {
    await run(
      "INSERT INTO conso_unavailable VALUES ('daily', 'no_data', '2026-03-01', '2026-04-01', NULL)",
    )
    const { missing } = (await get('month', '2026-03-01')).collection
    expect(missing.energy).toEqual(none)
  })

  it('reports a failing collector without its error', async () => {
    await storeCollector(db)
    await run(
      "UPDATE sync_job SET status = 'error', source = 'collector', last_error = 'private detail'",
    )
    const response = await request('period=month&date=2025-10-01')
    const text = await response.text()
    expect(JSON.parse(text).collection.failing).toBe(true)
    expect(text).not.toContain('private')
  })

  it('does not report a stale collector error when collection is off', async () => {
    await run("UPDATE sync_job SET status = 'error', source = 'collector'")
    const { collection } = await get('month', '2025-10-01')
    expect(collection).toMatchObject({ status: 'off', failing: false })
  })
})

it('counts on the Worker for two weeks only, and not on a day it gave up', async () => {
  const other = await startWorker({
    now: NOW,
    bindings: { DEV_AUTH_BYPASS: '1', CONSO_API_TOKEN: 'fake', CONSO_PRM: '12345678901234' },
  })
  try {
    await migrate(other.db)
    await other.db
      .prepare(
        `INSERT INTO sync_job_day (dataset, date, status, attempts, last_attempt_at) VALUES
           ('daily', '2026-04-28', 'missing', 5, ''), ('load_curve', '2026-04-28', 'missing', 5, ''),
           ('daily', '2026-04-29', 'missing', 2, '')`,
      )
      .run()
    const response = await other.mf.dispatchFetch(
      'http://localhost/api/availability?period=month&date=2026-04-01',
    )
    const { collection } = (await response.json()) as Availability
    expect(collection.status).toBe('active')
    // 26, 27 and 30 April are within reach, 29 was asked for, and 28 was given up.
    expect(collection.missing.energy).toEqual({ ...none, pending: 3, retrying: 1, unknown: 26 })
  } finally {
    await other.stop()
  }
}, 60_000)
