import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  addDays,
  addMonths,
  eachDate,
  minutesInDay,
  parisToday,
  startOfMonth,
} from '../src/domain/dates'
import type { Interval } from '../src/domain/intervals'
import type { PeriodSummary } from '../src/domain/periods'
import { createApiToken } from '../src/worker/auth/tokens'
import { loadHistory, MAX_DAYS_PER_REFRESH, refreshDays } from '../src/worker/consumption/store'
import { ingest } from '../src/worker/ingest'
import type { IngestSource } from '../src/worker/ingest/source'
import { curve } from './fixtures'
import { migrate, startWorker } from './worker-env'

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
let readToken: string
let pushToken: string
beforeAll(async () => {
  worker = await startWorker({
    bindings: { ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com', ACCESS_AUD: 'test-aud' },
  })
  db = worker.db
  await migrate(db)
  readToken = (await createApiToken(db, { name: 'Reader', scope: 'read' })).token
  pushToken = (await createApiToken(db, { name: 'Collector', scope: 'push' })).token
}, 60_000)
afterAll(() => worker?.stop())
beforeEach(() =>
  run(
    'DELETE FROM interval',
    'DELETE FROM day',
    'DELETE FROM max_power',
    'DELETE FROM tempo',
    'DELETE FROM tariff',
  ),
)

const run = (...sql: string[]) => db.batch(sql.map((statement) => db.prepare(statement)))
const rows = async (sql: string) => (await db.prepare(sql).all()).results
const get = (path: string, token: string | null = readToken) =>
  worker.mf.dispatchFetch('http://localhost' + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
async function json<T = PeriodSummary>(path: string): Promise<T> {
  const response = await get(path)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/application\/json/)
  expect(response.headers.get('cache-control')).toBe('no-store')
  return (await response.json()) as T
}

const store = (intervals: Interval[]) =>
  ingest(db, {
    id: 'push',
    datasets: ['load_curve'],
    read: async () => ({ load_curve: intervals }),
  } satisfies IngestSource)
const steady = () => 1000
const insertDaily = (dates: string[], wh: number) =>
  db
    .prepare(
      `INSERT INTO day (date, official_wh, expected_minutes)
       SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1) WHERE true
       ON CONFLICT (date) DO UPDATE SET official_wh = excluded.official_wh`,
    )
    .bind(JSON.stringify(dates.map((date) => [date, wh, minutesInDay(date)])))
    .run()

// Invented prices.
const base = [
  "INSERT INTO tariff VALUES (1, '2020-01-01', 'base', 9, 30)",
  "INSERT INTO tariff_price VALUES (1, 'base', 0.2)",
]
const hphc = [
  "INSERT INTO tariff VALUES (1, '2020-01-01', 'hphc', 9, 30)",
  "INSERT INTO tariff_price VALUES (1, 'hp', 0.3), (1, 'hc', 0.1)",
  'INSERT INTO tariff_off_peak VALUES (1, 1320, 360)',
]
const tempo = [
  "INSERT INTO tariff VALUES (1, '2020-01-01', 'tempo', 9, 30)",
  `INSERT INTO tariff_price VALUES (1, 'blue_hp', 0.2), (1, 'blue_hc', 0.1), (1, 'white_hp', 0.4),
     (1, 'white_hc', 0.3), (1, 'red_hp', 2), (1, 'red_hc', 1)`,
]

describe('day rollup', () => {
  it('fills the day as soon as its curve is ingested, chunk by chunk', async () => {
    await run(...hphc)
    const day = curve('2026-05-10', steady)
    await store(day.slice(0, 20))
    expect(await rows('SELECT curve_wh, coverage FROM day')).toEqual([
      { curve_wh: 10_000, coverage: expect.closeTo(20 / 48) },
    ])
    await store(day.slice(20))
    const filled = {
      date: '2026-05-10',
      total_wh: 24_000,
      hp_wh: 16_000,
      hc_wh: 8000,
      early_hc_wh: 6000,
      baseload_w: 1000,
      coverage: 1,
      off_peak: '0-360,1320-1440',
      cost_eur: null,
    }
    expect(await rows('SELECT * FROM day')).toEqual([expect.objectContaining(filled)])
    // Reading the same data again changes no figure.
    await store(day)
    expect(await rows('SELECT * FROM day')).toEqual([expect.objectContaining(filled)])
    expect(await refreshDays(db)).toBe(0)
  })

  it.each([
    ['2026-03-29', 1380, 23_000, 7000],
    ['2026-10-25', 1500, 25_000, 9000],
  ])('covers all of %s', async (date, minutes, wh, hc) => {
    await run(...hphc)
    await store([
      ...curve(addDays(date, -1), steady),
      ...curve(date, steady),
      ...curve(addDays(date, 1), steady),
    ])
    expect(
      await rows(
        `SELECT covered_minutes, expected_minutes, curve_wh, hc_wh FROM day WHERE date = '${date}'`,
      ),
    ).toEqual([{ covered_minutes: minutes, expected_minutes: minutes, curve_wh: wh, hc_wh: hc }])
  })

  it('catches up with new off-peak hours a few days at a time, and only then', async () => {
    await run(...hphc)
    const dates = eachDate('2026-05-01', '2026-05-15')
    for (const date of dates) await store(curve(date, steady))
    await run("UPDATE tariff_price SET eur_per_kwh = 1 WHERE bucket = 'hp'")
    expect(await refreshDays(db)).toBe(0)

    await run('UPDATE tariff_off_peak SET end_minute = 300')
    // Until then the old split is not used.
    const before = await json('/api/summary?period=day&date=2026-05-02')
    expect(before.completeness).toMatchObject({ estimatedDays: 1, splitEstimated: true })
    expect(before.buckets.hc!.wh).toBeCloseTo(7000, 1)

    expect(await refreshDays(db)).toBe(MAX_DAYS_PER_REFRESH)
    expect(await refreshDays(db)).toBe(dates.length - MAX_DAYS_PER_REFRESH)
    expect(await refreshDays(db)).toBe(0)
    expect(await rows('SELECT DISTINCT hc_wh, off_peak FROM day')).toEqual([
      { hc_wh: 7000, off_peak: '0-300,1320-1440' },
    ])
  })

  it('leaves a day out of date when intervals arrive during its rollup', async () => {
    await run(...base)
    await store(curve('2026-05-10', steady))
    await run('UPDATE day SET curve_rev = curve_rev + 1')
    const racing = new Proxy(db, {
      get(target, property) {
        if (property !== 'prepare') return Reflect.get(target, property)
        return (sql: string) => {
          const statement = target.prepare(sql)
          if (!sql.startsWith('UPDATE day')) return statement
          return {
            bind: (...values: unknown[]) => ({
              run: async () => {
                await run('UPDATE day SET curve_rev = curve_rev + 1')
                return statement.bind(...values).run()
              },
            }),
          }
        }
      },
    })
    expect(await refreshDays(racing)).toBe(1)
    expect(await rows('SELECT curve_rev <> rollup_rev AS stale FROM day')).toEqual([{ stale: 1 }])
    expect(await refreshDays(db)).toBe(1)
    expect(await refreshDays(db)).toBe(0)
  })
})

describe('GET /api/summary', () => {
  it('does not price only the load curve of a 372 kWh month (v1 bug C4)', async () => {
    await run(...base)
    await insertDaily(eachDate('2026-06-01', '2026-07-01'), 12_400)
    for (const date of eachDate('2026-06-04', '2026-06-11')) await store(curve(date, () => 500))
    const month = await json('/api/summary?period=month&date=2026-06-15')
    expect(month.totalWh).toBe(372_000)
    expect(month.cost).toMatchObject({
      energyEur: 74.4,
      subscriptionEur: 30,
      totalEur: 104.4,
      lowerBound: false,
    })
    expect(month.completeness).toMatchObject({ complete: true, elapsedDays: 30, missingDays: 0 })
    expect(month.series).toHaveLength(30)
    expect(month.series[0]).toMatchObject({ label: '2026-06-01', totalWh: 12_400 })
  })

  it('returns Tempo buckets, peak and base load, with the colour of the night before', async () => {
    await run(
      ...tempo,
      "INSERT INTO tempo VALUES ('2026-05-09', 'red'), ('2026-05-10', 'blue')",
      "INSERT INTO max_power VALUES ('2026-05-10', 4500, '2026-05-10 19:12:00', 'now')",
    )
    await store(curve('2026-05-10', steady))
    const day = await json<PeriodSummary & { intervals: { startUtc: number; eur: number }[] }>(
      '/api/summary?period=day&date=2026-05-10',
    )
    expect(day.buckets).toEqual({
      red_hc: { wh: 6000, eur: 6 },
      blue_hp: { wh: 16_000, eur: 3.2 },
      blue_hc: { wh: 2000, eur: 0.2 },
    })
    expect(day).toMatchObject({
      baseloadW: 1000,
      maxPower: { va: 4500, at: '2026-05-10 19:12:00', subscribedKva: 9, ratio: 0.5 },
    })
    expect(day.intervals).toHaveLength(48)
    expect(day.intervals.reduce((sum, { eur }) => sum + eur, 0)).toBeCloseTo(9.4)

    await run("UPDATE tempo SET color = 'purple' WHERE date = '2026-05-10'")
    const unknown = await json('/api/summary?period=day&date=2026-05-10')
    expect(unknown.cost).toMatchObject({ energyEur: null, totalEur: null, unpricedWh: 18_000 })
  })

  it('compares ISO weeks', async () => {
    await run(...base)
    await insertDaily(eachDate('2026-04-27', '2026-05-04'), 8000)
    await insertDaily(eachDate('2026-05-04', '2026-05-11'), 10_000)
    const week = await json('/api/summary?period=week&date=2026-05-10')
    expect(week).toMatchObject({ label: '2026-W19', start: '2026-05-04', endExclusive: '2026-05-11' })
    expect(week.comparison).toMatchObject({
      comparable: true,
      deltaWh: 14_000,
      // A day of subscription costs 30 / 30 EUR in April and 30 / 31 in May.
      deltaEur: expect.closeTo(2.8 - 4 * (1 - 30 / 31), 3),
      dailyRatio: 0.25,
    })
  })

  it('reads one row per day for a year, and no interval', async () => {
    await run(...hphc)
    await insertDaily(eachDate('2025-01-01', '2026-01-01'), 10_000)
    const year = await json('/api/summary?period=year&date=2025-06-01')
    expect(year.series).toHaveLength(12)
    expect(year.totalWh).toBe(3_650_000)

    const reads: string[] = []
    const spy = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            reads.push(sql)
            return target.prepare(sql)
          }
        }
        const value = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const history = await loadHistory(spy, { start: '2025-01-01', endExclusive: '2026-01-01' })
    expect(history.days.size).toBe(365)
    expect(reads.join()).not.toMatch(/\binterval\b/)
  })

  it('defaults to the current month', async () => {
    const month = await json('/api/summary')
    expect(month).toMatchObject({
      period: 'month',
      start: startOfMonth(parisToday()),
      inProgress: true,
      totalWh: null,
    })
    expect(month.cost).toMatchObject({ energyEur: null, totalEur: null })
  })
})

describe('GET /api/forecast', () => {
  it('projects the current month and labels it as an estimate', async () => {
    await run(...base)
    const today = parisToday()
    await insertDaily(eachDate(addDays(startOfMonth(today), -28), today), 10_000)
    const month = eachDate(startOfMonth(today), addMonths(startOfMonth(today), 1)).length
    const forecast = await json<{ projection: { totalEur: number; totalWh: number } }>('/api/forecast')
    expect(forecast).toMatchObject({ month: today.slice(0, 7), today, estimate: true })
    expect(forecast.projection.totalWh).toBeCloseTo(month * 10_000, 1)
    expect(forecast.projection.totalEur).toBeCloseTo(month * 2 + 30, 2)
  })

  it('has no projection without data', async () => {
    expect(await json('/api/forecast')).toMatchObject({ projection: null })
  })
})

describe('GET /api/anomalies', () => {
  it('returns unusual days and power warnings of the requested days', async () => {
    await run(...base, "INSERT INTO max_power VALUES ('2026-06-20', 9100, '2026-06-20 19:00:00', 'now')")
    await insertDaily(eachDate('2026-05-01', '2026-07-01'), 10_000)
    await insertDaily(['2026-06-02', '2026-06-25'], 30_000)
    expect(await json('/api/anomalies?date=2026-06-30&days=20')).toEqual({
      start: '2026-06-11',
      endExclusive: '2026-07-01',
      energy: [{ date: '2026-06-25', wh: 30_000, baselineWh: 10_000, score: 40, direction: 'high' }],
      power: [
        {
          date: '2026-06-20',
          va: 9100,
          at: '2026-06-20 19:00:00',
          subscribedKva: 9,
          ratio: 1.0111,
          level: 'over',
        },
      ],
      checkedDays: { energy: 20, power: 1 },
    })
  })
})

describe('access', () => {
  const routes = ['/api/summary', '/api/forecast', '/api/anomalies', '/api/availability']

  it.each(routes)('%s requires Access or a read token', async (path) => {
    expect((await get(path, null)).status).toBe(401)
    expect((await get(path, pushToken)).status).toBe(403)
    expect((await get(path)).status).toBe(200)
    const post = await worker.mf.dispatchFetch('http://localhost' + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readToken}` },
    })
    expect(post.status).toBe(403)
  })

  it.each([
    '/api/summary?period=quarter',
    '/api/summary?date=2026-02-30',
    '/api/summary?date=01/05/2026',
    '/api/summary?date=1999-12-31',
    `/api/summary?date=${addDays(parisToday(), 2)}`,
    '/api/summary?from=2026-01-01',
    '/api/forecast?month=2026-01',
    '/api/anomalies?days=0',
    '/api/anomalies?days=93',
    '/api/anomalies?days=1e1',
    '/api/anomalies?days=',
  ])('refuses %s', async (path) => {
    const response = await get(path)
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toMatch(/^Paramètres invalides \(.+\)$/)
  })

  it('leaves the other routes to later pull requests', async () => {
    for (const path of ['/api/dashboard', '/api/export.csv', '/api/summary/extra']) {
      expect((await get(path)).status).toBe(503)
    }
  })
})
