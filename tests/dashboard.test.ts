import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import type { DashboardSettings } from '../src/domain/dashboard'
import { dayBounds } from '../src/domain/dates'
import { createApiToken } from '../src/worker/auth/tokens'
import { migrate, startWorker } from './worker-env'

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
beforeAll(async () => {
  worker = await startWorker({ bindings: { DEV_AUTH_BYPASS: '1' } })
  db = worker.db
  await migrate(db)
}, 60_000)
beforeEach(async () => {
  await db.batch(
    ['day', 'interval', 'weather', 'tariff', 'settings'].map((table) =>
      db.prepare('DELETE FROM ' + table),
    ),
  )
})
afterAll(() => worker?.stop())
const url = '/api/settings/dashboard'
const call = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  worker.mf.dispatchFetch('http://localhost' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
const settings = async () => (await (await call(url)).json()) as DashboardSettings

it('serves the private app and settings via Access only', async () => {
  const { token } = await createApiToken(db, { name: 'test', scope: 'read' })
  const feed = '/api/readings?kind=days&from=2024-01-01&to=2024-01-01'
  expect((await call(feed, 'GET', undefined, { Authorization: 'Bearer ' + token })).status).toBe(200)
  expect((await worker.mf.dispatchFetch('https://example.org' + feed)).status).toBe(401)
  for (const path of ['/app', '/app/', '/app.html', '/app/settings', '/app/settings/', url]) {
    const res = await call(path)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    if (path.startsWith('/app')) expect(await res.text()).toContain('/src/ui/dashboard/main.tsx')
    expect((await call(path, 'GET', undefined, { Authorization: 'Bearer ' + token })).status).toBe(403)
  }
  expect(
    (await call(url, 'PATCH', { weather: { latitude: 0 } }, { Origin: 'https://example.org' })).status,
  ).toBe(403)
  expect(
    (await call(url, 'PATCH', { weather: { latitude: 0 } }, { 'Content-Type': 'text/plain' })).status,
  ).toBe(415)
})

it('preserves other fields, prices, dates, ranges and unrelated settings across patches', async () => {
  await db.prepare("INSERT INTO settings VALUES ('unrelated','keep')").run()
  const validFrom = '2024-01-01'
  const tariff = {
    validFrom,
    kind: 'hphc',
    prices: { hp: 0.31, hc: 0.12 },
    offPeak: [{ start: 1320, end: 360 }],
    subscribedKva: 6,
    subscriptionEurMonth: 10,
  }
  const weather = { latitude: 0, longitude: 1 }
  for (const body of [
    { tariff, weather },
    { tariff: { ...tariff, validFrom: '2025-01-01', kind: 'base', prices: { base: 0.8 } } },
    { weather: { longitude: 0 } },
    { tariff: { validFrom, prices: { hc: 0 }, subscriptionEurMonth: 0 } },
  ])
    expect((await call(url, 'PATCH', body)).status).toBe(200)
  const data = await settings()
  expect(data.jobs).toHaveLength(5)
  expect(data.tariffs).toHaveLength(2)
  expect(data.tariffs[0]).toEqual({ ...tariff, prices: { hp: 0.31, hc: 0 }, subscriptionEurMonth: 0 })
  expect(data.weather).toEqual({ latitude: 0, longitude: 0 })
  expect(JSON.stringify(data)).not.toContain('unrelated')
  expect(await db.prepare("SELECT value FROM settings WHERE key='unrelated'").first('value')).toBe(
    'keep',
  )
  for (const change of [
    { validFrom, offPeak: [] },
    {
      validFrom,
      offPeak: [
        { start: 1300, end: 40 },
        { start: 20, end: 50 },
      ],
    },
    { validFrom, prices: { hp: -1 } },
    { validFrom, kind: 'tempo' },
    { validFrom: '2024-02-31' },
    { validFrom: '2022-01-01', subscribedKva: 3 },
  ]) {
    expect((await call(url, 'PATCH', { tariff: change, weather: { latitude: 10 } })).status).toBe(400)
  }
  expect(await settings()).toEqual(data)
})

it('refreshes a stale split and keeps both autumn hours in a bounded Paris range', async () => {
  const date = '2024-10-27'
  const tariff = {
    validFrom: date,
    kind: 'hphc',
    prices: { hp: 1, hc: 0.5 },
    subscribedKva: 6,
    subscriptionEurMonth: 10,
    offPeak: [{ start: 1320, end: 360 }],
  }
  expect((await call(url, 'PATCH', { tariff })).status).toBe(200)
  const { start, end } = dayBounds(date)
  for (const utc of [start - 3600, start + 7200, start + 10800, end]) {
    await db.prepare('INSERT INTO interval VALUES (?,60,200)').bind(utc).run()
  }
  await db
    .prepare('INSERT INTO day(date,expected_minutes,curve_rev,official_wh) VALUES (?,1500,1,700)')
    .bind(date)
    .run()
  await db.prepare('INSERT INTO weather(date,tmean) VALUES (?,0)').bind(date).run()
  for (const refreshed of [1, 0])
    expect(await (await call(url + '/refresh', 'POST')).json()).toEqual({ refreshed })
  expect(await db.prepare('SELECT curve_wh FROM day').first('curve_wh')).toBe(400)
  expect(await db.prepare('SELECT hc_wh FROM day').first('hc_wh')).toBe(400)
  const change = { validFrom: date, offPeak: [{ start: 180, end: 420 }] }
  expect((await call(url, 'PATCH', { tariff: change })).status).toBe(200)
  expect(await (await call(url + '/refresh', 'POST')).json()).toEqual({ refreshed: 1 })
  expect(await db.prepare('SELECT hc_wh FROM day').first('hc_wh')).toBe(0)
  const path = '/api/readings?from=' + date + '&to=' + date + '&kind='
  expect(await (await call(path + 'days')).json()).toEqual([{ date, wh: 700, tmean: 0, whole: 1 }])
  expect(await (await call(path + 'intervals')).json()).toEqual(
    [7200, 10800].map((offset) => ({ startUtc: start + offset, minutes: 60, wh: 200 })),
  )
  for (const q of [
    'days&from=2024-01-01&to=2025-01-01',
    'intervals&from=2024-01-01&to=2024-01-08',
    'intervals&from=2024-01-04&to=2024-01-01',
    'days&from=invalid',
  ]) {
    expect((await call('/api/readings?kind=' + q)).status).toBe(400)
  }
})

it('reads annual totals and temperatures without an interval table', async () => {
  await db.prepare('ALTER TABLE interval RENAME TO unavailable').run()
  try {
    for (const route of [
      'summary?period=year&date=2024-06-01',
      'readings?kind=days&from=2024-01-01&to=2024-12-31',
      'anomalies?date=2024-12-31&days=92',
      'forecast',
    ]) {
      const response = await call('/api/' + route)
      expect(response.status).toBe(200)
      await response.json()
    }
  } finally {
    await db.prepare('ALTER TABLE unavailable RENAME TO interval').run()
  }
})

it('accepts a complete Tempo version and clears only an explicitly null coordinate', async () => {
  const tariff = {
    validFrom: '2028-04-01',
    kind: 'tempo',
    subscriptionEurMonth: 5,
    subscribedKva: 3,
    prices: { red_hp: 6, red_hc: 5, white_hp: 4, white_hc: 3, blue_hp: 2, blue_hc: 1 },
  }
  expect((await call(url, 'PATCH', { tariff, weather: { latitude: 0, longitude: 10 } })).status).toBe(
    200,
  )
  expect((await call(url, 'PATCH', { weather: { latitude: null } })).status).toBe(200)
  const data = await settings()
  expect(data.tariffs.at(-1)).toEqual({ ...tariff, offPeak: [] })
  expect(data.weather).toEqual({ latitude: null, longitude: 10 })
})
