import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { addDays, parisToUtc } from '../src/domain/dates'
import { ingest, MAX_ROWS_PER_INGEST } from '../src/worker/ingest'
import type { ConsoRequest } from '../src/worker/ingest/conso'
import {
  bundleSource,
  chunkBundle,
  consoSource,
  MAX_BUNDLE_POINTS,
  type IngestSource,
} from '../src/worker/ingest/source'
import { migrate, startWorker } from './worker-env'

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
beforeAll(async () => {
  worker = await startWorker()
  db = worker.db
  await migrate(db)
}, 60_000)
afterAll(() => worker?.stop())
beforeEach(() =>
  db.batch(
    [
      'DELETE FROM interval',
      'DELETE FROM day',
      'DELETE FROM max_power',
      "UPDATE sync_job SET status = 'idle', source = NULL, last_attempt_at = NULL, last_success_at = NULL, last_error = NULL",
    ].map((sql) => db.prepare(sql)),
  ),
)

const rows = async (sql: string) => (await db.prepare(sql).all()).results
const dailyMeasure = (points: object[], unite = 'Wh') => ({
  grandeur: [{ grandeurPhysique: 'EA', unite, points }],
})
const curveMeasure = (points: object[], unite = 'W') => ({
  grandeur: [{ grandeurPhysique: 'PA', unite, points }],
})
const maxPowerMeasure = (points: object[], unite = 'VA') => ({
  grandeur: [{ grandeurPhysique: 'PMA', unite, points }],
})
const now = new Date('2026-05-02T08:00:00Z')

const curve = curveMeasure([
  { v: '100', d: '2026-05-01 00:30:00', p: 'PT30M' },
  { v: '301', d: '2026-05-01 01:00:00', p: 'PT30M' },
])
const storedCurve = [
  { start_utc: Date.UTC(2026, 3, 30, 22) / 1000, minutes: 30, wh: 50 },
  { start_utc: Date.UTC(2026, 3, 30, 22, 30) / 1000, minutes: 30, wh: 150.5 },
]

const request: ConsoRequest = {
  base: 'https://conso.example',
  token: 'fake-token',
  prm: '00000000000000',
  dataset: 'load_curve',
  start: '2026-05-01',
  end: '2026-05-02',
}
const reply = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () =>
    typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }),
  )

describe('interchangeable sources', () => {
  it.each([
    ['conso', () => consoSource(request, reply(curve))],
    ['file', () => bundleSource('file', { load_curve: curve })],
    ['push', () => bundleSource('push', { load_curve: curve })],
  ] as const)('%s stores the same rows, and storing them twice changes nothing', async (id, source) => {
    for (let i = 0; i < 2; i++) {
      expect(await ingest(db, source(), now)).toEqual({ load_curve: 2 })
      expect(await rows('SELECT * FROM interval')).toEqual(storedCurve)
    }
    expect(await rows("SELECT * FROM sync_job WHERE status <> 'idle'")).toEqual([
      expect.objectContaining({
        dataset: 'load_curve',
        status: 'ok',
        source: id,
        last_attempt_at: now.toISOString(),
        last_success_at: now.toISOString(),
        last_error: null,
      }),
    ])
  })

  it('takes several datasets in one bundle', async () => {
    const source = bundleSource('push', {
      daily: dailyMeasure([{ v: '6.1', d: '2026-05-01' }], 'kWh'),
      max_power: maxPowerMeasure([{ v: '2475', d: '2026-05-01 04:40:46' }], 'VA'),
    })
    expect(await ingest(db, source, now)).toEqual({ daily: 1, max_power: 1 })
    expect(await rows('SELECT date, total_wh, expected_minutes FROM day')).toEqual([
      { date: '2026-05-01', total_wh: 6100, expected_minutes: 1440 },
    ])
    expect(await rows('SELECT date, va, measured_at FROM max_power')).toEqual([
      { date: '2026-05-01', va: 2475, measured_at: '2026-05-01 04:40:46' },
    ])
  })

  it.each([
    ['an empty bundle', {}],
    ['an unknown dataset', { gas: curve }],
    ['something that is not a measure', { daily: { message: 'ok' } }],
    ['an impossible date', { daily: dailyMeasure([{ v: '1', d: '2026-02-31' }]) }],
    ['a load_curve payload under daily', { daily: curve }],
    [
      'a max_power payload under load_curve',
      { load_curve: maxPowerMeasure([{ v: '2400', d: '2026-05-01 04:00:00' }]) },
    ],
    ['a load_curve payload under max_power', { max_power: curve }],
    ['a daily payload under load_curve', { load_curve: dailyMeasure([{ v: '6000', d: '2026-05-01' }]) }],
  ])('refuses %s', (_, body) => {
    expect(() => bundleSource('push', body)).toThrow()
  })
})

describe('Conso API source', () => {
  it('makes one authenticated call with an exclusive end date', async () => {
    const fetcher = reply(curve)
    await consoSource(request, fetcher).read()
    expect(fetcher).toHaveBeenCalledOnce()
    const [url, init] = fetcher.mock.calls[0]
    expect(String(url)).toBe(
      'https://conso.example/api/courbe_de_charge_consommation?pointId=00000000000000&dateDebut=2026-05-01&dateFin=2026-05-02',
    )
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-token')
  })

  it.each([
    ['a short PRM', { prm: '123' }],
    ['an empty range', { end: '2026-05-01' }],
    ['more than 7 days of load curve', { end: '2026-05-09' }],
  ])('refuses %s without spending a call', async (_, change) => {
    const fetcher = reply(curve)
    await expect(consoSource({ ...request, ...change }, fetcher).read()).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    ['a block page', '<html>Blocked</html>', 403, 'Réponse Conso API inattendue (HTTP 403)'],
    ['HTML with a 200', '<html></html>', 200, 'Réponse Conso API inattendue (HTTP 200)'],
    ['an API error', { message: 'PRM 00000000000000 inconnu' }, 400, 'PRM [PRM] inconnu'],
  ])('records %s on its own job only', async (_, body, status, message) => {
    await ingest(
      db,
      bundleSource('file', { daily: dailyMeasure([{ v: '1', d: '2026-05-01' }], 'Wh') }),
      now,
    )
    const fetcher = reply(body, status)
    await expect(ingest(db, consoSource(request, fetcher), now)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(
      await rows("SELECT dataset, status, last_error FROM sync_job WHERE status <> 'idle'"),
    ).toEqual([
      { dataset: 'daily', status: 'ok', last_error: null },
      { dataset: 'load_curve', status: 'error', last_error: message },
    ])
  })

  it('refuses a wrong-dataset upstream response without overwriting stored rows', async () => {
    await ingest(
      db,
      bundleSource('file', { daily: dailyMeasure([{ v: '6200', d: '2026-05-01' }]) }),
      now,
    )
    const wrong = consoSource({ ...request, dataset: 'daily' }, reply(curve))
    await expect(ingest(db, wrong, now)).rejects.toThrow(/incompatible/i)
    expect(await rows('SELECT date, official_wh FROM day')).toEqual([
      { date: '2026-05-01', official_wh: 6200 },
    ])
    expect(await rows("SELECT dataset, status FROM sync_job WHERE dataset = 'daily'")).toEqual([
      { dataset: 'daily', status: 'error' },
    ])
  })
})

describe('dataset isolation and storage', () => {
  const point = (time: string, v: number, p: string) => ({ v, d: '2026-05-01 ' + time, p })
  const store = (...points: object[]) =>
    ingest(db, bundleSource('file', { load_curve: curveMeasure(points) }), now)

  it('preserves unrelated columns on day when updating official_wh', async () => {
    await db
      .prepare(
        `INSERT INTO day (date, official_wh, curve_wh, hp_wh, hc_wh, cost_eur, baseload_w, covered_minutes, expected_minutes)
         VALUES ('2026-05-01', 5000, 4950, 3200, 1750, 1.42, 180, 1440, 1440)`,
      )
      .run()
    await ingest(
      db,
      bundleSource('push', { daily: dailyMeasure([{ v: '6100', d: '2026-05-01' }]) }),
      now,
    )
    expect(await rows("SELECT * FROM day WHERE date = '2026-05-01'")).toEqual([
      {
        date: '2026-05-01',
        official_wh: 6100,
        curve_wh: 4950,
        total_wh: 6100,
        hp_wh: 3200,
        hc_wh: 1750,
        cost_eur: 1.42,
        baseload_w: 180,
        covered_minutes: 1440,
        expected_minutes: 1440,
        coverage: 1,
        early_hc_wh: null,
        off_peak: null,
        curve_rev: 0,
        rollup_rev: 0,
      },
    ])
  })

  it('rejects a source returning an undeclared dataset without overwriting it', async () => {
    await store(point('10:30', 1000, 'PT30M'))
    const leaky: IngestSource = {
      id: 'push',
      datasets: ['daily'],
      read: async () => ({
        daily: [{ date: '2026-05-01', wh: 6000 }],
        load_curve: [{ startUtc: Date.UTC(2026, 4, 1, 8, 0) / 1000, minutes: 30, wh: 999 }],
      }),
    }
    await expect(ingest(db, leaky, now)).rejects.toThrow(/non déclaré/i)
    expect(await rows('SELECT official_wh, curve_wh FROM day')).toEqual([
      { official_wh: null, curve_wh: 500 },
    ])
    expect(await rows('SELECT minutes, wh FROM interval')).toEqual([{ minutes: 30, wh: 500 }])
  })

  it('does not count energy twice when the meter changes step', async () => {
    await store(point('10:30', 1000, 'PT30M'), point('11:00', 1000, 'PT30M'), point('12:00', 1, 'PT60M'))
    await store(point('11:00', 600, 'PT60M'))
    expect(await rows('SELECT minutes, wh FROM interval')).toEqual([
      { minutes: 60, wh: 600 },
      { minutes: 60, wh: 1 },
    ])
    await store(point('10:30', 200, 'PT30M'), point('11:00', 400, 'PT30M'))
    expect(await rows('SELECT minutes, wh FROM interval')).toEqual([
      { minutes: 30, wh: 100 },
      { minutes: 30, wh: 200 },
      { minutes: 60, wh: 1 },
    ])
  })

  it('writes nothing when one row is invalid', async () => {
    const source = bundleSource('push', {
      daily: dailyMeasure([{ v: '5000', d: '2026-05-01' }], 'Wh'),
      load_curve: curveMeasure([point('10:00', -5, 'PT60M')]),
    })
    await expect(ingest(db, source, now)).rejects.toThrow()
    expect(await rows('SELECT * FROM day')).toEqual([])
    expect(await rows("SELECT dataset FROM sync_job WHERE status = 'error'")).toHaveLength(2)
  })

  it('bounds single-call bundle and ingest sizes for Workers Free CPU and D1 budgets', async () => {
    const start = Date.UTC(2024, 0, 1)
    const oversized = Array.from({ length: MAX_BUNDLE_POINTS + 1 }, (_, i) => ({
      v: 500,
      d: new Date(start + (i + 1) * 1_800_000).toISOString().slice(0, 19),
      p: 'PT30M',
    }))
    expect(() => bundleSource('file', { load_curve: curveMeasure(oversized) })).toThrow(/maximum/i)

    const oversizedSource: IngestSource = {
      id: 'file',
      datasets: ['daily'],
      read: async () => ({
        daily: Array.from({ length: MAX_ROWS_PER_INGEST + 1 }, (_, i) => ({
          date: addDays('2020-01-01', i),
          wh: 5000,
        })),
      }),
    }
    await expect(ingest(db, oversizedSource, now)).rejects.toThrow(/maximum/i)
    expect(await rows('SELECT * FROM day')).toEqual([])
  })

  it('takes a full 7-day half-hourly Conso API call, larger than a bundle', async () => {
    const points = Array.from({ length: 7 * 48 }, (_, i) => ({
      v: 500,
      d: new Date(Date.UTC(2026, 4, 1) + (i + 1) * 1_800_000).toISOString().slice(0, 19),
      p: 'PT30M',
    }))
    expect(points.length).toBeGreaterThan(MAX_BUNDLE_POINTS)
    const source = consoSource({ ...request, end: '2026-05-08' }, reply(curveMeasure(points)))
    expect(await ingest(db, source, now)).toEqual({ load_curve: points.length })
  })

  it('reads chunks of a history without steps as it reads the whole', () => {
    const points = Array.from({ length: 48 }, (_, i) => ({
      v: 500,
      d: new Date(Date.UTC(2026, 4, 1) + (i + 1) * 1_800_000).toISOString().slice(0, 19),
    }))
    // The last chunk holds the lone midnight point, which alone would be read as hourly.
    const chunks = chunkBundle({ load_curve: curveMeasure(points) }, 47)
    expect(chunks.map((c) => c.load_curve!.grandeur[0].points.length)).toEqual([47, 1])
    for (const chunk of chunks) {
      expect(chunk.load_curve!.grandeur[0].points.every((p) => p.p === 'PT30M')).toBe(true)
    }
  })

  it('refuses to cut a day in two, which could separate the repeated hour', () => {
    const points = Array.from({ length: 10 }, (_, i) => ({
      v: 500,
      d: new Date(Date.UTC(2026, 4, 1) + (i + 1) * 1_800_000).toISOString().slice(0, 19),
    }))
    expect(() => chunkBundle({ load_curve: curveMeasure(points) }, 5)).toThrow(/dépasse/)
  })

  it('imports two years of half-hourly points in bounded, DST-safe, idempotent chunks', async () => {
    const format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Paris',
      dateStyle: 'short',
      timeStyle: 'medium',
    })
    const [start] = parisToUtc('2024-01-01')
    const [end] = parisToUtc('2026-01-01')
    const points: { v: number; d: string; p: string }[] = []
    for (let at = start + 1_800_000; at <= end; at += 1_800_000) {
      points.push({ v: 500, d: format.format(at), p: 'PT30M' })
    }

    const chunks = chunkBundle({ load_curve: curveMeasure(points) })
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      const count = chunk.load_curve!.grandeur[0].points.length
      expect(count).toBeLessThanOrEqual(MAX_BUNDLE_POINTS)
    }

    let totalIngested = 0
    for (const chunk of chunks) {
      const res = await ingest(db, bundleSource('file', chunk), now)
      totalIngested += res.load_curve ?? 0
    }
    expect(totalIngested).toBe(points.length)
    expect(await db.prepare('SELECT count(*) AS n FROM interval').first('n')).toBe(points.length)

    // Re-importing a chunk spanning an autumn DST transition changes nothing.
    const dstChunk = chunks.find((c) =>
      c.load_curve!.grandeur[0].points.some((p) => p.d?.startsWith('2024-10-27 02:')),
    )!
    expect(dstChunk).toBeDefined()
    await ingest(db, bundleSource('file', dstChunk), now)
    expect(await db.prepare('SELECT count(*) AS n FROM interval').first('n')).toBe(points.length)
  }, 30_000)
})
