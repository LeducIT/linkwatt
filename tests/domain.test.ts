import { describe, expect, it } from 'vitest'
import { addDays, minutesInDay, parisOffsetMinutes, parisToUtc } from '../src/domain/dates'
import { generateDemoSeries } from '../src/domain/demo'
import { toIntervals } from '../src/domain/intervals'
import { energyWh, parseLoadCurve } from '../src/domain/parse'
import { pearson } from '../src/domain/stats'
import { isOffPeakHour, tempoDayDate } from '../src/domain/tariff'

describe('Paris time', () => {
  it('agrees with Intl on every hour of 2024 to 2030', () => {
    const format = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit' })
    for (let at = Date.UTC(2024, 0, 1); at < Date.UTC(2031, 0, 1); at += 3_600_000) {
      const shift = (Number(format.format(at)) - new Date(at).getUTCHours() + 24) % 24
      if (parisOffsetMinutes(at) !== shift * 60) throw new Error(new Date(at).toISOString())
    }
  })

  it('names one instant, two in the repeated hour, none in the skipped one', () => {
    const iso = (stamp: string) => parisToUtc(stamp).map((at) => new Date(at).toISOString().slice(0, 16))
    expect(iso('2026-07-01 12:00:00')).toEqual(['2026-07-01T10:00'])
    expect(iso('2026-01-01')).toEqual(['2025-12-31T23:00'])
    expect(iso('2026-10-25 02:00:00')).toEqual(['2026-10-25T00:00', '2026-10-25T01:00'])
    expect(iso('2026-10-25 02:30:00')).toEqual(['2026-10-25T00:30', '2026-10-25T01:30'])
    expect(iso('2026-10-25 03:00:00')).toEqual(['2026-10-25T02:00'])
    expect(iso('2026-03-29 02:00:00')).toEqual([])
    expect(iso('2026-03-29 02:30:00')).toEqual([])
    expect(iso('2026-03-29 03:00:00')).toEqual(['2026-03-29T01:00'])
  })

  it('knows 23-hour and 25-hour days', () => {
    expect(minutesInDay('2026-03-29')).toBe(1380)
    expect(minutesInDay('2026-10-25')).toBe(1500)
    expect(minutesInDay('2026-10-26')).toBe(1440)
  })
})

describe('load curve to UTC intervals', () => {
  /** Stamps a whole Paris day as Enedis does, with watts equal to the point's rank. */
  function day(date: string, minutes: number) {
    const format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Paris',
      dateStyle: 'short',
      timeStyle: 'medium',
    })
    const [start] = parisToUtc(date)
    const [end] = parisToUtc(addDays(date, 1))
    const points: { v: number; d: string; p: string }[] = []
    for (let at = start + minutes * 60_000; at <= end; at += minutes * 60_000)
      points.push({ v: points.length, d: format.format(at), p: `PT${minutes}M` })
    return { start, points }
  }
  const convert = (points: object[]) =>
    toIntervals(parseLoadCurve({ grandeur: [{ grandeurPhysique: 'PA', unite: 'W', points }] }))

  it.each([
    ['2026-05-01', 60, 24],
    ['2026-05-01', 30, 48],
    ['2026-03-29', 60, 23],
    ['2026-03-29', 30, 46],
    ['2026-10-25', 60, 25],
    ['2026-10-25', 30, 50],
  ])('%s in steps of %i min keeps all %i points in order', (date, minutes, count) => {
    const { start, points } = day(date, minutes)
    expect(points).toHaveLength(count)
    expect(convert(points)).toEqual(
      points.map((point, i) => ({
        startUtc: start / 1000 + i * minutes * 60,
        minutes,
        wh: (point.v * minutes) / 60,
      })),
    )
  })

  it('accepts the clock change stamped 03:00 instead of 02:00', () => {
    for (const [minutes, changeIdx] of [
      [60, 2],
      [30, 5],
    ] as const) {
      const { points } = day('2026-10-25', minutes)
      const repeated = points.map((p, i) => (i === changeIdx ? { ...p, d: '2026-10-25 03:00:00' } : p))
      expect(convert(repeated)).toEqual(convert(points))
    }
  })

  it('leaves a gap without shifting 03:00 UTC when the repeated hour is published once', () => {
    const { start, points } = day('2026-10-25', 60)
    const once = points.filter((_, i) => i !== 2)
    const intervals = convert(once)
    expect(intervals).toHaveLength(24)
    expect(intervals).toEqual(
      points
        .map((point, i) => ({
          startUtc: start / 1000 + i * 3600,
          minutes: 60,
          wh: point.v,
        }))
        .filter((_, i) => i !== 2),
    )
  })

  it('does not shift a standalone 03:00 point on the autumn clock change', () => {
    expect(convert([{ v: 600, d: '2026-10-25 03:00:00', p: 'PT60M' }])).toEqual([
      { startUtc: Date.UTC(2026, 9, 25, 1, 0, 0) / 1000, minutes: 60, wh: 600 },
    ])
    expect(convert([{ v: 600, d: '2026-10-25 03:00:00', p: 'PT30M' }])).toEqual([
      { startUtc: Date.UTC(2026, 9, 25, 1, 30, 0) / 1000, minutes: 30, wh: 300 },
    ])
  })

  it.each([
    // Positions in the day: the first 02:00 to 03:00 hour comes before the second.
    [60, 'first 02:00', [1]],
    [60, 'second 02:00', [2]],
    [30, 'first 02:00', [3]],
    [30, 'first 02:30', [4]],
    [30, 'first 02:00 and 02:30', [3, 4]],
    [30, 'second 02:00', [5]],
    [30, 'second 02:30', [6]],
    [30, 'second 02:00 and 02:30', [5, 6]],
  ])('in steps of %i min, a null %s moves no other reading', (minutes, _, nulls) => {
    const { start, points } = day('2026-10-25', minutes)
    const withNulls = points.map((p, i) => (nulls.includes(i) ? { ...p, v: null } : p))
    expect(convert(withNulls)).toEqual(
      points
        .map((point, i) => ({
          startUtc: start / 1000 + i * minutes * 60,
          minutes,
          wh: (point.v * minutes) / 60,
        }))
        .filter((_, i) => !nulls.includes(i)),
    )
  })

  it('keeps a reading when a null repeats its stamp', () => {
    const d = '2026-05-01 01:00:00'
    expect(
      convert([
        { v: 600, d },
        { v: null, d },
      ]),
    ).toEqual(convert([{ v: 600, d }]))
    expect(
      convert([
        { v: null, d },
        { v: 600, d },
      ]),
    ).toEqual(convert([{ v: 600, d }]))
  })

  it('uses payload order to keep the second 02:00 at 01:00Z when the first 02:00 is missing', () => {
    const { start, points } = day('2026-10-25', 30)
    const missingFirst0200 = points.filter((_, i) => i !== 3)
    expect(convert(missingFirst0200)).toEqual(
      points
        .map((point, i) => ({
          startUtc: start / 1000 + i * 1800,
          minutes: 30,
          wh: point.v / 2,
        }))
        .filter((_, i) => i !== 3),
    )
  })

  it('infers hourly step when omitted around the repeated autumn hour', () => {
    const intervals = convert([
      { v: 100, d: '2026-10-25 02:00:00' },
      { v: 200, d: '2026-10-25 02:00:00' },
      { v: 300, d: '2026-10-25 03:00:00' },
    ])
    expect(intervals).toEqual([
      { startUtc: Date.UTC(2026, 9, 24, 23, 0, 0) / 1000, minutes: 60, wh: 100 },
      { startUtc: Date.UTC(2026, 9, 25, 0, 0, 0) / 1000, minutes: 60, wh: 200 },
      { startUtc: Date.UTC(2026, 9, 25, 1, 0, 0) / 1000, minutes: 60, wh: 300 },
    ])
  })
})

describe('salvaged helpers', () => {
  it('treats the off-peak window as half-open, across midnight too', () => {
    expect([0, 7, 8].map((hour) => isOffPeakHour(hour, { startHour: 0, endHour: 8 }))).toEqual([
      true,
      true,
      false,
    ])
    expect([23, 5, 6].map((hour) => isOffPeakHour(hour, { startHour: 22, endHour: 6 }))).toEqual([
      true,
      true,
      false,
    ])
  })

  it('assigns Tempo colours to the 06:00 day', () => {
    expect(tempoDayDate('2026-05-01 05:59:00')).toBe('2026-04-30')
    expect(tempoDayDate('2026-05-01 06:00:00')).toBe('2026-05-01')
  })

  it('correlates series, and refuses flat or short ones', () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1)
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1)
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull()
    expect(pearson([1, 2], [1, 2])).toBeNull()
  })

  it('generates a reproducible demo whose curve adds up to its daily totals', () => {
    const demo = generateDemoSeries('2026-05-01', '2026-05-04')
    expect(demo).toEqual(generateDemoSeries('2026-05-01', '2026-05-04'))
    expect(demo.daily).toHaveLength(3)
    const curve = demo.curve.reduce((sum, point) => sum + energyWh(point), 0)
    expect(demo.daily.reduce((sum, day) => sum + day.wh, 0)).toBe(curve)
  })
})
