import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { addDays, addMonths, eachDate, minutesInDay, parisToday } from '../src/domain/dates'
import type { Interval } from '../src/domain/intervals'
import { createApiToken } from '../src/worker/auth/tokens'
import { ingest } from '../src/worker/ingest'
import { MAX_MCP_BYTES } from '../src/worker/mcp/routes'
import { MAX_CURVE_POINTS, MAX_POWER_DAYS, tools } from '../src/worker/mcp/tools'
import { saveSyncSettings } from '../src/worker/sync/settings'
import { curve } from './fixtures'
import { migrate, startWorker } from './worker-env'

const names = [
  'get_consumption',
  'get_load_curve',
  'get_costs',
  'get_bill_forecast',
  'get_max_power',
  'get_anomalies',
  'get_sync_status',
  'get_tariff',
]
/** About 6000 tokens for a model. */
const MAX_RESULT_CHARS = 24_000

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
  readToken = (await createApiToken(db, { name: 'Assistant', scope: 'read' })).token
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
    'DELETE FROM settings',
    'DELETE FROM api_budget',
    'DELETE FROM sync_job_day',
    "UPDATE sync_job SET status = 'idle', last_error = NULL, blocked_until = NULL, blocked_reason = NULL",
  ),
)

const run = (...sql: string[]) => db.batch(sql.map((statement) => db.prepare(statement)))
const insertDaily = (dates: string[], wh: number) =>
  db
    .prepare(
      `INSERT INTO day (date, official_wh, expected_minutes)
       SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1) WHERE true
       ON CONFLICT (date) DO UPDATE SET official_wh = excluded.official_wh`,
    )
    .bind(JSON.stringify(dates.map((date) => [date, wh, minutesInDay(date)])))
    .run()
const insertPower = (dates: string[], va: (index: number) => number) =>
  db
    .prepare(
      `INSERT INTO max_power SELECT value ->> 0, value ->> 1, value ->> 2, 'now' FROM json_each(?1)`,
    )
    .bind(JSON.stringify(dates.map((date, i) => [date, va(i), `${date} 19:00:00`])))
    .run()
const store = (intervals: Interval[]) =>
  ingest(db, {
    id: 'push',
    datasets: ['load_curve'],
    read: async () => ({ load_curve: intervals }),
  })

// Invented prices.
const base = [
  "INSERT INTO tariff VALUES (1, '2020-01-01', 'base', 9, 30)",
  "INSERT INTO tariff_price VALUES (1, 'base', 0.2)",
]
const tempo = [
  "INSERT INTO tariff VALUES (1, '2020-01-01', 'tempo', 9, 30)",
  `INSERT INTO tariff_price VALUES (1, 'blue_hp', 0.2), (1, 'blue_hc', 0.1), (1, 'white_hp', 0.4),
     (1, 'white_hc', 0.3), (1, 'red_hp', 2), (1, 'red_hc', 1)`,
]

type Rpc = {
  jsonrpc: '2.0'
  id: string | number | null
  result?: Record<string, any>
  error?: { code: number; message: string; data?: unknown }
}
type SendOptions = { token?: string | null; headers?: Record<string, string>; path?: string }

function send(body: unknown, { token = readToken, headers, path = '/mcp' }: SendOptions = {}) {
  return worker.mf.dispatchFetch('http://localhost' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}
async function rpc(body: unknown, options?: SendOptions): Promise<{ status: number } & Rpc> {
  const response = await send(body, options)
  expect(response.headers.get('content-type')).toMatch(/application\/json/)
  expect(response.headers.get('cache-control')).toBe('no-store')
  return { status: response.status, ...((await response.json()) as Rpc) }
}
const request = (method: string, params?: object) => ({ jsonrpc: '2.0', id: 1, method, params })

/** A request of the 2026-07-28 revision, with its metadata in the body and the headers. */
function modern(method: string, params: { name?: string; [key: string]: unknown } = {}) {
  const version = '2026-07-28'
  return {
    body: request(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    }),
    headers: {
      'MCP-Protocol-Version': version,
      'Mcp-Method': method,
      ...(params.name && { 'Mcp-Name': params.name }),
    } as Record<string, string>,
  }
}

async function callRaw(name: string, args?: object) {
  const { status, result } = await rpc(request('tools/call', { name, arguments: args }))
  expect(status).toBe(200)
  expect(result!.content).toEqual([{ type: 'text', text: expect.any(String) }])
  return { text: result!.content[0].text as string, isError: result!.isError as boolean | undefined }
}
async function call(name: string, args?: object): Promise<any> {
  const { text, isError } = await callRaw(name, args)
  expect(isError, text).toBeUndefined()
  expect(text.length).toBeLessThan(MAX_RESULT_CHARS)
  return JSON.parse(text)
}

describe('access', () => {
  it.each(['/mcp', '/mcp/'])('never answers anonymously on %s', async (path) => {
    for (const method of ['initialize', 'tools/list', 'server/discover']) {
      const response = await send(request(method), { token: null, path })
      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toContain('Bearer')
      expect(await response.text()).not.toContain('get_')
    }
    expect((await rpc(request('ping'), { path })).status).toBe(200)
  })

  it('refuses an unknown token, a revoked one and the push scope', async () => {
    expect((await send(request('tools/list'), { token: `lw_${'A'.repeat(43)}` })).status).toBe(401)
    const { token, record } = await createApiToken(db, { name: 'Old', scope: 'read' })
    expect((await send(request('ping'), { token })).status).toBe(200)
    await db.prepare("UPDATE api_token SET revoked_at = 'now' WHERE id = ?").bind(record.id).run()
    expect((await send(request('ping'), { token })).status).toBe(401)
    expect((await send(request('tools/list'), { token: pushToken })).status).toBe(403)
  })

  it('refuses requests from other websites', async () => {
    for (const Origin of ['https://evil.example', 'null']) {
      expect((await send(request('ping'), { headers: { Origin } })).status).toBe(403)
    }
    expect((await send(request('ping'), { headers: { Origin: 'http://localhost' } })).status).toBe(200)
  })
})

describe('protocol', () => {
  it.each([
    ['2025-11-25', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2024-11-05', '2025-11-25'],
    ['2026-07-28', '2025-11-25'],
  ])('initialize: a client asking for %s gets %s', async (protocolVersion, agreed) => {
    const params = { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    const response = await send(request('initialize', params))
    expect(response.headers.has('mcp-session-id')).toBe(false)
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: agreed,
        capabilities: { tools: {} },
        serverInfo: { name: 'linkwatt', title: 'Linkwatt', version: expect.stringMatching(/^2\./) },
        instructions: expect.stringContaining('Paris'),
      },
    })
  })

  it('accepts notifications without an answer', async () => {
    const response = await send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(response.status).toBe(202)
    expect(await response.text()).toBe('')
  })

  it('serves the 2026-07-28 revision without a handshake', async () => {
    const discover = modern('server/discover')
    expect((await rpc(discover.body, discover)).result).toMatchObject({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: { tools: {} },
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'linkwatt' } },
    })
    const list = modern('tools/list')
    const { result } = await rpc(list.body, list)
    expect(result).toMatchObject({ resultType: 'complete', ttlMs: 300_000 })
    expect(result!.tools).toHaveLength(names.length)

    const tariff = modern('tools/call', { name: 'get_tariff' })
    expect((await rpc(tariff.body, tariff)).result).toMatchObject({ resultType: 'complete' })
    tariff.headers['Mcp-Name'] = `=?base64?${btoa('get_tariff')}?=`
    expect((await rpc(tariff.body, tariff)).status).toBe(200)

    // Both belong to the earlier revisions.
    for (const method of ['initialize', 'ping']) {
      const old = modern(method)
      expect(await rpc(old.body, old)).toMatchObject({ status: 404, error: { code: -32601 } })
    }
  })

  it('rejects 2026-07-28 metadata that is missing or disagrees with the headers', async () => {
    const { body, headers } = modern('tools/call', { name: 'get_tariff' })
    const { 'MCP-Protocol-Version': version, ...others } = headers
    for (const wrong of [
      others,
      { ...headers, 'MCP-Protocol-Version': '2025-11-25' },
      { ...headers, 'Mcp-Method': 'tools/list' },
      { ...headers, 'Mcp-Name': 'get_costs' },
      { ...headers, 'Mcp-Name': '=?base64?***?=' },
      { 'MCP-Protocol-Version': version },
    ] as Record<string, string>[]) {
      expect(await rpc(body, { headers: wrong })).toMatchObject({
        status: 400,
        id: 1,
        error: { code: -32020 },
      })
    }
    expect(await rpc(request('tools/list'), { headers })).toMatchObject({
      status: 400,
      error: { code: -32602 },
    })
  })

  it('lists the supported versions when it refuses one', async () => {
    const { body } = modern('tools/list')
    const meta = (body.params as { _meta: Record<string, unknown> })._meta
    meta['io.modelcontextprotocol/protocolVersion'] = '1900-01-01'
    const headers = { 'MCP-Protocol-Version': '1900-01-01' }
    expect(await rpc(body, { headers })).toMatchObject({
      status: 400,
      error: { code: -32022, data: { supported: ['2026-07-28'], requested: '1900-01-01' } },
    })
    const old = await rpc(request('tools/list'), { headers })
    expect(old).toMatchObject({ status: 400, error: { code: -32000 } })
    expect(old.error!.message).toContain('2025-11-25')
  })

  it.each([
    ['broken JSON', '{', -32700],
    ['a batch', [request('ping')], -32600],
    ['another JSON-RPC version', { ...request('ping'), jsonrpc: '1.0' }, -32600],
    ['a response', { jsonrpc: '2.0', id: 1, result: {} }, -32600],
    ['a null id', { ...request('ping'), id: null }, -32600],
    ['a fractional id', { ...request('ping'), id: 1.5 }, -32600],
    ['null', 'null', -32600],
    ['params that are a list', { ...request('ping'), params: [] }, -32602],
  ])('rejects %s', async (_, body, code) => {
    expect(await rpc(body)).toMatchObject({ status: 400, error: { code } })
  })

  it('reports unknown methods, tools and cursors as JSON-RPC errors', async () => {
    for (const [body, code] of [
      [request('resources/list'), -32601],
      [request('server/discover'), -32601],
      [request('initialize', {}), -32602],
      [request('tools/list', { cursor: 'x' }), -32602],
      [request('tools/call'), -32602],
      [request('tools/call', { name: 'delete_everything' }), -32602],
      [request('tools/call', { name: 'toString' }), -32602],
      [request('tools/call', { name: 'get_tariff', arguments: [] }), -32602],
    ] as const) {
      expect(await rpc(body)).toMatchObject({ status: 200, id: 1, error: { code } })
    }
  })

  it('only takes small JSON POST requests', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await worker.mf.dispatchFetch('http://localhost/mcp', {
        method,
        headers: { Authorization: `Bearer ${readToken}` },
      })
      // The Access or token check comes first for every method.
      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
      await response.text()
    }
    expect((await rpc(request('ping'), { headers: { 'Content-Type': 'text/plain' } })).status).toBe(415)
    const padded = request('ping', { padding: 'x'.repeat(MAX_MCP_BYTES) })
    expect(await rpc(padded)).toMatchObject({ status: 413, error: { code: -32600 } })
  })
})

describe('tools/list', () => {
  it('describes every tool as read-only', async () => {
    const { result } = await rpc(request('tools/list'))
    expect(result!.tools.map((tool: { name: string }) => tool.name)).toEqual(names)
    for (const tool of result!.tools) {
      expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false })
      expect(tool.description.length).toBeGreaterThan(50)
      expect(tool.inputSchema.type).toBe('object')
    }
    expect(JSON.stringify(result).length).toBeLessThan(10_000)
  })

  it.each(tools.map((tool) => [tool.name, tool] as const))(
    '%s publishes the schema that validates its input',
    (_, tool) => {
      const { $schema, ...derived } = z.toJSONSchema(tool.input, { io: 'input' })
      const published = JSON.parse(JSON.stringify(tool.inputSchema))
      for (const property of Object.values<{ description?: string }>(published.properties)) {
        expect(property.description).toBeTruthy()
        delete property.description
      }
      expect(published).toEqual(derived)
    },
  )
})

describe('tools/call', () => {
  it('get_consumption returns a month, its days and the month before', async () => {
    await run(...base)
    await insertDaily(eachDate('2026-05-01', '2026-06-01'), 10_000)
    await insertDaily(eachDate('2026-06-01', '2026-07-01'), 12_400)
    const month = await call('get_consumption', { period: 'month', date: '2026-06-15' })
    expect(month).toMatchObject({
      label: '2026-06',
      start: '2026-06-01',
      endExclusive: '2026-07-01',
      complete: true,
      lowerBound: false,
      totalWh: 372_000,
      avgDailyWh: 12_400,
      priceBandsWh: { base: 372_000 },
      previous: { totalWh: 310_000, deltaWh: 62_000, avgDailyChangePercent: 24 },
    })
    expect(month.series).toHaveLength(30)
    expect(month.series[0]).toEqual({ label: '2026-06-01', totalWh: 12_400, lowerBound: false })

    await run("DELETE FROM day WHERE date = '2026-06-10'")
    const partial = await call('get_consumption', { date: '2026-06-15' })
    expect(partial).toMatchObject({ complete: false, lowerBound: true, missingDays: 1 })
  })

  it('get_consumption and get_costs work without any data', async () => {
    const yesterday = addDays(parisToday(), -1)
    const day = await call('get_consumption', { period: 'day' })
    expect(day).toMatchObject({ start: yesterday, totalWh: null, complete: false })
    const costs = await call('get_costs')
    expect(costs).toMatchObject({ period: 'month', totalEur: null, complete: false })
  })

  it('get_costs tells whether the amount is complete', async () => {
    await run(...base)
    await insertDaily(eachDate('2026-06-01', '2026-07-01'), 12_400)
    const args = { period: 'month', date: '2026-06-15' }
    expect(await call('get_costs', args)).toMatchObject({
      complete: true,
      energyEur: 74.4,
      subscriptionEur: 30,
      totalEur: 104.4,
      priceBands: { base: { wh: 372_000, eur: 74.4 } },
    })
    await run("DELETE FROM day WHERE date = '2026-06-10'")
    expect(await call('get_costs', args)).toMatchObject({ complete: false, lowerBound: true })
    await run('DELETE FROM tariff')
    expect(await call('get_costs', args)).toMatchObject({
      complete: false,
      totalEur: null,
      unpricedWh: 29 * 12_400,
    })
  })

  it('get_load_curve gives local times on the day the clocks go back', async () => {
    await store(curve('2026-10-25', (hour) => hour * 100, 60))
    const day = await call('get_load_curve', { date: '2026-10-25' })
    expect(day).toMatchObject({ complete: true, expectedMinutes: 1500, summedByHour: false })
    expect(day.points).toHaveLength(25)
    expect(day.points.slice(2, 4)).toEqual([
      { start: '2026-10-25T02:00+02:00', minutes: 60, averageW: 200, wh: 200 },
      { start: '2026-10-25T02:00+01:00', minutes: 60, averageW: 200, wh: 200 },
    ])
    expect(await call('get_load_curve')).toMatchObject({
      date: addDays(parisToday(), -1),
      complete: false,
      totalWh: null,
      points: [],
    })
  })

  it('get_load_curve sums up a fine curve by hour', async () => {
    const points = curve('2026-05-10', () => 1000, 1)
    expect(points.length).toBeGreaterThan(MAX_CURVE_POINTS)
    await store(points)
    const day = await call('get_load_curve', { date: '2026-05-10' })
    expect(day).toMatchObject({ complete: true, summedByHour: true, totalWh: 24_000 })
    expect(day.points).toHaveLength(24)
    expect(day.points[23]).toEqual({
      start: '2026-05-10T23:00+02:00',
      minutes: 60,
      averageW: 1000,
      wh: 1000,
    })
  })

  it('get_bill_forecast labels its projection as an estimate', async () => {
    await run(...base)
    const today = parisToday()
    const start = `${today.slice(0, 7)}-01`
    await insertDaily(eachDate(addDays(start, -28), today), 10_000)
    const forecast = await call('get_bill_forecast')
    const length = eachDate(start, addMonths(start, 1)).length
    expect(forecast).toMatchObject({ month: today.slice(0, 7), estimate: true })
    expect(forecast.projection.totalEur).toBeCloseTo(length * 2 + 30, 2)
  })

  it('get_max_power returns the peak and at most ten days', async () => {
    await run(...base)
    await insertPower(eachDate('2025-01-01', '2026-01-01'), (i) => 3000 + i * 10)
    const year = await call('get_max_power', { period: 'year', date: '2025-06-01' })
    const peak = {
      date: '2025-12-31',
      va: 6640,
      at: '2025-12-31 19:00:00',
      subscribedKva: 9,
      percentOfSubscribed: 73.8,
    }
    expect(year).toMatchObject({ label: '2025', daysWithData: 365, peak })
    expect(year.highestDays).toHaveLength(MAX_POWER_DAYS)
    expect(await call('get_max_power', { period: 'day', date: '2024-01-01' })).toMatchObject({
      peak: null,
      highestDays: [],
    })
  })

  it('get_anomalies returns unusual days and power warnings', async () => {
    await run(...base)
    await insertDaily(eachDate('2026-05-01', '2026-07-01'), 10_000)
    await insertDaily(['2026-06-25'], 30_000)
    await insertPower(['2026-06-20'], () => 9100)
    expect(await call('get_anomalies', { date: '2026-06-30', days: 20 })).toEqual({
      start: '2026-06-11',
      endExclusive: '2026-07-01',
      energy: [{ date: '2026-06-25', wh: 30_000, baselineWh: 10_000, score: 40, direction: 'high' }],
      power: [
        {
          date: '2026-06-20',
          va: 9100,
          at: '2026-06-20 19:00:00',
          subscribedKva: 9,
          percentOfSubscribed: 101.1,
          level: 'over',
        },
      ],
    })
  })

  it('get_sync_status leaves out settings and error messages', async () => {
    await run(
      `UPDATE sync_job SET status = 'error', last_error = 'raw upstream text', blocked_reason = 'raw reason',
         blocked_until = '2999-01-01T00:00:00.000Z'`,
    )
    const status = await call('get_sync_status')
    expect(status).toMatchObject({
      automaticSync: false,
      providerCallsToday: { used: 0, limit: 3 },
      pausedByProvider: true,
      pausedUntil: '2999-01-01T00:00:00.000Z',
    })
    expect(status.datasets).toContainEqual({
      dataset: 'daily',
      status: 'error',
      source: null,
      lastAttemptAt: null,
      lastSuccessAt: null,
    })
    expect(status.gaps.days).toHaveLength(14 * 3)
    expect(JSON.stringify(status)).not.toMatch(/raw|CONSO/)
  })

  it('get_sync_status reflects collector budget and paused state', async () => {
    const seen = new Date().toISOString()
    await db
      .prepare("INSERT INTO settings (key, value) VALUES ('collector_last_seen', ?1)")
      .bind(seen)
      .run()
    await db
      .prepare("INSERT INTO api_budget (service, date, used) VALUES ('conso', ?1, 3)")
      .bind(parisToday())
      .run()

    // Recommended collector setup: Worker paused, collector active.
    await saveSyncSettings(db, { consoDailyBudget: 0, collectorDailyBudget: 3 })
    expect(await call('get_sync_status')).toMatchObject({
      automaticSync: true,
      providerCallsToday: { used: 3, limit: 3 },
    })

    // Both paused while collect.yml still pings coverage.
    await saveSyncSettings(db, { consoDailyBudget: 0, collectorDailyBudget: 0 })
    expect(await call('get_sync_status')).toMatchObject({
      automaticSync: false,
      providerCallsToday: { used: 3, limit: 0 },
    })

    // Collector active alongside a lower or higher Worker budget uses the larger limit.
    await saveSyncSettings(db, { consoDailyBudget: 2, collectorDailyBudget: 3 })
    expect(await call('get_sync_status')).toMatchObject({
      automaticSync: true,
      providerCallsToday: { used: 3, limit: 3 },
    })
    await saveSyncSettings(db, { consoDailyBudget: 3, collectorDailyBudget: 1 })
    expect(await call('get_sync_status')).toMatchObject({
      automaticSync: true,
      providerCallsToday: { used: 3, limit: 3 },
    })

    // Silent collector does not count as automatic sync even when its budget is non-zero.
    await saveSyncSettings(db, { consoDailyBudget: 0, collectorDailyBudget: 3 })
    await db
      .prepare(
        "UPDATE settings SET value = '2020-01-01T00:00:00.000Z' WHERE key = 'collector_last_seen'",
      )
      .run()
    expect(await call('get_sync_status')).toMatchObject({
      automaticSync: false,
      providerCallsToday: { used: 3, limit: 0 },
    })
  })

  it('get_tariff returns the version of a date', async () => {
    await run(
      "INSERT INTO tariff VALUES (1, '2024-01-01', 'hphc', 6, 12.5), (2, '2025-02-01', 'base', 9, 15)",
      "INSERT INTO tariff_price VALUES (1, 'hp', 0.3), (1, 'hc', 0.2), (2, 'base', 0.25)",
      'INSERT INTO tariff_off_peak VALUES (1, 1350, 390), (1, 750, 870)',
    )
    expect(await call('get_tariff', { date: '2024-06-01' })).toEqual({
      date: '2024-06-01',
      tariff: {
        kind: 'hphc',
        validFrom: '2024-01-01',
        validUntilExclusive: '2025-02-01',
        subscribedKva: 6,
        subscriptionEurPerMonth: 12.5,
        pricesEurPerKwh: { hp: 0.3, hc: 0.2 },
        offPeakHours: ['12:30-14:30', '22:30-06:30'],
      },
    })
    expect((await call('get_tariff')).tariff).toMatchObject({
      kind: 'base',
      validUntilExclusive: null,
      offPeakHours: [],
    })
    expect(await call('get_tariff', { date: '2023-01-01' })).toMatchObject({ tariff: null })
  })

  it.each([
    ['get_consumption', { period: 'decade' }, /period/],
    ['get_consumption', { date: '2026-02-30' }, /date: not a valid date/],
    ['get_costs', { date: '10/05/2026' }, /^Invalid arguments\. date: expected YYYY-MM-DD$/],
    ['get_costs', { date: '1999-12-31' }, /date/],
    ['get_load_curve', { date: '2999-01-01' }, /date: in the future/],
    ['get_load_curve', { date: 20260510 }, /date/],
    ['get_anomalies', { days: 0 }, /days/],
    ['get_anomalies', { days: 93 }, /days/],
    ['get_anomalies', { days: '30' }, /days/],
    ['get_bill_forecast', { month: '2026-05' }, /month/],
  ])('%s explains why %j is invalid', async (name, args, reason) => {
    const { text, isError } = await callRaw(name, args)
    expect(isError).toBe(true)
    expect(text).toMatch(reason)
  })

  it('does not echo long invalid input', async () => {
    const { text } = await callRaw('get_tariff', { ['x'.repeat(5000)]: 1 })
    expect(text.length).toBeLessThanOrEqual(500)
  })

  it('keeps the largest results small', async () => {
    await run(...tempo)
    const dates = eachDate('2024-12-01', '2026-01-01')
    await insertDaily(dates, 12_345.678)
    // Isolated spikes, and a power far above the contract every day.
    await insertDaily(
      dates.filter((_, i) => i % 3 === 0),
      98_765.432,
    )
    await insertPower(dates, () => 12_345)
    await db
      .prepare("INSERT INTO tempo SELECT value, 'white' FROM json_each(?1)")
      .bind(JSON.stringify(dates))
      .run()
    await store(curve('2025-10-26', (hour) => 1234.567 + hour, 15))

    const date = '2025-10-26'
    for (const period of ['day', 'week', 'month', 'year']) {
      await call('get_consumption', { period, date })
      await call('get_costs', { period, date })
      await call('get_max_power', { period, date })
    }
    expect((await call('get_load_curve', { date })).points).toHaveLength(MAX_CURVE_POINTS)
    const { energy, power } = await call('get_anomalies', { date, days: 92 })
    expect(energy.length).toBeGreaterThan(20)
    expect(power).toHaveLength(92)
  })

  it('hides internal errors', async () => {
    await run('ALTER TABLE tariff RENAME TO tariff_away')
    try {
      const { text, isError } = await callRaw('get_tariff')
      expect(isError).toBe(true)
      expect(text).toBe('Linkwatt could not read its data. Try again later.')
    } finally {
      await run('ALTER TABLE tariff_away RENAME TO tariff')
    }
  })
})
