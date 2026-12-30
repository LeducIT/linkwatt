import { describe, expect, it } from 'vitest'
import { findAnomalies } from '../src/domain/anomalies'
import { costDay } from '../src/domain/cost'
import { addDays, eachDate } from '../src/domain/dates'
import { forecastMonth } from '../src/domain/forecast'
import { summarize, type History } from '../src/domain/periods'
import { base, curve, history, hphc, pricing, record, tempo } from './fixtures'

const later = '2027-06-01'
const steady = () => 1000
const night = (hour: number) => (hour < 6 ? 2000 : 500)

/** April 2026: totals only until the 9th, a gap on the 10th and 11th, a partial 12th, then curves. */
function mixed(tariffs = [hphc]): History {
  const data = history('2026-03-01', '2026-04-10', () => 24_000, tariffs)
  const days = new Map(data.days)
  days.set('2026-04-12', record('2026-04-12', null, curve('2026-04-12', steady).slice(0, 24), hphc))
  days.set('2026-04-13', record('2026-04-13', 24_000, curve('2026-04-13', steady).slice(0, 24), hphc))
  for (const date of eachDate('2026-04-14', '2026-05-01'))
    days.set(date, record(date, 24_000, curve(date, steady), hphc))
  return { ...data, days }
}

describe('how much of a period is known', () => {
  it('counts detailed, total-only, partial and missing days apart', () => {
    const { completeness, baseloadNights, maxPowerDays } = summarize(
      'month',
      '2026-04-01',
      later,
      mixed(),
    )
    expect(completeness).toMatchObject({
      elapsedDays: 30,
      detailedDays: 17,
      partlyDetailedDays: 2,
      dailyOnlyDays: 9,
      staleDays: 0,
      partialDays: 1,
      missingDays: 2,
      splitEstimatedDays: 10,
      noTariffDays: 0,
    })
    expect(baseloadNights).toBe(19)
    expect(maxPowerDays).toBe(0)
  })

  it('knows that a base tariff needs no split, but still lacks the detail', () => {
    const { completeness } = summarize('month', '2026-04-01', later, mixed([base]))
    expect(completeness).toMatchObject({
      dailyOnlyDays: 9,
      splitEstimated: false,
      splitEstimatedDays: 0,
    })
  })

  it('takes a measured zero for data', () => {
    const month = summarize(
      'month',
      '2026-04-01',
      later,
      history('2026-04-01', '2026-05-01', () => 0),
    )
    expect(month.totalWh).toBe(0)
    expect(month.completeness).toMatchObject({ measuredDays: 30, missingDays: 0 })
  })

  it('does not judge a curve that waits for its rollup', () => {
    const days = new Map([['2026-04-01', { ...record('2026-04-01', 24_000), stale: true }]])
    const day = summarize('day', '2026-04-01', later, {
      days,
      power: new Map(),
      pricing: pricing([hphc]),
    })
    expect(day.completeness).toMatchObject({ staleDays: 1, dailyOnlyDays: 0, detailedDays: 0 })
  })
})

describe('estimated and unpriced costs', () => {
  const date = '2026-04-01'
  it('estimates the split of a total, not that of the hours a partial curve measured', () => {
    const measured = curve(date, night).slice(0, 24)
    const day = (official: number | null) =>
      costDay(date, record(date, official, measured, hphc), pricing([hphc]))
    expect(day(null)).toMatchObject({ status: 'partial', detail: 'partial', splitEstimated: false })
    expect(day(40_000)).toMatchObject({ status: 'estimated', detail: 'partial', splitEstimated: true })
  })

  it('says whether a tariff, a colour or a price is missing', () => {
    const unpriced = (tariffs: Parameters<typeof pricing>[0], colors = {}) => {
      const data = history(date, addDays(date, 1), () => 24_000, tariffs)
      const { completeness, cost, totalWh } = summarize('day', date, later, {
        ...data,
        pricing: pricing(tariffs, colors),
      })
      expect(totalWh).toBe(24_000)
      expect(cost.totalEur).toBeNull()
      return [completeness.noTariffDays, completeness.noColorDays, completeness.noPriceDays]
    }
    expect(unpriced([{ ...hphc, validFrom: '2026-04-02' }])).toEqual([1, 0, 0])
    expect(unpriced([tempo], { '2026-03-31': 'blue' })).toEqual([0, 1, 0])
    expect(unpriced([{ ...hphc, prices: { hp: 0.3 } }])).toEqual([0, 0, 1])
  })

  it('labels a Tempo day with only a total as an estimate', () => {
    const colors = { '2026-03-31': 'blue', '2026-04-01': 'red' } as const
    const day = costDay(date, record(date, 24_000), pricing([tempo], colors))
    expect(day).toMatchObject({ status: 'estimated', splitEstimated: true, unpriced: null })
    expect(day.buckets.red_hp!.wh).toBeCloseTo(16_000)
  })

  it('counts a missing day before the first tariff as unpriced too', () => {
    const data = history('2026-04-15', '2026-05-01', () => 10_000, [
      { ...base, validFrom: '2026-04-15' },
    ])
    const { completeness, cost } = summarize('month', date, later, data)
    expect(completeness.noTariffDays).toBe(14)
    expect(cost).toMatchObject({ totalEur: null, unpricedWh: 0 })
  })
})

describe('comparison of uneven periods', () => {
  it('averages the days that are complete on both sides', () => {
    const { comparison } = summarize('month', '2026-04-01', later, mixed())
    expect(comparison).toMatchObject({ comparable: false, deltaWh: null, deltaEur: null })
    expect(comparison.likeForLike.energy).toEqual({
      days: 27,
      current: 24_000,
      previous: 24_000,
      estimated: false,
    })
    expect(comparison.likeForLike.cost).toMatchObject({ days: 27, estimated: true })
  })

  it('never sets a winter against a summer', () => {
    // 2025 has its first half only, 2026 its second half only.
    const data = history('2025-01-01', '2027-01-01', (date) =>
      date < '2025-07-01' ? 20_000 : date >= '2026-07-01' ? 5000 : null,
    )
    const { comparison } = summarize('year', '2026-01-01', later, data)
    // The plain averages would claim a drop of 75 %.
    expect(comparison.dailyRatio).toBeCloseTo(-0.75)
    expect(comparison.likeForLike).toEqual({ energy: null, cost: null })
  })

  it('refuses too few days, and leaves complete periods to their totals', () => {
    const few = history('2026-03-01', '2026-05-01', (date) => (date.slice(8) <= '06' ? 1000 : null))
    expect(summarize('month', '2026-04-01', later, few).comparison.likeForLike.energy).toBeNull()
    const full = history('2026-03-01', '2026-05-01', () => 1000)
    const { comparison } = summarize('month', '2026-04-01', later, full)
    expect(comparison.deltaWh).toBe(-1000)
    expect(comparison.likeForLike).toEqual({ energy: null, cost: null })
  })
})

it('tells how many days could be checked for anomalies', () => {
  const range = { start: '2026-04-01', endExclusive: '2026-05-01' }
  const peak = (date: string) => ({ date, va: 3000, at: date + ' 19:00:00' })
  const check = (start: string, tariffs = [base]) =>
    findAnomalies(
      range,
      history(start, '2026-05-01', () => 10_000, tariffs, [peak('2026-04-02')]),
    ).checkedDays
  expect(check('2026-03-01')).toEqual({ energy: 30, power: 1 })
  // The first 10 days have too few days before them.
  expect(check('2026-04-01')).toEqual({ energy: 20, power: 1 })
  // Without a subscribed power, a peak says nothing.
  expect(check('2026-04-25', [])).toEqual({ energy: 0, power: 0 })
})

it('tells what a forecast rests on', () => {
  const known = (tariffs = [hphc], from = '2026-05-01') =>
    forecastMonth(
      '2026-06-11',
      history(from, '2026-06-11', () => 10_000, tariffs),
    )
  expect(known()).toMatchObject({ recentDays: 28, projection: { splitEstimated: true } })
  expect(known([base]).projection!.splitEstimated).toBe(false)
  expect(known([base], '2026-06-07')).toMatchObject({ recentDays: 4, projection: null })
})
