import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  csvToMeasure,
  fetchHistory,
  planRanges,
  pushBundle,
  readHistoryFile,
  type FetchOptions,
} from '../scripts/history'
import { meterFingerprint, METER_HEADER } from '../src/domain/meter'
import { decode } from '../src/domain/readings'
import { MAX_BUNDLE_POINTS, type Bundle } from '../src/worker/ingest/source'

// Invented meter numbers and readings.
const PRM = '00000000000000'
const csv = (...rows: string[]) => `\uFEFFdebut;fin;kW\r\n${rows.join('\r\n')}\r\n`
const intervals = (text: string) => decode('load_curve', csvToMeasure(text)).load_curve!
const at = (iso: string) => Date.parse(iso) / 1000

describe('reading an export', () => {
  it('reads a Conso Downloader CSV', () => {
    const text = csv(
      '2026-05-01T00:00;2026-05-01T00:30;"1,25"',
      '2026-05-01T00:30;2026-05-01T01:00;"null"',
    )
    expect(intervals(text)).toEqual([{ startUtc: at('2026-04-30T22:00Z'), minutes: 30, wh: 625 }])
  })

  it.each([
    ['without offsets', ['', '', '', '']],
    ['with offsets', ['+02:00', '+02:00', '+01:00', '+01:00']],
  ])('keeps both halves of the repeated autumn hour, %s', (_, zones) => {
    const [a, b, c, d] = zones
    const text = csv(
      `2026-10-25T01:30${a};2026-10-25T02:00${a};1`,
      `2026-10-25T02:00${a};2026-10-25T02:30${a};2`,
      `2026-10-25T02:30${b};2026-10-25T02:00${c};3`,
      `2026-10-25T02:00${c};2026-10-25T02:30${c};4`,
      `2026-10-25T02:30${d};2026-10-25T03:00${d};5`,
    )
    expect(intervals(text)).toEqual(
      [500, 1000, 1500, 2000, 2500].map((wh, i) => ({
        startUtc: at('2026-10-24T23:30Z') + i * 1800,
        minutes: 30,
        wh,
      })),
    )
  })

  // The repeated autumn hour: 02:00 and 02:30 in summer time, then both in winter time.
  const autumn = ['01:30', '02:00', '02:30', '02:00', '02:30', '03:00']
  it.each([
    ['02:00 summer time', 1],
    ['02:30 summer time', 2],
    ['02:00 winter time', 3],
    ['02:30 winter time', 4],
  ])('keeps the other instants when %s is missing', (_, missing) => {
    const kept = autumn
      .map((time, i) => ({ start: autumn[i - 1] ?? '01:00', time, i }))
      .filter(({ i }) => i !== missing)
    const text = csv(
      ...kept.map(({ start, time, i }) => `2026-10-25T${start};2026-10-25T${time};${i + 1}`),
    )
    expect(intervals(text)).toEqual(
      kept.map(({ i }) => ({
        startUtc: at('2026-10-24T23:00Z') + i * 1800,
        minutes: 30,
        wh: (i + 1) * 500,
      })),
    )
  })

  it.each([
    ['without offsets', ''],
    ['with offsets', '+02:00'],
  ])('puts days in order, %s', (_, zone) => {
    const text = csv(
      `2026-05-02T10:00${zone};2026-05-02T10:30${zone};2`,
      `2026-05-01T10:00${zone};2026-05-01T10:30${zone};1`,
    )
    expect(csvToMeasure(text).grandeur[0].points.map((point) => point.d)).toEqual([
      '2026-05-01 10:30:00',
      '2026-05-02 10:30:00',
    ])
  })

  it('keeps the usual step across the spring change', () => {
    const text = csv(
      '2026-03-29T01:00;2026-03-29T01:30;1',
      '2026-03-29T01:30;2026-03-29T03:00;1',
      '2026-03-29T03:00;2026-03-29T03:30;1',
    )
    expect(intervals(text)).toEqual(
      [0, 1, 2].map((i) => ({ startUtc: at('2026-03-29T00:00Z') + i * 1800, minutes: 30, wh: 500 })),
    )
  })

  it.each([
    ['other columns', 'date;kwh\n2026-05-01;1'],
    ['no reading', 'debut;fin;kW\n'],
    ['an unreadable value', csv('2026-05-01T00:00;2026-05-01T00:30;abc')],
    ['an unreadable date', csv('01/05/2026;02/05/2026;1')],
    ['a date that does not exist', csv('2026-02-31T00:00+01:00;2026-02-31T00:30+01:00;1')],
    ['an hour that does not exist', csv('2026-05-01T25:00+02:00;2026-05-01T25:30+02:00;1')],
    ['an infinite value', csv('2026-05-01T00:00;2026-05-01T00:30;Infinity')],
    ['a missing cell', csv('2026-05-01T00:00;2026-05-01T00:30')],
  ])('refuses a CSV with %s', (_, text) => {
    expect(() => csvToMeasure(text)).toThrow()
  })

  const response = { idPrm: PRM, grandeur: [{ grandeurPhysique: 'PMA', unite: 'VA', points: [] }] }
  it('recognises a bare Conso API response and a bundle', () => {
    expect(readHistoryFile('a.json', JSON.stringify(response), PRM)).toEqual({ max_power: response })
    const bundle = { max_power: response }
    expect(readHistoryFile('b.json', JSON.stringify(bundle), PRM)).toEqual(bundle)
  })

  it.each(['null', '12', '"texte"'])('refuses a JSON file that only holds %s', (text) => {
    expect(() => readHistoryFile('a.json', text, PRM)).toThrow(/a\.json/)
  })

  it('refuses another meter, and a production file', () => {
    const text = csv('2026-05-01T00:00;2026-05-01T00:30;1')
    const other = '11111111111111'
    expect(() => readHistoryFile('a.json', JSON.stringify(response), other)).toThrow(/autre compteur/)
    expect(() => readHistoryFile(`historique_conso_${PRM}_x.csv`, text, other)).toThrow(/autre compteur/)
    expect(() => readHistoryFile(`historique_prod_${PRM}_x.csv`, text, PRM)).toThrow(/production/)
  })
})

describe('pushing', () => {
  const target = { url: 'https://linkwatt.example', token: 'lw_fake', prm: PRM }
  const bundle: Bundle = {
    daily: {
      grandeur: [
        {
          grandeurPhysique: 'EA',
          unite: 'Wh',
          points: Array.from({ length: 400 }, (_, i) => ({
            v: 5000,
            d: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
          })),
        },
      ],
    },
  }
  const io = { sleep: vi.fn(async () => {}), log: () => {} }
  beforeEach(() => io.sleep.mockClear())

  it('sends chunks that the Worker accepts, with the token and the meter', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({}))
    expect(await pushBundle(bundle, target, { ...io, fetcher })).toBe(3)
    expect(fetcher).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).toBe('https://linkwatt.example/api/ingest/push')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBe('Bearer lw_fake')
      expect(headers.get(METER_HEADER)).toBe(await meterFingerprint(PRM))
      const body = JSON.parse(String(init?.body)) as Bundle
      expect(body.daily!.grandeur[0].points.length).toBeLessThanOrEqual(MAX_BUNDLE_POINTS)
    }
  })

  it('retries an outage a few times, but not a refusal', async () => {
    const flaky = vi
      .fn<typeof fetch>(async () => Response.json({}))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(new TypeError('network down'))
    await pushBundle(bundle, target, { ...io, fetcher: flaky })
    expect(flaky).toHaveBeenCalledTimes(5)

    const down = vi.fn<typeof fetch>(async () => new Response('', { status: 500 }))
    await expect(pushBundle(bundle, target, { ...io, fetcher: down })).rejects.toThrow('HTTP 500')
    expect(down).toHaveBeenCalledTimes(4)

    const refusing = vi.fn<typeof fetch>(async () => Response.json({ error: 'Non' }, { status: 409 }))
    await expect(pushBundle(bundle, target, { ...io, fetcher: refusing })).rejects.toThrow('Non')
    expect(refusing).toHaveBeenCalledOnce()
  })

  it('explains an Access login page, and never sends a token in clear', async () => {
    const login = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }))
    await expect(pushBundle(bundle, target, { ...io, fetcher: login })).rejects.toThrow(/Access/)
    const clear = { ...target, url: 'http://linkwatt.example' }
    await expect(pushBundle(bundle, clear, { ...io, fetcher: login })).rejects.toThrow(/https/)
    expect(login).toHaveBeenCalledOnce()
  })
})

describe('downloading from Conso API', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'linkwatt-history-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const options = (change: Partial<FetchOptions> = {}): FetchOptions => ({
    dir,
    start: '2025-01-01',
    end: '2026-01-01',
    datasets: ['daily', 'max_power'],
    maxCalls: 3,
    base: 'https://conso.example',
    token: 'fake-token',
    prm: PRM,
    ...change,
  })
  const run = (
    fetcher: typeof fetch,
    day: number,
    change: Partial<FetchOptions> = {},
    sleep = vi.fn(async () => {}),
  ) =>
    fetchHistory(options(change), {
      fetcher,
      sleep,
      log: () => {},
      now: () => new Date(Date.UTC(2026, 4, day, 10)),
    })
  const ok = () => vi.fn<typeof fetch>(async () => Response.json({ idPrm: PRM, grandeur: [] }))

  it('makes three calls a day, a minute apart, and resumes until the end', async () => {
    const fetcher = ok()
    const sleep = vi.fn(async () => {})
    expect(await run(fetcher, 1, {}, sleep)).toMatchObject({ files: { length: 3 }, left: 3 })
    expect(sleep.mock.calls).toEqual([[60_000], [60_000]])
    // Run again the same day: nothing is left, whatever limit is asked for.
    await run(fetcher, 1, { maxCalls: 50 })
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(await run(fetcher, 2)).toMatchObject({ files: { length: 3 }, left: 0 })
    await run(fetcher, 3)
    expect(fetcher).toHaveBeenCalledTimes(6)
    const files = readdirSync(dir).filter((file) => file !== 'state.json')
    expect(files).toContain('daily_2025-01-01_2025-06-29.json')
    const saved = readFileSync(join(dir, files[0]), 'utf8')
    expect(readHistoryFile(files[0], saved, PRM)).toHaveProperty('daily')
  })

  it('counts a call before making it, and stops for the day after an outage', async () => {
    let counted: unknown
    const fetcher = vi.fn<typeof fetch>(async () => {
      counted = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).calls
      throw new TypeError('network down')
    })
    expect(await run(fetcher, 1)).toMatchObject({ files: [], left: 6 })
    expect(counted).toEqual({ '2026-05-01': 1 })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('stops for a week after a ban', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('<html></html>', { status: 403 }))
    for (let day = 1; day <= 7; day++) await run(fetcher, day)
    expect(fetcher).toHaveBeenCalledOnce()
    await run(fetcher, 9)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not ask twice for a range that Enedis refuses', async () => {
    const fetcher = vi
      .fn<typeof fetch>(async () => Response.json({ grandeur: [] }))
      .mockResolvedValueOnce(Response.json({ message: 'Trop ancien' }, { status: 400 }))
    expect(await run(fetcher, 1)).toMatchObject({ files: { length: 2 }, left: 3 })
    expect(await run(fetcher, 2)).toMatchObject({ files: { length: 3 }, left: 0 })
    expect(fetcher).toHaveBeenCalledTimes(6)
  })

  it('asks once for a dataset that is named twice', async () => {
    const fetcher = ok()
    const result = await run(fetcher, 1, { datasets: ['daily', 'daily'] })
    expect(result).toMatchObject({ files: { length: 3 }, left: 0 })
    expect(new Set(fetcher.mock.calls.map(([url]) => String(url))).size).toBe(3)
  })

  it.each(['2026-01-01', '2025-12-31'])('refuses an end of %s for a later start', async (end) => {
    const fetcher = ok()
    await expect(run(fetcher, 1, { start: '2026-01-01', end })).rejects.toThrow(/précéder/)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('splits the load curve by week', () => {
    expect(planRanges('load_curve', '2026-01-01', '2026-01-10')).toEqual([
      { dataset: 'load_curve', start: '2026-01-01', end: '2026-01-08' },
      { dataset: 'load_curve', start: '2026-01-08', end: '2026-01-10' },
    ])
  })
})
