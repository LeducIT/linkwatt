import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { runCollector } from '../scripts/collector'
import { type Coverage } from '../src/domain/collection'
import { addDays, addMonths, daysBetween, eachDate } from '../src/domain/dates'
import { meterFingerprint, METER_HEADER } from '../src/domain/meter'
import worker from '../src/worker'
import { ingest } from '../src/worker/ingest'
import { closeConso } from '../src/worker/sync/budget'
import { collectorCoverage } from '../src/worker/sync/collector'
import { saveSyncSettings } from '../src/worker/sync/settings'
import { syncStatus } from '../src/worker/sync/status'
import { measure, PRM } from './conso-mock'
import {
  ORIGIN,
  TODAY,
  db,
  env,
  pushToken,
  readToken,
  fingerprint,
  logs,
  at,
  rows,
  used,
  network,
  secrets,
  io,
  run,
  store,
  storeAll,
  coverage,
  page,
  enedis,
} from './collector-env'

describe('configuration', () => {
  const nothing = vi.fn<typeof fetch>()

  it('does nothing, successfully, without any secret', async () => {
    for (const environment of [{}, { CONSO_PRM: '', LINKWATT_URL: ' ' }]) {
      expect(await runCollector(environment, io(nothing))).toBe(0)
    }
    expect(nothing).not.toHaveBeenCalled()
    expect(logs[0]).toContain('not set up')
  })

  it('names only the missing secrets when some exist', async () => {
    expect(await run(nothing, { LINKWATT_URL: '', CONSO_API_TOKEN: '' })).toBe(1)
    expect(logs).toEqual(['Missing secrets: CONSO_API_TOKEN, LINKWATT_URL.'])
    expect(nothing).not.toHaveBeenCalled()
  })

  it.each([
    ['CONSO_PRM', '123'],
    ['LINKWATT_PUSH_TOKEN', 'something'],
    ['LINKWATT_URL', 'http://linkwatt.example.com'],
    ['LINKWATT_URL', 'ws://localhost'],
    ['LINKWATT_URL', 'ftp://localhost'],
    ['LINKWATT_URL', 'https://linkwatt.example.com/app'],
    ['LINKWATT_URL', 'https://user:secret@linkwatt.example.com'],
    ['LINKWATT_URL', 'linkwatt'],
  ])('refuses an invalid %s before any request', async (name, value) => {
    expect(await run(nothing, { [name]: value })).toBe(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(`${name} is invalid`)
    expect(logs[0]).not.toContain(value)
    expect(nothing).not.toHaveBeenCalled()
  })

  it('uses GitHub annotations, and masks what derives from the secrets', async () => {
    const { fetcher } = network({ conso: () => new Response(page, { status: 403 }) })
    expect(await run(fetcher, { GITHUB_ACTIONS: 'true' })).toBe(1)
    expect(logs).toContain(`::add-mask::${fingerprint}`)
    expect(logs.at(-1)).toMatch(/^::error::Conso API refused the call \(HTTP 403\)/)
  })
})

describe('a daily run', () => {
  it('reads the coverage, then stores each answer before the next call', async () => {
    const { calls, requests, conso, fetcher } = network()
    expect(await run(fetcher)).toBe(0)
    // Yesterday, and as much history as the same call can bring.
    expect(calls).toEqual([
      { dataset: 'daily', start: addDays(TODAY, -179), end: TODAY },
      { dataset: 'load_curve', start: addDays(TODAY, -7), end: TODAY },
      { dataset: 'max_power', start: addDays(TODAY, -179), end: TODAY },
    ])
    const push = 'POST /api/ingest/push'
    const [reserve, outcome] = ['POST /api/ingest/reserve', 'POST /api/ingest/outcome']
    expect(requests).toEqual([
      'GET /api/ingest/coverage',
      ...[reserve, push, push, outcome],
      // Seven half-hourly days, at most 150 points per push.
      ...[reserve, push, push, push, outcome],
      ...[reserve, push, push, outcome],
    ])
    expect(await used()).toBe(3)
    expect(conso.mock.calls[0][1]).toMatchObject({
      redirect: 'manual',
      headers: { 'User-Agent': expect.stringContaining('Linkwatt/') },
    })
    const now = await coverage()
    expect(now.of('daily').missingDays).toBe(daysBetween(now.of('daily').from, TODAY) - 179)
    expect(now.of('load_curve').missing.at(-1)!.end).toBe(addDays(TODAY, -7))
  })

  it('succeeds without a call when nothing is missing', async () => {
    await storeAll()
    const { calls, requests, fetcher } = network()
    expect(await run(fetcher)).toBe(0)
    expect(calls).toEqual([])
    expect(requests).toEqual(['GET /api/ingest/coverage'])
    expect(logs).toEqual(['Nothing to fetch.'])
    expect((await coverage()).datasets.every(({ missing }) => missing.length === 0)).toBe(true)
  })

  it('only fetches the datasets chosen in the settings', async () => {
    await saveSyncSettings(db, { datasets: ['max_power'] })
    const { calls, fetcher } = network()
    await run(fetcher)
    expect(calls.map(({ dataset }) => dataset)).toEqual(['max_power', 'max_power', 'max_power'])
    // Newest first, without overlap.
    expect(calls[1].end).toBe(calls[0].start)
    expect(calls[2].end).toBe(calls[1].start)
  })

  it('makes no further call when it is run again', async () => {
    const { calls, fetcher } = network()
    await run(fetcher)
    expect(await run(fetcher)).toBe(0)
    expect(calls).toHaveLength(3)
    expect(logs.at(-1)).toBe('The calls of the day are already used.')
  })

  it('leaves a late day for tomorrow, and does not ask for it again today', async () => {
    const yesterday = addDays(TODAY, -1)
    await storeAll({ daily: [yesterday], load_curve: [yesterday] })
    const late = network({
      conso: ({ dataset }) =>
        dataset === 'daily'
          ? enedis(404, { error: 'no_data_found', error_description: 'no measure found' })
          : Response.json({ grandeur: [] }),
    })
    expect(await run(late.fetcher)).toBe(0)
    expect(await run(late.fetcher)).toBe(0)
    expect(late.calls).toHaveLength(2)
    expect(await rows('SELECT * FROM conso_unavailable')).toEqual([])

    vi.setSystemTime(at(addDays(TODAY, 1)))
    const next = network()
    expect(await run(next.fetcher)).toBe(0)
    // Two days in one call.
    expect(next.calls).toContainEqual({ dataset: 'daily', start: yesterday, end: addDays(TODAY, 1) })
    expect(next.calls).toContainEqual({
      dataset: 'load_curve',
      start: yesterday,
      end: addDays(TODAY, 1),
    })
  })

  it('makes no call to Conso API when the coverage cannot be read', async () => {
    for (const answer of [
      () => new Response('<html>down</html>', { status: 502 }),
      () => new Response(null, { status: 302, headers: { Location: 'https://login.example.com' } }),
      () => Response.json({ hello: 1 }),
    ]) {
      const { calls, fetcher } = network({ instance: async () => answer() })
      expect(await run(fetcher)).toBe(1)
      expect(calls).toEqual([])
    }
    expect(logs[1]).toContain('Bypass')
  })
})

describe('a failed push', () => {
  it('keeps what is stored, stops, and leaves the rest as a gap', async () => {
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    let pushes = 0
    const { calls, requests, fetcher } = network({
      instance: async (path, forward) =>
        path.endsWith('/push') && ++pushes > 1 ? new Response('', { status: 500 }) : forward(),
    })
    expect(await run(fetcher)).toBe(1)
    expect(logs.at(-1)).toMatch(/^Push 2 of 3 failed/)
    expect(calls).toHaveLength(1)
    // The instance alone is asked again.
    expect(requests.filter((request) => request.endsWith('/push'))).toHaveLength(4)
    expect(requests.at(-1)).toBe('POST /api/ingest/outcome')
    expect(await rows('SELECT result FROM conso_call')).toEqual([{ result: 'push_failed' }])
    // The last half-hour of the third day came with the second push.
    const { missing } = (await coverage()).of('load_curve')
    expect(missing.at(-1)).toEqual({ start: addDays(TODAY, -5), end: TODAY })

    vi.setSystemTime(at(addDays(TODAY, 1)))
    const next = network()
    expect(await run(next.fetcher)).toBe(0)
    expect(next.calls).toContainEqual({
      dataset: 'load_curve',
      start: addDays(TODAY, -5),
      end: addDays(TODAY, 1),
    })
  })

  it('keeps an old gap in the gap lane after a failed push, ahead of backfill', async () => {
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    const gap = eachDate('2026-03-01', '2026-03-08')
    // Stored from 2026-01-01 onward, leaving older history to backfill before that.
    await store('load_curve', '2026-01-01', TODAY, gap)
    let pushes = 0
    const { fetcher } = network({
      instance: async (path, forward) =>
        path.endsWith('/push') && ++pushes > 1 ? new Response('', { status: 500 }) : forward(),
    })
    expect(await run(fetcher)).toBe(1)
    // Same day: the remaining gap days wait until tomorrow.
    const sameDay = await coverage()
    expect(sameDay.of('load_curve').waitingDays).toBeGreaterThan(0)
    expect(sameDay.next.some((call) => call.lane === 'gap')).toBe(false)

    // Next day: the remaining gap days return directly as a gap, before backfill.
    vi.setSystemTime(at(addDays(TODAY, 1)))
    await store('load_curve', TODAY, addDays(TODAY, 1))
    const nextDay = await coverage()
    expect(nextDay.next[0]).toEqual({
      dataset: 'load_curve',
      lane: 'gap',
      start: '2026-03-03',
      end: '2026-03-08',
    })
    const next = network()
    expect(await run(next.fetcher)).toBe(0)
    expect(next.calls[0]).toEqual({ dataset: 'load_curve', start: '2026-03-03', end: '2026-03-08' })
  })
})

describe('the endpoints', () => {
  const id = '00000000-0000-4000-8000-000000000000'
  const endpoints: [string, string, object | undefined][] = [
    ['GET', '/api/ingest/coverage', undefined],
    [
      'POST',
      '/api/ingest/reserve',
      { dataset: 'daily', start: '2026-05-01', end: '2026-05-02', lane: 'gap' },
    ],
    ['POST', '/api/ingest/outcome', { id, result: 'ok', status: 200 }],
  ]
  const send = (
    method: string,
    path: string,
    body: object | undefined,
    headers: Record<string, string>,
  ) =>
    worker.fetch(
      new Request(ORIGIN + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body && JSON.stringify(body),
      }),
      env,
    )

  it.each(endpoints)('%s %s takes a push token of this meter only', async (method, path, body) => {
    const meter = { [METER_HEADER]: fingerprint }
    const push = { Authorization: `Bearer ${pushToken}` }
    const status = async (headers: Record<string, string>) =>
      (await send(method, path, body, headers)).status
    await store('daily', '2026-04-01', '2026-04-02')
    await db.prepare("INSERT INTO settings VALUES ('meter_fingerprint', ?1)").bind(fingerprint).run()

    expect(await status(meter)).toBe(401)
    expect(await status({ ...meter, Authorization: `Bearer lw_${'A'.repeat(43)}` })).toBe(401)
    expect(await status({ ...meter, Authorization: `Bearer ${readToken}` })).toBe(403)
    expect(await status(push)).toBe(400)
    expect(await status({ ...push, [METER_HEADER]: PRM })).toBe(400)
    const other = await meterFingerprint('11111111111111')
    expect(await status({ ...push, [METER_HEADER]: other })).toBe(409)
    expect(await rows('SELECT * FROM conso_call')).toEqual([])

    const response = await send(method, path, body, { ...push, ...meter })
    expect(response.status).toBe({ coverage: 200, reserve: 201, outcome: 409 }[path.split('/')[3]])
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('keeps a push token out of everything next to them', async () => {
    const headers = { Authorization: `Bearer ${pushToken}`, [METER_HEADER]: fingerprint }
    for (const [method, path] of [
      ['GET', '/api/ingest'],
      ['GET', '/api/ingest/push'],
      ['GET', '/api/ingest/reserve'],
      ['GET', '/api/ingest/coverage/all'],
      ['GET', '/api/ingest/coverage/'],
      ['HEAD', '/api/ingest/coverage'],
      ['PUT', '/api/ingest/coverage'],
      ['GET', '/api/sync'],
      ['PATCH', '/api/sync/settings'],
      ['POST', '/api/sync/collector/ignore-worker-ban'],
    ]) {
      const response = await send(method, path, undefined, headers)
      expect([method, path, response.status]).toEqual([method, path, 403])
    }
  })

  it('returns dates, counts and states, and nothing about the consumption or the owner', async () => {
    await run(network().fetcher)
    await saveSyncSettings(db, { datasets: ['daily', 'max_power', 'load_curve'] })
    await db.prepare("INSERT INTO settings VALUES ('latitude', '48.1234')").run()
    await db
      .prepare("UPDATE sync_job SET last_error = 'upstream text', blocked_reason = 'upstream text'")
      .run()
    const response = await send('GET', '/api/ingest/coverage', undefined, {
      Authorization: `Bearer ${pushToken}`,
      [METER_HEADER]: fingerprint,
    })
    const text = await response.text()
    for (const secret of ['6100', '2475', '48.12', 'upstream', PRM, fingerprint, 'wh', 'eur']) {
      expect(text).not.toContain(secret)
    }
    const { datasets, next, ...rest } = JSON.parse(text) as Coverage
    expect(rest).toEqual({
      today: TODAY,
      budget: { limit: 3, used: 3, remaining: 0 },
      busy: false,
      ban: { active: false, until: null, by: null, ignored: false },
    })
    expect(next).toEqual([])
    expect(Object.keys(datasets[0]).sort()).toEqual(
      ['dataset', 'from', 'missing', 'missingDays', 'since', 'unavailableDays', 'waitingDays'].sort(),
    )
  })

  it('closes a call once, and only a call of the collector', async () => {
    await db
      .prepare(
        `INSERT INTO conso_call (id, caller, dataset, start, end_exclusive, date, created_at, expires_at)
         VALUES (?1, 'worker', 'daily', '2026-05-01', '2026-05-02', ?2, '2026-05-10', '2026-05-11')`,
      )
      .bind(id, TODAY)
      .run()
    const headers = { Authorization: `Bearer ${pushToken}`, [METER_HEADER]: fingerprint }
    const blocked = { id, result: 'blocked', status: 403 }
    expect((await send('POST', '/api/ingest/outcome', blocked, headers)).status).toBe(409)
    expect(
      await closeConso(db, { id, caller: 'collector', result: 'blocked', status: 403 }, new Date()),
    ).toBe(false)
    expect((await syncStatus(env, new Date())).ban.count).toBe(0)
    await db.prepare("UPDATE conso_call SET caller = 'collector'").run()
    expect((await send('POST', '/api/ingest/outcome', blocked, headers)).status).toBe(200)
    expect((await send('POST', '/api/ingest/outcome', blocked, headers)).status).toBe(409)
    expect((await syncStatus(env, new Date())).ban.count).toBe(1)
  })

  it('fits the free plan over 36 months with many holes', async () => {
    const odd = eachDate(addMonths(TODAY, -36), TODAY).filter((_, i) => i % 2 === 0)
    await storeAll({ daily: odd, load_curve: odd, max_power: odd })
    await db
      .prepare(
        `INSERT INTO sync_job_day (dataset, date, status, attempts, last_attempt_at, collector_attempts)
         SELECT 'daily', value, 'missing', 1, '2026-01-01', 1 FROM json_each(?1)`,
      )
      .bind(JSON.stringify(odd))
      .run()
    let statements = 0
    const counting = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          if (key === 'prepare') statements++
          return value.apply(target, args)
        }
      },
    })
    const result = await collectorCoverage(counting, new Date())
    expect(statements).toBeLessThan(20)
    expect(result.next).toHaveLength(3)
    expect(result.datasets[0].missingDays).toBe(odd.length)
  })
})

describe('GET /api/sync', () => {
  it('tells when the collector has gone quiet', async () => {
    expect((await syncStatus(env, new Date())).collector).toEqual({ lastSeenAt: null, silent: false })
    await run(network().fetcher)
    const lastSeenAt = new Date().toISOString()
    const later = (days: number) => syncStatus(env, at(addDays(TODAY, days)))
    expect((await later(2)).collector).toEqual({ lastSeenAt, silent: false })
    expect((await later(3)).collector).toEqual({ lastSeenAt, silent: true })
  })
})

describe('the script on plain Node', () => {
  const exec = promisify(execFile)
  let dir: string
  beforeAll(() => {
    // No node_modules here, nor in any parent folder.
    dir = mkdtempSync(join(tmpdir(), 'linkwatt-collector-'))
    for (const path of ['package.json', 'src', 'scripts'])
      cpSync(path, join(dir, path), { recursive: true })
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const node = (environment: Record<string, string>) =>
    exec(process.execPath, ['scripts/collector.ts'], {
      cwd: dir,
      env: { PATH: process.env.PATH, ...environment },
    }).then(
      ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
      (error: { code: number; stdout: string; stderr: string }) => ({
        code: error.code,
        output: error.stdout + error.stderr,
      }),
    )

  it('runs without any installed package', async () => {
    const { code, output } = await node({})
    expect(output).toBe('The collector is not set up here: none of its secrets exists. Nothing to do.\n')
    expect(code).toBe(0)
  })

  it('exits with 1, and prints one line, when the instance fails', async () => {
    const server = createServer((_, response) => response.writeHead(401).end('{"error":"private text"}'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const { code, output } = await node({ ...secrets(), LINKWATT_URL: `http://127.0.0.1:${port}` })
      expect(output).toBe('The Linkwatt instance refused LINKWATT_PUSH_TOKEN (HTTP 401).\n')
      expect(code).toBe(1)
    } finally {
      server.close()
    }
  })
})

describe('the workflow', () => {
  const text = readFileSync('.github/workflows/collect.yml', 'utf8').replace(/#.*/g, '')

  it('runs once a day in Paris time, never for a pull request, with few rights', () => {
    expect(text.match(/cron:/g)).toHaveLength(1)
    expect(text).toMatch(/cron: '43 10 \* \* \*'\n\s+timezone: Europe\/Paris/)
    expect(text).not.toMatch(/pull_request|upload-artifact|actions\/cache|npm (ci|install)|write/)
    expect(text).toMatch(/permissions:\n {2}contents: read\n/)
    expect(text).toContain('cancel-in-progress: false')
    expect(text).toContain('persist-credentials: false')
    expect(text).toContain('timeout-minutes: 5')
  })
})
