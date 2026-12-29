import { describe, expect, it } from 'vitest'
import { isoWeek, isoWeekday } from '../src/domain/dates'
import { periodRange, previousRange, summarize, summaryRange } from '../src/domain/periods'
import { base, curve, history, hphc, pricing, record, tempo } from './fixtures'

const steady = () => 1000
const later = '2027-06-15'

describe('calendar periods', () => {
  it('uses ISO weeks, Monday to Sunday', () => {
    expect(periodRange('week', '2026-05-03')).toEqual({
      start: '2026-04-27',
      endExclusive: '2026-05-04',
    })
    expect(isoWeekday('2026-05-03')).toBe(7)
    expect(isoWeekday('2026-05-04')).toBe(1)
    expect(
      ['2024-12-30', '2026-01-01', '2026-12-31', '2027-01-03', '2027-01-04', '2021-01-01'].map(isoWeek),
    ).toEqual(['2025-W01', '2026-W01', '2026-W53', '2026-W53', '2027-W01', '2020-W53'])
  })

  it('covers whole months and years', () => {
    expect(periodRange('month', '2028-02-29')).toEqual({
      start: '2028-02-01',
      endExclusive: '2028-03-01',
    })
    expect(periodRange('year', '2026-12-31')).toEqual({
      start: '2026-01-01',
      endExclusive: '2027-01-01',
    })
    expect(summaryRange('year', '2026-12-31').start).toBe('2025-01-01')
  })

  it('compares a period in progress with as many days of the previous one', () => {
    const previous = (kind: 'week' | 'month' | 'year', date: string) => {
      const range = periodRange(kind, date)
      return previousRange(kind, range, { start: range.start, endExclusive: date })
    }
    expect(previous('month', '2026-05-11')).toEqual({ start: '2026-04-01', endExclusive: '2026-04-11' })
    expect(previous('month', '2026-03-31')).toEqual({ start: '2026-02-01', endExclusive: '2026-03-01' })
    expect(previous('week', '2026-05-06')).toEqual({ start: '2026-04-27', endExclusive: '2026-04-29' })
    expect(previous('year', '2028-03-10')).toEqual({ start: '2027-01-01', endExclusive: '2027-03-10' })
    const april = periodRange('month', '2026-04-01')
    expect(previousRange('month', april, april)).toEqual({
      start: '2026-03-01',
      endExclusive: '2026-04-01',
    })
  })
})

describe('regression: v1 audit bug C4', () => {
  // v1 priced only the energy found in the load curve, but showed the official total next to it:
  // 372 kWh for 16.80 EUR, the price of the 84 kWh that the curve covered.
  const june = (tariffs: (typeof base)[]) => {
    const month = history('2026-06-01', '2026-07-01', () => 12_400, tariffs)
    const days = new Map(month.days)
    for (const [date, day] of days) {
      const watts = () => 12_400 / 24
      if (date >= '2026-06-04' && date <= '2026-06-09') {
        days.set(date, record(date, day.officialWh, curve(date, watts), tariffs[0]))
      } else if (date === '2026-06-10') {
        days.set(date, record(date, day.officialWh, curve(date, watts).slice(0, 37), tariffs[0]))
      }
    }
    return summarize('month', '2026-06-01', later, { ...month, days })
  }

  it('prices all of a 372 kWh month, not just what the load curve covers', () => {
    const month = june([base])
    expect(month.totalWh).toBe(372_000)
    expect(month.cost.energyEur).toBeCloseTo(74.4)
    expect(month.cost.subscriptionEur).toBeCloseTo(30)
    expect(month.cost.totalEur).toBeCloseTo(104.4)
    expect(month.completeness).toMatchObject({ complete: true, splitEstimated: false, measuredDays: 30 })
  })

  it('estimates the split of the days that the curve does not cover', () => {
    const month = june([hphc])
    const { hp, hc } = month.buckets
    expect(hp!.wh + hc!.wh).toBeCloseTo(372_000)
    expect(month.cost.energyEur).toBeCloseTo(248 * 0.3 + 124 * 0.1)
    expect(month.cost.unpricedWh).toBe(0)
    expect(month.completeness).toMatchObject({
      complete: true,
      splitEstimated: true,
      measuredDays: 6,
      estimatedDays: 24,
    })
  })

  it('gives no cost rather than a low one when some energy has no price', () => {
    const month = june([{ ...base, validFrom: '2026-06-11' }])
    expect(month.totalWh).toBe(372_000)
    expect(month.cost).toMatchObject({
      energyEur: null,
      subscriptionEur: null,
      totalEur: null,
      unpricedWh: 124_000,
    })
    expect(month.cost.pricedEnergyEur).toBeCloseTo(49.6)
    expect(month.completeness.complete).toBe(false)
  })

  it('says that a cost is a lower bound when days are missing', () => {
    const gap = history('2026-06-01', '2026-07-01', (date) => (date === '2026-06-12' ? null : 10_000))
    const month = summarize('month', '2026-06-01', later, gap)
    expect(month.cost.lowerBound).toBe(true)
    expect(month.cost.subscriptionEur).toBeCloseTo(30)
    expect(month.avgDailyWh).toBe(10_000)
    expect(month.completeness).toMatchObject({ complete: false, missingDays: 1, elapsedDays: 30 })
  })
})

describe('aggregates', () => {
  it('applies a tariff change in the middle of a month, subscription included', () => {
    const next = {
      ...base,
      validFrom: '2026-06-11',
      prices: { base: 0.5 },
      subscriptionEurMonth: 60,
      subscribedKva: 12,
    }
    const power = [
      { date: '2026-06-05', va: 9000, at: '2026-06-05 19:00:00' },
      { date: '2026-06-20', va: 9600, at: '2026-06-20 08:00:00' },
    ]
    const month = summarize(
      'month',
      '2026-06-30',
      later,
      history('2026-06-01', '2026-07-01', () => 10_000, [base, next], power),
    )
    expect(month.cost.energyEur).toBeCloseTo(100 * 0.2 + 200 * 0.5)
    expect(month.cost.subscriptionEur).toBeCloseTo(10 + 40)
    expect(month.maxPower).toMatchObject({ va: 9600, subscribedKva: 12, ratio: 0.8 })
    expect(month.series[4].maxPower).toMatchObject({ va: 9000, subscribedKva: 9, ratio: 1 })
  })

  it('switches from HP/HC to Tempo in the middle of a week', () => {
    const switched = { ...tempo, validFrom: '2026-06-10' }
    const days = new Map(
      ['08', '09', '10', '11', '12', '13', '14'].map((day) => {
        const date = `2026-06-${day}`
        return [date, record(date, null, curve(date, steady), date < '2026-06-10' ? hphc : switched)]
      }),
    )
    const colors = Object.fromEntries([...days.keys()].map((date) => [date, 'white'] as const))
    const week = summarize('week', '2026-06-10', later, {
      days,
      power: new Map(),
      pricing: pricing([hphc, switched], colors),
    })
    expect(week.buckets).toEqual({
      hp: { wh: 32_000, eur: expect.closeTo(9.6) },
      hc: { wh: 16_000, eur: expect.closeTo(1.6) },
      white_hp: { wh: 80_000, eur: expect.closeTo(32) },
      white_hc: { wh: 40_000, eur: expect.closeTo(12) },
    })
    expect(week.completeness).toMatchObject({ complete: true, splitEstimated: false })
    expect(week.baseloadW).toBe(1000)
  })

  it('counts 23 and 25 hours when the clocks change', () => {
    const week = (monday: string, sunday: string) => {
      const days = new Map(
        [...history(monday, '2027-01-01', () => 0).days.keys()].slice(0, 7).map((date) => {
          return [date, record(date, null, curve(date, steady), hphc)]
        }),
      )
      expect(days.has(sunday)).toBe(true)
      return summarize('week', sunday, later, { days, power: new Map(), pricing: pricing([hphc]) })
    }
    const spring = week('2026-03-23', '2026-03-29')
    expect(spring.totalWh).toBe((7 * 24 - 1) * 1000)
    expect(spring.buckets.hc!.wh).toBe((7 * 8 - 1) * 1000)
    expect(spring.completeness.complete).toBe(true)
    const autumn = week('2026-10-19', '2026-10-25')
    expect(autumn.totalWh).toBe((7 * 24 + 1) * 1000)
    expect(autumn.buckets.hc!.wh).toBe((7 * 8 + 1) * 1000)
    expect(autumn.completeness.complete).toBe(true)
  })

  it('details a year by month and a month by day', () => {
    const data = history('2025-01-01', '2027-01-01', (date) => (date < '2026-01-01' ? 8000 : 10_000))
    const year = summarize('year', '2026-07-14', later, data)
    expect(year.label).toBe('2026')
    expect(year.series.map(({ label }) => label)).toEqual(
      Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`),
    )
    expect(year.series.reduce((sum, month) => sum + month.cost.totalEur!, 0)).toBeCloseTo(
      year.cost.totalEur!,
    )
    expect(year.series.every((month) => month.completeness.complete)).toBe(true)
    expect(year.comparison).toMatchObject({ comparable: true, deltaWh: 365 * 2000 })
    expect(year.comparison.dailyRatio).toBeCloseTo(0.25)
    expect(summarize('month', '2026-02-01', later, data).series).toHaveLength(28)
  })
})

it('sums days at 0 Wh without a price to an unknown cost, unless other days have one', () => {
  const idle = (from: string) =>
    history('2026-06-01', '2026-07-01', () => 0, [{ ...base, validFrom: from }])
  expect(summarize('month', '2026-06-01', later, idle('2027-01-01')).cost.energyEur).toBeNull()
  expect(summarize('month', '2026-06-01', later, idle('2026-06-15')).cost.energyEur).toBe(0)
})

it.each([
  // Before 29 February has data, its year is compared up to 28 February included.
  ['2028-02-29', '2028-02-29', '2027-03-01'],
  ['2028-02-29', '2028-03-01', '2027-03-01'],
  ['2028-01-01', '2028-01-01', '2027-01-01'],
  ['2029-03-01', '2029-03-01', '2028-02-29'],
])('cuts the previous year of %s elapsed up to %s at %s', (today, endExclusive, cut) => {
  const year = periodRange('year', today)
  const previous = previousRange('year', year, { start: year.start, endExclusive })
  expect(previous.endExclusive).toBe(cut)
})

describe('a period in progress', () => {
  const today = '2026-06-11'
  const data = history('2026-05-01', today, (date) => (date < '2026-06-01' ? 5000 : 10_000))

  it('does not report days to come, nor today, as missing', () => {
    const month = summarize('month', today, today, data)
    expect(month).toMatchObject({ inProgress: true, totalWh: 100_000, endExclusive: '2026-07-01' })
    expect(month.cost.subscriptionEur).toBeCloseTo(10)
    expect(month.cost.lowerBound).toBe(false)
    expect(month.completeness).toMatchObject({ complete: false, elapsedDays: 10, missingDays: 0 })
    expect(month.series).toHaveLength(10)
    expect(month.comparison).toMatchObject({ comparable: true, deltaWh: 50_000 })
    expect(month.comparison.previous).toMatchObject({ start: '2026-05-01', endExclusive: '2026-05-11' })
  })

  it('counts today once it has data', () => {
    const days = new Map(data.days).set(today, record(today, null, curve(today, steady).slice(0, 10)))
    const month = summarize('month', today, today, { ...data, days })
    expect(month.totalWh).toBe(105_000)
    expect(month.cost.lowerBound).toBe(true)
    expect(month.completeness).toMatchObject({ elapsedDays: 11, partialDays: 1 })
  })

  it('has nothing to say on its first morning', () => {
    const month = summarize('month', '2026-07-01', '2026-07-01', data)
    expect(month).toMatchObject({ totalWh: null, avgDailyWh: null, series: [] })
    expect(month.cost).toMatchObject({ energyEur: null, totalEur: null })
    expect(month.comparison).toMatchObject({ comparable: false, deltaWh: null, dailyRatio: null })
  })
})

it('gives no difference when a day is missing, but still compares daily averages', () => {
  const data = history('2026-05-01', '2026-07-01', (date) =>
    date === '2026-05-20' ? null : date < '2026-06-01' ? 10_000 : 12_000,
  )
  const { comparison } = summarize('month', '2026-06-01', later, data)
  expect(comparison).toMatchObject({ comparable: false, deltaWh: null, deltaEur: null })
  expect(comparison.dailyRatio).toBeCloseTo(0.2)
})
