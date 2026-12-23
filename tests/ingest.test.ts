import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ingest } from '../src/worker/ingest'
import type { ConsoRequest } from '../src/worker/ingest/conso'
import { bundleSource, consoSource } from '../src/worker/ingest/source'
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
const measure = (points: object[], unite = 'W') => ({
  grandeur: [{ grandeurPhysique: 'PA', unite, points }],
})
const now = new Date('2026-05-02T08:00:00Z')

const curve = measure([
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
      daily: measure([{ v: '6.1', d: '2026-05-01' }], 'kWh'),
      max_power: measure([{ v: '2475', d: '2026-05-01 04:40:46' }], 'VA'),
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
    ['an impossible date', { daily: measure([{ v: '1', d: '2026-02-31' }]) }],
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
    await ingest(db, bundleSource('file', { daily: measure([{ v: '1', d: '2026-05-01' }], 'Wh') }), now)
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
})

describe('storage', () => {
  const point = (time: string, v: number, p: string) => ({ v, d: '2026-05-01 ' + time, p })
  const store = (...points: object[]) =>
    ingest(db, bundleSource('file', { load_curve: measure(points) }), now)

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
      daily: measure([{ v: '5000', d: '2026-05-01' }], 'Wh'),
      load_curve: measure([point('10:00', -5, 'PT60M')]),
    })
    await expect(ingest(db, source, now)).rejects.toThrow()
    expect(await rows('SELECT * FROM day')).toEqual([])
    expect(await rows("SELECT dataset FROM sync_job WHERE status = 'error'")).toHaveLength(2)
  })

  it('imports two years of half-hourly points', async () => {
    const start = Date.UTC(2024, 0, 1)
    const points = Array.from({ length: 2 * 365 * 48 }, (_, i) => ({
      v: 500,
      d: new Date(start + (i + 1) * 1_800_000).toISOString().slice(0, 19),
      p: 'PT30M',
    }))
    await store(...points)
    // Each spring, the UTC-shaped sample above holds two stamps that Paris time skips.
    expect(await db.prepare('SELECT count(*) AS n FROM interval').first('n')).toBeGreaterThan(35_000)
  })
})
