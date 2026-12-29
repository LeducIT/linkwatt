import { describe, expect, it } from 'vitest'
import { findAnomalies, powerWarning, scoreDay } from '../src/domain/anomalies'
import { isoWeekday } from '../src/domain/dates'
import { forecastMonth, forecastRange } from '../src/domain/forecast'
import { powerPeak } from '../src/domain/periods'
import { base, curve, history, hphc, pricing, record, tempo } from './fixtures'

const weekly = (date: string) => (isoWeekday(date) >= 6 ? 20_000 : 10_000)

describe('bill forecast', () => {
  // June 2026 starts on a Monday: 22 weekdays and 8 weekend days.
  const juneWh = 22 * 10_000 + 8 * 20_000

  it('reads the month and the four weeks before today', () => {
    expect(forecastRange('2026-06-11')).toEqual({ start: '2026-05-14', endExclusive: '2026-07-01' })
    expect(forecastRange('2026-06-30')).toEqual({ start: '2026-06-01', endExclusive: '2026-07-01' })
  })

  it('projects each remaining day from its own weekday', () => {
    for (const today of ['2026-06-01', '2026-06-11', '2026-06-13']) {
      const { projection, toDate, estimate } = forecastMonth(today, history('2026-05-01', today, weekly))
      expect(estimate).toBe(true)
      expect(projection!.totalWh).toBeCloseTo(juneWh)
      expect(projection!.energyEur).toBeCloseTo((juneWh / 1000) * 0.2)
      expect(projection!.totalEur).toBeCloseTo((juneWh / 1000) * 0.2 + 30)
      expect(projection!.projectedDays).toBe(31 - Number(today.slice(8)))
      expect(toDate.completeness.elapsedDays).toBe(Number(today.slice(8)) - 1)
    }
  })

  it('uses the average of all days while a weekday is rare', () => {
    // Monday 1 to Sunday 7 June: each weekday was seen once.
    const { projection } = forecastMonth('2026-06-08', history('2026-06-01', '2026-06-08', weekly))
    expect(projection!.basedOnDays).toBe(7)
    expect(projection!.totalWh).toBeCloseTo(90_000 + (23 * 90_000) / 7)
  })

  it('refuses to project from less than a week', () => {
    const { projection, toDate } = forecastMonth(
      '2026-06-07',
      history('2026-06-01', '2026-06-07', weekly),
    )
    expect(projection).toBeNull()
    expect(toDate.totalWh).toBe(70_000)
  })

  it('fills past days without data instead of counting them as 0', () => {
    const data = history('2026-05-01', '2026-06-21', (date) =>
      date >= '2026-06-03' && date <= '2026-06-05' ? null : weekly(date),
    )
    const { projection, toDate } = forecastMonth('2026-06-21', data)
    expect(toDate.cost.lowerBound).toBe(true)
    expect(projection!.totalWh).toBeCloseTo(juneWh)
    expect(projection!.projectedDays).toBe(3 + 10)
  })

  it('never projects less than a partial day has already used', () => {
    const today = '2026-06-11'
    const data = history('2026-05-01', today, weekly)
    const partial = record(today, null, curve(today, () => 4000).slice(0, 20))
    const { projection } = forecastMonth(today, {
      ...data,
      days: new Map(data.days).set(today, partial),
    })
    expect(projection!.totalWh).toBeCloseTo(juneWh + 30_000)
    expect(projection!.energyEur).toBeCloseTo((juneWh / 1000 + 30) * 0.2)
  })

  it('applies a price change from its date', () => {
    const next = { ...base, validFrom: '2026-06-21', prices: { base: 0.4 }, subscriptionEurMonth: 60 }
    const { projection } = forecastMonth(
      '2026-06-11',
      history('2026-05-01', '2026-06-11', () => 10_000, [base, next]),
    )
    expect(projection!.energyEur).toBeCloseTo(200 * 0.2 + 100 * 0.4)
    expect(projection!.subscriptionEur).toBeCloseTo(20 + 20)
  })

  it('projects energy but no cost without a tariff', () => {
    const { projection } = forecastMonth('2026-06-11', history('2026-05-01', '2026-06-11', weekly, []))
    expect(projection!.totalWh).toBeCloseTo(juneWh)
    expect(projection).toMatchObject({ energyEur: null, subscriptionEur: null, totalEur: null })
  })

  it('prices a day of unknown Tempo colour like the recent ones', () => {
    const data = history('2026-05-01', '2026-06-11', () => 24_000, [tempo])
    const colors = Object.fromEntries([...data.days.keys()].map((date) => [date, 'blue'] as const))
    delete (colors as Record<string, string>)['2026-06-10']
    const { projection, toDate } = forecastMonth('2026-06-11', {
      ...data,
      pricing: pricing([tempo], colors),
    })
    expect(toDate.cost.energyEur).toBeNull()
    expect(projection!.projectedDays).toBe(21)
    expect(projection!.energyEur).toBeCloseTo(30 * 4)
  })

  // The last four weeks before 29 June: some days at 0 Wh, the others at `wh`.
  const idleThen = (idleDays: number, wh: number, tariffs = [base]) =>
    history('2026-06-01', '2026-06-29', (date) => (Number(date.slice(8)) <= idleDays ? 0 : wh), tariffs)

  it.each([
    ['without any Tempo colour', idleThen(10, 10_000, [tempo])],
    ['without a tariff', idleThen(27, 5000, [])],
  ])('has no cost %s, even with days at 0 Wh', (_, data) => {
    const { projection } = forecastMonth('2026-06-29', data)
    expect(projection!.totalWh).toBeGreaterThan(0)
    expect(projection).toMatchObject({ energyEur: null, totalEur: null })
  })

  it('has no cost for a day of unknown colour when recent days used nothing', () => {
    const data = idleThen(28, 0, [tempo])
    const colors = Object.fromEntries([...data.days.keys()].map((date) => [date, 'blue'] as const))
    const days = new Map(data.days).set('2026-06-29', record('2026-06-29', 20_000))
    const { projection } = forecastMonth('2026-06-29', {
      ...data,
      days,
      pricing: pricing([tempo], colors),
    })
    expect(projection).toMatchObject({ energyEur: null, totalEur: null })
  })

  it('takes the price of a kWh from the days that have one', () => {
    // Half of the recent days used nothing: their average energy is half of a priced one.
    const data = history('2026-05-01', '2026-06-11', () => 24_000, [tempo])
    const colors: Record<string, 'blue'> = {}
    const days = new Map(data.days)
    for (const date of data.days.keys()) {
      if (date >= '2026-06-01') colors[date] = 'blue'
      else days.set(date, record(date, 0))
    }
    const { projection } = forecastMonth('2026-06-11', {
      ...data,
      days,
      pricing: pricing([tempo], colors),
    })
    // Blue, a steady day: 16 h at 0.2 and 8 h at 0.1 per kWh.
    expect(projection!.energyEur! / projection!.totalWh).toBeCloseTo(0.5 / 3 / 1000)
  })

  it('prices all of a partial day of unknown colour, above a usual one too', () => {
    const today = '2026-06-11'
    const data = history('2026-05-01', today, () => 10_000, [tempo])
    const colors = Object.fromEntries([...data.days.keys()].map((date) => [date, 'blue'] as const))
    const partial = record(today, null, curve(today, () => 4000).slice(0, 20))
    const { projection } = forecastMonth(today, {
      ...data,
      days: new Map(data.days).set(today, partial),
      pricing: pricing([tempo], colors),
    })
    expect(projection!.totalWh).toBeCloseTo(29 * 10_000 + 40_000)
    expect(projection!.energyEur! / projection!.totalWh).toBeCloseTo(0.5 / 3 / 1000)
  })
})

describe('unusual days', () => {
  const usual = (date: string) => 10_000 + (Number(date.slice(8)) % 5) * 400
  const range = { start: '2026-06-01', endExclusive: '2026-07-01' }
  const find = (wh: (date: string) => number | null) =>
    findAnomalies(range, history('2026-05-01', '2026-07-01', wh)).energy

  it('finds high and low days, and only them', () => {
    expect(find(usual)).toEqual([])
    const days = find((date) =>
      date === '2026-06-10' ? 25_000 : date === '2026-06-20' ? 1000 : usual(date),
    )
    expect(days.map(({ date, direction }) => [date, direction])).toEqual([
      ['2026-06-10', 'high'],
      ['2026-06-20', 'low'],
    ])
    expect(days[0]).toMatchObject({ wh: 25_000, baselineWh: 10_800 })
    expect(days[0].score).toBeGreaterThan(3.5)
  })

  it('is not blinded by an earlier extreme day', () => {
    const days = find((date) =>
      date === '2026-06-05' ? 90_000 : date === '2026-06-10' ? 25_000 : usual(date),
    )
    expect(days.map(({ date }) => date)).toEqual(['2026-06-05', '2026-06-10'])
  })

  it('tolerates a small change in a perfectly regular home', () => {
    expect(find((date) => (date === '2026-06-10' ? 10_500 : 10_000))).toEqual([])
    expect(find((date) => (date === '2026-06-10' ? 13_000 : 10_000))).toHaveLength(1)
  })

  it('needs ten known days', () => {
    expect(scoreDay(50_000, Array(9).fill(10_000))).toBeNull()
    expect(scoreDay(50_000, Array(10).fill(10_000))).not.toBeNull()
    expect(scoreDay(0, Array(10).fill(0))).toBeNull()
  })

  it('ignores days whose energy is a lower bound', () => {
    const data = history('2026-05-01', '2026-07-01', usual)
    const partial = record('2026-06-10', null, curve('2026-06-10', () => 400).slice(0, 4))
    const days = new Map(data.days).set('2026-06-10', partial)
    expect(findAnomalies(range, { ...data, days }).energy).toEqual([])
  })
})

describe('power warnings', () => {
  const peak = (va: number, tariffs = [hphc]) =>
    powerWarning(powerPeak({ date: '2026-06-01', va, at: '2026-06-01 19:00:00' }, pricing(tariffs)))

  it('warns from 90 % of the subscribed 9 kVA', () => {
    expect(peak(8000)).toBeNull()
    expect(peak(8100)).toMatchObject({ level: 'near', ratio: 0.9, subscribedKva: 9 })
    expect(peak(9000)).toMatchObject({ level: 'near' })
    expect(peak(9001)).toMatchObject({ level: 'over' })
    expect(peak(20_000, [])).toBeNull()
  })

  it('only covers the requested days', () => {
    const power = ['2026-05-31', '2026-06-01', '2026-07-01'].map((date) => ({
      date,
      va: 9500,
      at: `${date} 19:00:00`,
    }))
    const data = history('2026-06-01', '2026-06-02', () => 1, [base], power)
    const range = { start: '2026-06-01', endExclusive: '2026-07-01' }
    expect(findAnomalies(range, data).power.map(({ date }) => date)).toEqual(['2026-06-01'])
  })
})
