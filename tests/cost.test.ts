import { describe, expect, it } from 'vitest'
import { costDay, costIntervals } from '../src/domain/cost'
import { parisClock } from '../src/domain/dates'
import { base, curve, hphc, pricing, record, tempo } from './fixtures'

const date = '2026-05-10'
const steady = () => 1000
const between = (from: number, to: number) =>
  curve(date, steady).filter(({ startUtc }) => {
    const { minute } = parisClock(startUtc)
    return minute >= from * 60 && minute < to * 60
  })

describe('cost of a day', () => {
  it('prices a whole curve by bucket', () => {
    const day = costDay(date, record(date, null, curve(date, steady), hphc), pricing([hphc]))
    expect(day).toMatchObject({ status: 'measured', wh: 24_000, unpricedWh: 0 })
    expect(day.buckets.hp).toEqual({ wh: 16_000, eur: expect.closeTo(4.8) })
    expect(day.buckets.hc).toEqual({ wh: 8000, eur: expect.closeTo(0.8) })
    expect(day.energyEur).toBeCloseTo(5.6)
    expect(day.subscriptionEur).toBeCloseTo(30 / 31)
  })

  it('scales a whole curve to the official total', () => {
    const day = costDay(date, record(date, 48_000, curve(date, steady), hphc), pricing([hphc]))
    expect(day).toMatchObject({ status: 'measured', wh: 48_000 })
    expect(day.energyEur).toBeCloseTo(11.2)
  })

  it('uses the daily total when there is no curve, and says that the split is an estimate', () => {
    const day = costDay(date, record(date, 24_000, [], hphc), pricing([hphc]))
    expect(day.status).toBe('estimated')
    expect(day.energyEur).toBeCloseTo(5.6)
    // Base has nothing to split.
    expect(costDay(date, record(date, 24_000), pricing([base]))).toMatchObject({ status: 'measured' })
  })

  it('does not price a day off-peak because its curve only covers the night', () => {
    const day = costDay(date, record(date, 24_000, between(0, 6), hphc), pricing([hphc]))
    expect(day.status).toBe('estimated')
    expect(day.buckets.hc!.wh).toBeCloseTo(8000)
    expect(day.energyEur).toBeCloseTo(5.6)
  })

  it('keeps what an incomplete curve measured above the usual share', () => {
    // 16 kWh of the 18 are known to be peak, while a steady day would have 12.
    const day = costDay(date, record(date, 18_000, between(6, 22), hphc), pricing([hphc]))
    expect(day.buckets.hp!.wh).toBeCloseTo(16_000)
    expect(day.buckets.hc!.wh).toBeCloseTo(2000)
    expect(day.status).toBe('estimated')
  })

  it('stays on the official total when an incomplete curve exceeds it', () => {
    const day = costDay(date, record(date, 8000, between(6, 22), hphc), pricing([hphc]))
    expect(day.buckets.hp!.wh).toBeCloseTo(8000)
    expect(day.energyEur).toBeCloseTo(2.4)
  })

  it('flags an incomplete curve without a total as a lower bound', () => {
    const day = costDay(date, record(date, null, between(6, 22), hphc), pricing([hphc]))
    expect(day).toMatchObject({ status: 'partial', wh: 16_000 })
    expect(day.energyEur).toBeCloseTo(4.8)
  })

  it('distrusts a split made with other off-peak hours, or before new intervals', () => {
    const noon = { ...hphc, offPeak: [{ start: 720, end: 1200 }] }
    const other = record(
      date,
      null,
      curve(date, (hour) => (hour < 6 ? 4000 : 0)),
      noon,
    )
    const day = costDay(date, other, pricing([hphc]))
    expect(day).toMatchObject({ status: 'estimated', wh: 24_000 })
    expect(day.buckets.hc!.wh).toBeCloseTo(8000)

    const stale = { ...record(date, null, curve(date, steady), hphc), stale: true }
    expect(costDay(date, stale, pricing([hphc])).status).toBe('partial')
    expect(costDay(date, { ...stale, officialWh: 24_000 }, pricing([hphc])).status).toBe('estimated')
  })

  it('never turns an unknown cost into 0', () => {
    const missing = { status: 'missing', wh: null, energyEur: null }
    expect(costDay(date, undefined, pricing([base]))).toMatchObject(missing)
    expect(costDay(date, record(date, null), pricing([base]))).toMatchObject(missing)
    expect(costDay(date, record(date, 5000), pricing([]))).toMatchObject({
      wh: 5000,
      unpricedWh: 5000,
      energyEur: null,
      subscriptionEur: null,
    })
    const incomplete = { ...hphc, prices: { hp: 0.3 } }
    const day = costDay(date, record(date, null, curve(date, steady), hphc), pricing([incomplete]))
    expect(day).toMatchObject({ unpricedWh: 8000, energyEur: null })
    expect(day.buckets.hp!.eur).toBeCloseTo(4.8)
    // A real zero stays one.
    expect(costDay(date, record(date, 0, [], hphc), pricing([hphc]))).toMatchObject({
      status: 'measured',
      energyEur: 0,
    })
  })

  it.each([
    ['a tariff', pricing([])],
    ['a price', pricing([{ ...hphc, prices: { hp: 0.3 } }])],
    ['a Tempo colour', pricing([tempo], { '2026-05-10': 'blue' })],
  ])('gives no cost to a day at 0 Wh without %s', (_, context) => {
    expect(costDay(date, record(date, 0), context)).toMatchObject({
      wh: 0,
      unpricedWh: 0,
      energyEur: null,
    })
  })

  it('does not ask for a price that no minute of the day uses', () => {
    const peakOnly = { ...hphc, prices: { hp: 0.3 }, offPeak: [] }
    expect(costDay(date, record(date, 0), pricing([peakOnly])).energyEur).toBe(0)
  })

  it.each([
    ['2026-03-29', 23, 7],
    ['2026-10-25', 25, 9],
  ])('estimates the split of %s over its %i hours', (day, hours, hc) => {
    const measured = costDay(day, record(day, null, curve(day, steady), hphc), pricing([hphc]))
    const estimated = costDay(day, record(day, hours * 1000, [], hphc), pricing([hphc]))
    expect(measured.buckets.hc!.wh).toBe(hc * 1000)
    expect(estimated.buckets.hc!.wh).toBeCloseTo(hc * 1000)
    expect(estimated.energyEur).toBeCloseTo(measured.energyEur!)
  })
})

describe('Tempo', () => {
  const colors = { '2026-05-09': 'red', '2026-05-10': 'blue' } as const

  it('bills the night until 06:00 at the colour of the day before', () => {
    for (const day of [
      record(date, null, curve(date, steady), tempo),
      record(date, 24_000, [], tempo),
    ]) {
      const { buckets, energyEur } = costDay(date, day, pricing([tempo], colors))
      expect(buckets.red_hc!.wh).toBeCloseTo(6000)
      expect(buckets.blue_hp!.wh).toBeCloseTo(16_000)
      expect(buckets.blue_hc!.wh).toBeCloseTo(2000)
      expect(energyEur).toBeCloseTo(6 + 3.2 + 0.2)
    }
  })

  it('merges the two nights of days of the same colour', () => {
    const { buckets } = costDay(
      date,
      record(date, null, curve(date, steady), tempo),
      pricing([tempo], { ...colors, '2026-05-09': 'blue' }),
    )
    expect(Object.keys(buckets).sort()).toEqual(['blue_hc', 'blue_hp'])
    expect(buckets.blue_hc!.wh).toBe(8000)
  })

  it('does not assume blue, the cheapest, when a colour is unknown', () => {
    const whole = record(date, null, curve(date, steady), tempo)
    expect(costDay(date, whole, pricing([tempo], { '2026-05-10': 'blue' }))).toMatchObject({
      energyEur: null,
      unpricedWh: 6000,
    })
    expect(costDay(date, whole, pricing([tempo], { '2026-05-09': 'blue' }))).toMatchObject({
      energyEur: null,
      unpricedWh: 18_000,
    })
  })
})

describe('cost of intervals', () => {
  const total = (costs: { eur: number | null }[]) => costs.reduce((sum, { eur }) => sum + eur!, 0)

  it.each([
    ['Base', base],
    ['HP/HC', hphc],
    ['Tempo', tempo],
  ])('%s adds up to the cost of the day', (_, tariff) => {
    for (const day of ['2026-03-29', '2026-05-10', '2026-10-25']) {
      const colors = {
        [day]: 'white',
        '2026-03-28': 'red',
        '2026-05-09': 'red',
        '2026-10-24': 'red',
      } as const
      const intervals = curve(day, (hour) => 100 + hour * 10)
      const context = pricing([tariff], colors)
      expect(total(costIntervals(intervals, context))).toBeCloseTo(
        costDay(day, record(day, null, intervals, tariff), context).energyEur!,
      )
    }
  })

  it('shares an interval between two prices', () => {
    const tariff = { ...hphc, offPeak: [{ start: 1350, end: 390 }] }
    const [cost] = costIntervals(
      curve(date, steady, 60).filter(({ startUtc }) => parisClock(startUtc).minute === 1320),
      pricing([tariff]),
    )
    expect(cost).toMatchObject({ wh: 1000, offPeakWh: 500 })
    expect(cost.eur).toBeCloseTo(0.2)
  })

  it('has no cost without a tariff, a price or a colour', () => {
    const intervals = between(12, 13)
    for (const context of [
      pricing([]),
      pricing([{ ...hphc, prices: { hc: 0.1 } }]),
      pricing([{ ...base, prices: {} }]),
      pricing([tempo]),
    ]) {
      expect(costIntervals(intervals, context).map(({ eur }) => eur)).toEqual([null, null])
    }
  })
})
