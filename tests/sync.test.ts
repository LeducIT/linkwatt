import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { addDays, dayBounds, parisClock } from '../src/domain/dates'
import type { MeterDataset } from '../src/domain/readings'
import { heatingDegreeDays } from '../src/domain/weather'
import type { Bindings } from '../src/worker/auth/middleware'
import { ingest } from '../src/worker/ingest'
import { bundleSource, type Bundle } from '../src/worker/ingest/source'
import { runDailySync } from '../src/worker/sync'
import { BACK_OFF_DAYS, callConso, reserveCall } from '../src/worker/sync/budget'
import { MAX_DAY_ATTEMPTS } from '../src/worker/sync/days'
import { loadSyncSettings, saveSyncSettings } from '../src/worker/sync/settings'
import { syncStatus } from '../src/worker/sync/status'
import { migrate, startWorker } from './worker-env'

// Every value is invented. The meter number is not a real one.
const PRM = '00000000000000'
const now = new Date('2026-05-10T08:05:00Z')
const yesterday = '2026-05-09'

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
let env: Bindings
beforeAll(async () => {
  worker = await startWorker()
  db = worker.db
  await migrate(db)
  env = {
    DB: db,
    // The sync never serves a page.
    ASSETS: {} as Fetcher,
    CONSO_API_BASE: 'https://conso.example',
    CONSO_API_TOKEN: 'fake-token',
    CONSO_PRM: PRM,
  }
}, 60_000)
afterAll(() => worker?.stop())
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await db.batch(
    [
      ...['interval', 'day', 'max_power', 'weather', 'tempo', 'tariff', 'settings', 'sync_job_day'],
      'api_budget',
    ]
      .map((table) => `DELETE FROM ${table}`)
      .concat(
        `UPDATE sync_job SET status = 'idle', source = NULL, last_attempt_at = NULL, last_success_at = NULL,
         last_error = NULL, blocked_until = NULL, blocked_reason = NULL, block_count = 0`,
      )
      .map((sql) => db.prepare(sql)),
  )
})

const rows = async (sql: string) => (await db.prepare(sql).all()).results
const later = (days: number) => new Date(now.getTime() + days * 86_400_000)

const names: Record<string, MeterDataset> = {
  consommation_quotidienne: 'daily',
  courbe_de_charge_consommation: 'load_curve',
  puissance_conso_max_quotidienne: 'max_power',
}

/** What Conso API answers for a range, half-hourly for the load curve. */
function measure(dataset: MeterDataset, start: string, end: string): object {
  const points: object[] = []
  for (let date = start; date < end; date = addDays(date, 1)) {
    if (dataset === 'daily') points.push({ v: '6100', d: date })
    if (dataset === 'max_power') points.push({ v: '2475', d: `${date} 04:40:46` })
    if (dataset === 'load_curve') {
      const bounds = dayBounds(date)
      for (let at = bounds.start + 1800; at <= bounds.end; at += 1800) {
        const clock = parisClock(at)
        const time = [Math.floor(clock.minute / 60), clock.minute % 60, 0]
        const stamp = `${clock.date} ${time.map((part) => String(part).padStart(2, '0')).join(':')}`
        points.push({ v: '500', d: stamp, p: 'PT30M' })
      }
    }
  }
  const [grandeurPhysique, unite] = {
    daily: ['EA', 'Wh'],
    load_curve: ['PA', 'W'],
    max_power: ['PMA', 'VA'],
  }[dataset]
  return { idPrm: PRM, grandeur: [{ grandeurMetier: 'CONS', grandeurPhysique, unite, points }] }
}

type Call = { dataset: MeterDataset; start: string; end: string }
const empty = () => Response.json({ grandeur: [] })

/** A fetch mock. Records each Conso API call, and lets a test replace the answer. */
function conso(answer: (call: Call) => Response | undefined = () => undefined) {
  const calls: Call[] = []
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input))
    if (url.hostname !== 'conso.example') throw new Error(`Unexpected host ${url.hostname}`)
    const call = {
      dataset: names[url.pathname.replace('/api/', '')],
      start: url.searchParams.get('dateDebut')!,
      end: url.searchParams.get('dateFin')!,
    }
    calls.push(call)
    return answer(call) ?? Response.json(measure(call.dataset, call.start, call.end))
  })
  return { calls, fetcher }
}

/** Fills the whole gap window except the given days, as an import would. */
async function fill(except: Partial<Record<MeterDataset, string[]>> = {}, today = '2026-05-10') {
  for (const dataset of ['daily', 'load_curve', 'max_power'] as const) {
    for (let date = addDays(today, -14); date < today; date = addDays(date, 1)) {
      if (except[dataset]?.includes(date)) continue
      const bundle = { [dataset]: measure(dataset, date, addDays(date, 1)) } as Bundle
      await ingest(db, bundleSource('file', bundle), now)
    }
  }
}

const used = () => db.prepare("SELECT used FROM api_budget WHERE service = 'conso'").first('used')
const gaps = async (at = now) =>
  (await syncStatus(env, at)).gaps.days.map(({ dataset, date, state }) => [dataset, date, state])

describe('daily run', () => {
  it('fetches the previous day only, in three calls', async () => {
    const { calls, fetcher } = conso()
    await runDailySync(env, now, fetcher)
    expect(calls).toEqual(
      ['daily', 'load_curve', 'max_power'].map((dataset) => ({
        dataset,
        start: yesterday,
        end: '2026-05-10',
      })),
    )
    expect(await rows('SELECT date, official_wh, curve_wh, coverage FROM day')).toEqual([
      { date: yesterday, official_wh: 6100, curve_wh: 12_000, coverage: 1 },
    ])
    expect(await rows('SELECT date, va FROM max_power')).toEqual([{ date: yesterday, va: 2475 }])
    expect(await used()).toBe(3)
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
  })

  it('is idempotent: a second run the same day makes no call and changes nothing', async () => {
    await runDailySync(env, now, conso().fetcher)
    const dump = () =>
      Promise.all(
        ['day', 'interval', 'max_power', 'sync_job_day'].map((t) => rows(`SELECT * FROM ${t}`)),
      )
    const before = await dump()
    const again = conso()
    await runDailySync(env, now, again.fetcher)
    expect(again.calls).toEqual([])
    expect(await dump()).toEqual(before)
  })

  it('leaves the other datasets alone when one fails', async () => {
    await fill({ daily: [yesterday], load_curve: [yesterday], max_power: [yesterday] })
    const { calls, fetcher } = conso(({ dataset }) =>
      dataset === 'load_curve' ? Response.json({ message: 'Panne' }, { status: 500 }) : undefined,
    )
    await runDailySync(env, now, fetcher)
    expect(calls).toHaveLength(3)
    expect(
      await rows("SELECT dataset, status, last_error FROM sync_job WHERE source = 'conso'"),
    ).toEqual([
      { dataset: 'daily', status: 'ok', last_error: null },
      { dataset: 'load_curve', status: 'error', last_error: 'Panne' },
      { dataset: 'max_power', status: 'ok', last_error: null },
    ])
    expect(await gaps()).toEqual([['load_curve', yesterday, 'error']])
  })

  it('stays within the 50 D1 queries of a free invocation', async () => {
    await db.prepare("INSERT INTO tariff VALUES (1, '2026-01-01', 'tempo', 9, 10)").run()
    let queries = 0
    const counting = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          if (key === 'prepare') queries++
          return value.apply(target, args)
        }
      },
    })
    const { fetcher } = conso()
    const all = vi.fn<typeof fetch>(async (input, init) =>
      String(input).includes('conso.example')
        ? fetcher(input, init)
        : String(input).includes('tempo')
          ? Response.json([{ dateJour: yesterday, codeJour: 1 }])
          : Response.json(openMeteo([yesterday])),
    )
    await runDailySync({ ...env, DB: counting, WEATHER_LAT: '48', WEATHER_LON: '2' }, now, all)
    expect(all).toHaveBeenCalledTimes(5)
    expect(queries).toBeGreaterThan(20)
    expect(queries).toBeLessThanOrEqual(50)
  })

  it.each([
    ['the token', { CONSO_API_TOKEN: '' }, 'CONSO_API_TOKEN'],
    ['a valid meter number', { CONSO_PRM: '123' }, 'CONSO_PRM'],
  ])('makes no call without %s', async (_, change, missing) => {
    const { calls, fetcher } = conso()
    await runDailySync({ ...env, ...change }, now, fetcher)
    expect(calls).toEqual([])
    expect(await syncStatus({ ...env, ...change }, now)).toMatchObject({
      configured: false,
      missingConfig: [missing],
    })
  })

  it('refuses to mix another meter into the stored data', async () => {
    await runDailySync(env, now, conso().fetcher)
    const other = conso()
    await runDailySync({ ...env, CONSO_PRM: '11111111111111' }, later(1), other.fetcher)
    expect(other.calls).toEqual([])
    expect((await syncStatus(env, later(1))).datasets[0]).toMatchObject({
      status: 'error',
      lastError: expect.stringContaining('autre compteur'),
    })
  })

  it('runs from the cron trigger of the deployed Worker', async () => {
    const other = await startWorker({
      bindings: { CONSO_API_TOKEN: 'fake-token', CONSO_PRM: PRM },
      outboundHandler: empty,
    })
    try {
      await migrate(other.db)
      const target = await other.mf.getWorker()
      await target.scheduled({ cron: '5 8 * * *', scheduledTime: new Date() })
      expect(other.outbound).toHaveLength(3)
      expect(other.outbound.every((url) => url.startsWith('https://conso.boris.sh/api/'))).toBe(true)
    } finally {
      await other.stop()
    }
  })
})

describe('call budget', () => {
  it('lets only three of many concurrent calls through', async () => {
    const taken = await Promise.all(Array.from({ length: 12 }, () => reserveCall(db, 'conso', 3, now)))
    expect(taken.filter(Boolean)).toHaveLength(3)
    expect(await used()).toBe(3)
  })

  it('never goes above three, whatever limit is asked for or stored', async () => {
    for (let i = 0; i < 3; i++) expect(await reserveCall(db, 'conso', 100, now)).toBe(true)
    expect(await reserveCall(db, 'conso', 100, now)).toBe(false)
    await expect(db.prepare('UPDATE api_budget SET used = 4').run()).rejects.toThrow(/constraint/i)
    await db.prepare("INSERT INTO settings VALUES ('sync_conso_daily_budget', '50')").run()
    expect((await loadSyncSettings(db)).consoDailyBudget).toBe(3)
  })

  it('counts a call before making it, even one that fails', async () => {
    let seen: unknown
    const request = {
      base: 'https://conso.example',
      token: 'fake-token',
      prm: PRM,
      dataset: 'daily',
      start: yesterday,
      end: '2026-05-10',
    } as const
    const fetcher = vi.fn<typeof fetch>(async () => {
      seen = await used()
      throw new TypeError('network down')
    })
    expect(await callConso(db, request, { limit: 1, now, fetcher })).toMatchObject({ outcome: 'failed' })
    expect(seen).toBe(1)
    expect(await callConso(db, request, { limit: 1, now, fetcher })).toEqual({ outcome: 'refused' })
    expect(fetcher).toHaveBeenCalledOnce()
    // A malformed request costs nothing.
    await expect(
      callConso(db, { ...request, prm: '1' }, { limit: 3, now: later(1), fetcher }),
    ).rejects.toThrow()
    expect(await rows('SELECT count(*) AS n FROM api_budget')).toEqual([{ n: 1 }])
  })

  it('follows a lower budget, in the order of the chosen datasets', async () => {
    await saveSyncSettings(db, { consoDailyBudget: 1, datasets: ['max_power', 'daily'] })
    const { calls, fetcher } = conso()
    await runDailySync(env, now, fetcher)
    expect(calls.map((call) => call.dataset)).toEqual(['max_power'])

    await saveSyncSettings(db, { consoDailyBudget: 0 })
    await runDailySync(env, later(1), fetcher)
    expect(calls).toHaveLength(1)
  })

  it('starts again the next day', async () => {
    const { calls, fetcher } = conso()
    await runDailySync(env, now, fetcher)
    await runDailySync(env, later(1), fetcher)
    expect(calls).toHaveLength(6)
    expect(calls[3]).toEqual({ dataset: 'daily', start: '2026-05-10', end: '2026-05-11' })
  })
})

describe('ban back-off', () => {
  const page = '<html>Sorry, you have been blocked</html>'
  it.each([
    ['a 403', () => new Response(page, { status: 403 })],
    ['a JSON 403', () => Response.json({ message: 'Interdit' }, { status: 403 })],
    ['a 429', () => Response.json({ message: 'Trop de requêtes' }, { status: 429 })],
    ['a page in place of JSON', () => new Response('<html>Just a moment...</html>')],
    ['a redirect', () => new Response(null, { status: 302, headers: { Location: '/challenge' } })],
    ['a block page served as an error', () => new Response(page, { status: 503 })],
  ])('stops at once after %s, and for days', async (_, answer) => {
    const { calls, fetcher } = conso(answer)
    await runDailySync(env, now, fetcher)
    expect(calls).toHaveLength(1)

    const { ban, budget } = await syncStatus(env, now)
    expect(ban).toEqual({
      active: true,
      until: later(BACK_OFF_DAYS[0]).toISOString(),
      reason: expect.stringMatching(/^HTTP \d{3} : /),
      count: 1,
    })
    expect(budget.used).toBe(1)
    expect(await rows('SELECT dataset FROM sync_job WHERE blocked_reason IS NOT NULL')).toHaveLength(3)

    for (let day = 1; day < BACK_OFF_DAYS[0]; day++) await runDailySync(env, later(day), fetcher)
    // Settings are the only thing a user can change, and they do not lift a ban.
    await saveSyncSettings(db, { consoDailyBudget: 3 })
    await runDailySync(env, later(BACK_OFF_DAYS[0] - 0.01), fetcher)
    expect(calls).toHaveLength(1)
  })

  it('makes a single try after the wait, then waits twice as long', async () => {
    const { calls, fetcher } = conso(() => new Response(page, { status: 403 }))
    let at = 0
    for (const [index, days] of [...BACK_OFF_DAYS, BACK_OFF_DAYS[2]].entries()) {
      await runDailySync(env, later(at), fetcher)
      expect(calls).toHaveLength(index + 1)
      at += days
      const { ban } = await syncStatus(env, later(at - 1))
      expect(ban).toMatchObject({ active: true, until: later(at).toISOString(), count: index + 1 })
    }
  })

  it('forgets the ban once a call succeeds', async () => {
    await runDailySync(env, now, conso(() => new Response(page, { status: 403 })).fetcher)
    const { calls, fetcher } = conso()
    await runDailySync(env, later(7), fetcher)
    expect(calls).toHaveLength(3)
    expect((await syncStatus(env, later(7))).ban).toEqual({
      active: false,
      until: null,
      reason: null,
      count: 0,
    })
  })

  it('does not take an outage or a refused token for a ban', async () => {
    const down = conso(() => new Response('<html>Bad gateway</html>', { status: 502 }))
    await runDailySync(env, now, down.fetcher)
    expect(down.calls).toHaveLength(3)
    const denied = conso(() => Response.json({ message: `PRM ${PRM} refusé` }, { status: 401 }))
    await runDailySync(env, later(1), denied.fetcher)
    // The same token would fail for the other datasets too.
    expect(denied.calls).toHaveLength(1)
    const status = await syncStatus(env, later(1))
    expect(status.ban.active).toBe(false)
    expect(JSON.stringify(status)).not.toContain(PRM)
    expect(JSON.stringify(status)).not.toContain('fake-token')
  })
})

describe('gaps', () => {
  it('lists the days that Enedis has not published, and keeps them out of the budget', async () => {
    await fill({ daily: [yesterday], load_curve: [yesterday], max_power: [yesterday] })
    await runDailySync(env, now, conso(empty).fetcher)
    expect(await gaps()).toEqual([
      ['daily', yesterday, 'missing'],
      ['load_curve', yesterday, 'missing'],
      ['max_power', yesterday, 'missing'],
    ])
    // The next day needs its own three calls, so nothing is left for the gaps.
    const next = conso()
    await runDailySync(env, later(1), next.fetcher)
    expect(next.calls.map((call) => call.start)).toEqual(['2026-05-10', '2026-05-10', '2026-05-10'])
    expect(await gaps(later(1))).toHaveLength(3)
  })

  it('spends what is left on the oldest missing days, several per call', async () => {
    await fill({
      daily: ['2026-05-02', '2026-05-05', yesterday],
      load_curve: ['2026-05-03', '2026-05-04', '2026-05-07'],
    })
    const { calls, fetcher } = conso()
    await runDailySync(env, now, fetcher)
    expect(calls).toEqual([
      { dataset: 'daily', start: yesterday, end: '2026-05-10' },
      { dataset: 'daily', start: '2026-05-02', end: '2026-05-06' },
      { dataset: 'load_curve', start: '2026-05-03', end: '2026-05-05' },
    ])
    expect(await gaps()).toEqual([['load_curve', '2026-05-07', 'pending']])
    expect(await used()).toBe(3)
  })

  it('looks back a bounded number of days', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    const { calls, fetcher } = conso()
    await runDailySync(env, now, fetcher)
    expect(calls).toEqual([
      { dataset: 'daily', start: yesterday, end: '2026-05-10' },
      { dataset: 'daily', start: '2026-04-26', end: yesterday },
    ])
  })

  it('asks for a day once a day, and gives up after a few attempts', async () => {
    await saveSyncSettings(db, { datasets: ['max_power'] })
    await fill({ max_power: ['2026-05-08'] })
    const { calls, fetcher } = conso(({ start }) => (start === '2026-05-08' ? empty() : undefined))
    for (let day = 0; day < MAX_DAY_ATTEMPTS + 2; day++) {
      await runDailySync(env, later(day), fetcher)
      await runDailySync(env, later(day), fetcher)
    }
    expect(calls.filter((call) => call.start === '2026-05-08')).toHaveLength(MAX_DAY_ATTEMPTS)
    const { gaps: left } = await syncStatus(env, later(MAX_DAY_ATTEMPTS + 1))
    expect(left.days).toEqual([
      expect.objectContaining({ date: '2026-05-08', state: 'missing', abandoned: true }),
    ])
  })

  it('counts a half-published load curve as a gap', async () => {
    await fill({ load_curve: ['2026-05-08'] })
    const half = measure('load_curve', '2026-05-08', yesterday) as { grandeur: { points: object[] }[] }
    half.grandeur[0].points.splice(20)
    await ingest(db, bundleSource('file', { load_curve: half } as Bundle), now)
    expect(await gaps()).toEqual([['load_curve', '2026-05-08', 'partial']])
    await runDailySync(env, now, conso().fetcher)
    expect(await gaps()).toEqual([])
  })
})

describe('settings', () => {
  it('keeps what a partial update leaves out (v1 bug C5)', async () => {
    await db.prepare("INSERT INTO settings VALUES ('conso_token', 'v1-secret')").run()
    await saveSyncSettings(db, { consoDailyBudget: 2, datasets: ['daily'] })
    await saveSyncSettings(db, { consoDailyBudget: 1 })
    expect(await loadSyncSettings(db)).toEqual({ consoDailyBudget: 1, datasets: ['daily'] })
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    expect(await loadSyncSettings(db)).toEqual({ consoDailyBudget: 1, datasets: ['load_curve'] })
    expect(await rows("SELECT value FROM settings WHERE key = 'conso_token'")).toEqual([
      { value: 'v1-secret' },
    ])
  })
})

function openMeteo(dates: string[]) {
  return {
    daily: {
      time: dates,
      temperature_2m_mean: dates.map(() => 9.5),
      temperature_2m_min: dates.map(() => 5),
      temperature_2m_max: dates.map(() => 13),
    },
  }
}

describe('enrichments', () => {
  const located = () => ({ ...env, CONSO_API_TOKEN: '', WEATHER_LAT: '48.123456', WEATHER_LON: '2.5' })
  const job = async (dataset: string) =>
    (await rows(`SELECT status, last_error FROM sync_job WHERE dataset = '${dataset}'`))[0]

  it('stores daily temperatures, with a rounded location and its own budget', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(openMeteo([yesterday])))
    await runDailySync(located(), now, fetcher)
    const url = new URL(String(fetcher.mock.calls[0][0]))
    expect(url.origin).toBe('https://api.open-meteo.com')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      latitude: '48.12',
      longitude: '2.50',
      start_date: '2026-04-26',
      end_date: yesterday,
    })
    expect(await rows('SELECT * FROM weather')).toEqual([
      { date: yesterday, tmean: 9.5, tmin: 5, tmax: 13 },
    ])
    expect(await job('weather')).toEqual({ status: 'ok', last_error: null })

    for (let i = 0; i < 3; i++) await runDailySync(located(), now, fetcher)
    expect(await rows('SELECT service, used FROM api_budget')).toEqual([
      { service: 'open_meteo', used: 2 },
    ])
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['an error', async () => new Response('down', { status: 500 })],
    ['an unknown format', async () => Response.json({ error: true })],
    [
      'a network failure',
      async () => {
        throw new TypeError('network down')
      },
    ],
  ])('survives %s of Open-Meteo without touching meter data', async (_, answer) => {
    const { calls, fetcher } = conso()
    const mixed = vi.fn<typeof fetch>(async (input, init) =>
      String(input).includes('open-meteo') ? answer() : fetcher(input, init),
    )
    await runDailySync({ ...located(), CONSO_API_TOKEN: 'fake-token' }, now, mixed)
    expect(calls).toHaveLength(3)
    expect(await used()).toBe(3)
    expect(await job('daily')).toEqual({ status: 'ok', last_error: null })
    expect(await job('weather')).toEqual({ status: 'error', last_error: expect.any(String) })
    expect(await rows('SELECT * FROM weather')).toEqual([])
  })

  it('prefers the coordinates saved on the settings page to the secrets', async () => {
    await db.prepare("INSERT INTO settings VALUES ('latitude','45.764'), ('longitude','4.8357')").run()
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(openMeteo([yesterday])))
    await runDailySync(located(), now, fetcher)
    const url = new URL(String(fetcher.mock.calls[0][0]))
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ latitude: '45.76', longitude: '4.84' })
  })

  it('makes no weather call without a valid location', async () => {
    const fetcher = vi.fn<typeof fetch>()
    for (const WEATHER_LAT of ['', 'Paris', '91']) {
      await runDailySync({ ...located(), WEATHER_LAT }, now, fetcher)
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('computes heating degree days from the extremes', () => {
    expect(heatingDegreeDays({ tmin: 5, tmax: 13 })).toBe(9)
    expect(heatingDegreeDays({ tmin: 18, tmax: 30 })).toBe(0)
    expect(heatingDegreeDays({ tmin: null, tmax: 13 })).toBeNull()
  })

  it('fetches Tempo colours for a Tempo tariff only, up to tomorrow', async () => {
    const quiet = { ...env, CONSO_API_TOKEN: '' }
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json([
        { dateJour: '2026-05-09', codeJour: 3 },
        { dateJour: '2026-05-10', codeJour: 1 },
        { dateJour: '2026-05-11', codeJour: 0 },
      ]),
    )
    await runDailySync(quiet, now, fetcher)
    expect(fetcher).not.toHaveBeenCalled()

    await db.prepare("INSERT INTO tariff VALUES (1, '2026-01-01', 'tempo', 9, 10)").run()
    await db
      .prepare("INSERT INTO day (date, official_wh, expected_minutes) VALUES ('2026-05-10', 1, 1440)")
      .run()
    await runDailySync(quiet, now, fetcher)
    const asked = new URL(String(fetcher.mock.calls[0][0])).searchParams.getAll('dateJour[]')
    expect(asked).toEqual(['2026-05-11', '2026-05-10', '2026-05-09'])
    // The unknown colour of tomorrow is not stored, so it is asked for again.
    expect(await rows('SELECT * FROM tempo ORDER BY date')).toEqual([
      { date: '2026-05-09', color: 'red' },
      { date: '2026-05-10', color: 'blue' },
    ])
  })

  it('survives a Tempo failure', async () => {
    await db.prepare("INSERT INTO tariff VALUES (1, '2026-01-01', 'tempo', 9, 10)").run()
    await runDailySync(
      { ...env, CONSO_API_TOKEN: '' },
      now,
      async () => new Response('', { status: 503 }),
    )
    expect(await job('tempo')).toMatchObject({ status: 'error' })
  })
})
