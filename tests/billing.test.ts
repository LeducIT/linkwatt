import { describe, expect, it } from 'vitest'
import {
  generateInstalments,
  isAmount,
  paymentState,
  planProblem,
  sumPayments,
  type BillingPlan,
  type Paid,
} from '../src/domain/billing'
import { billingRanges, forecastBilling } from '../src/domain/billing-forecast'
import { addDays, eachDate } from '../src/domain/dates'
import type { History } from '../src/domain/periods'
import type { Tariff } from '../src/domain/tariff'
import { base, curve, history, hphc, pricing, record, tempo } from './fixtures'

/** An invented plan: 365 days from 1 September 2025, 11 instalments of 100 EUR. */
const plan = (change: Partial<BillingPlan> = {}): BillingPlan => ({
  supplier: null,
  periodStart: '2025-09-01',
  trueUpDate: '2026-09-01',
  estimatedKwh: 3650,
  warningMultiple: 2,
  usageSince: null,
  instalments: generateInstalments('2025-09-05', 11, 100),
  ...change,
})
const free: Tariff = { ...base, subscriptionEurMonth: 0 }
const paidAs = (paid: Paid[]) =>
  generateInstalments('2025-09-05', 11, 100).map((row, i) => ({ ...row, paid: paid[i] ?? null }))
const TODAY = '2026-03-01'
/** 1 kWh a day at 1 EUR would hide mistakes: 10 kWh a day at 0.20 EUR is 2 EUR a day. */
const steady = (start: string, tariffs = [free], end = TODAY) =>
  history(start, end, () => 10_000, tariffs)

describe('instalments', () => {
  it('generates one a month and handles month ends from the first date', () => {
    expect(generateInstalments('2027-10-31', 6, 42.5).map(({ date }) => date)).toEqual([
      '2027-10-31',
      '2027-11-30',
      '2027-12-31',
      '2028-01-31',
      '2028-02-29',
      '2028-03-31',
    ])
    const eleven = generateInstalments('2026-01-05', 11, 80)
    expect(eleven).toHaveLength(11)
    expect(eleven.at(-1)).toEqual({ date: '2026-11-05', amountEur: 80, paid: null })
    expect(generateInstalments('2026-02-30', 3, 1)).toEqual([])
    expect(generateInstalments('2026-01-05', 0, 1)).toEqual([])
    expect(generateInstalments('2026-01-05', 1000, 1)).toHaveLength(60)
  })

  it.each([
    [null, '2026-02-28', 'assumed'],
    [null, TODAY, 'scheduled'],
    [null, '2026-03-02', 'scheduled'],
    [true, '2026-02-28', 'recorded'],
    [true, '2026-03-02', 'recorded'],
    [false, '2026-02-28', 'unpaid'],
    [false, '2026-03-02', 'scheduled'],
  ] as const)('paid=%s on %s is %s', (paid, date, state) => {
    expect(paymentState({ date, amountEur: 1, paid }, TODAY)).toBe(state)
  })

  it('keeps recorded, assumed and unpaid amounts apart', () => {
    const payments = sumPayments(plan({ instalments: paidAs([true, true, false]) }), TODAY)
    expect(payments).toMatchObject({
      recordedEur: 200,
      assumedEur: 300,
      paidEur: 500,
      unpaidEur: 100,
      scheduledEur: 500,
      scheduledCount: 5,
      current: { date: '2026-02-05' },
      next: { date: '2026-03-05', amountEur: 100 },
    })
  })

  it('accepts whole cents only', () => {
    expect([0.01, 19.99, 1.1, 100_000].every(isAmount)).toBe(true)
    expect([0, -1, 0.001, 19.999, 100_001, Number.NaN].some(isAmount)).toBe(false)
  })
})

it.each([
  [{ trueUpDate: '2025-09-01' }, 'period'],
  [{ trueUpDate: '2026-12-01' }, 'periodLength'],
  [{ instalments: [] }, 'noInstalment'],
  [{ instalments: generateInstalments('2025-09-05', 1, 1).concat(paidAs([])) }, 'duplicateInstalment'],
  [{ instalments: generateInstalments('2025-08-31', 2, 1) }, 'instalmentOutside'],
  [{ instalments: generateInstalments('2026-09-01', 1, 1) }, 'instalmentOutside'],
  [{ usageSince: '2026-03-02' }, 'usageSinceFuture'],
  [{ usageSince: TODAY }, null],
] as [Partial<BillingPlan>, string | null][])('checks the plan as a whole: %j', (change, problem) => {
  expect(planProblem(plan(change), TODAY)).toBe(problem)
})

describe('forecast', () => {
  it('uses a full year of habits, and follows its seasons', () => {
    // 20 kWh a day from November to March, 5 otherwise, for more than a year.
    const winter = (date: string) => /-(11|12|01|02|03)-/.test(date)
    const usage = history('2024-12-01', TODAY, (d) => (winter(d) ? 20_000 : 5000), [free])
    const result = forecastBilling(plan(), TODAY, usage)
    expect(result.usage).toMatchObject({ basis: 'seasonal', since: null, source: null, basisDays: 365 })
    const days = eachDate('2025-09-01', '2026-09-01')
    const expected = days.reduce((sum, date) => sum + (winter(date) ? 20 : 5), 0)
    expect(result.projection!.wh.value).toBeCloseTo(expected * 1000)
    expect(result.projection!.eur!.value).toBeCloseTo(expected * 0.2)
    // The next year costs the same: every month is repeated.
    expect(result.next!.eur.value).toBeCloseTo(expected * 0.2)
    expect(result.next).toMatchObject({
      start: '2026-09-01',
      endExclusive: '2027-09-01',
      instalments: 11,
    })
    expect(result.next!.instalmentEur.value).toBeCloseTo((expected * 0.2) / 11)
  })

  it('falls back to recent usage, with a wider range that grows with distance', () => {
    const short = forecastBilling(plan(), TODAY, steady('2025-10-01'))
    const long = forecastBilling(plan(), TODAY, steady('2024-12-01'))
    expect(short.usage).toMatchObject({ basis: 'recent', basisDays: 28, basisStart: '2026-02-01' })
    expect(long.usage.basis).toBe('seasonal')
    const width = ({ projection }: typeof short) => projection!.eur!.high - projection!.eur!.low
    expect(short.projection!.eur!.value).toBeCloseTo(730)
    expect(long.projection!.eur!.value).toBeCloseTo(730)
    expect(width(short)).toBeGreaterThan(2 * width(long))
    expect(long.projection!.eur!.high).toBeCloseTo(730 + 184 * 2 * 0.1)
  })

  it('follows half of the gap with last year, and widens the range by it', () => {
    const more = history('2024-12-01', TODAY, (d) => (d >= '2025-12-20' ? 14_400 : 10_000), [free])
    const { usage, projection } = forecastBilling(plan(), TODAY, more)
    expect(usage.trend).toBeCloseTo(1.2)
    const known = 110 * 2 + 71 * 2.88
    // April to August come from last year, March too.
    expect(projection!.eur!.value).toBeCloseTo(known + 184 * 2.4)
    expect(projection!.eur!.high).toBeCloseTo(known + 184 * 2.4 * 1.3)
  })

  it('gives the balance after all the instalments still scheduled', () => {
    // 730 EUR over the year.
    const pay = forecastBilling(
      plan({ instalments: generateInstalments('2025-09-05', 11, 60) }),
      TODAY,
      steady('2024-12-01'),
    )
    expect(pay.balance!.value).toBeCloseTo(70)
    expect(pay.level!.value).toBeCloseTo((730 - 6 * 60) / 5)
    const refund = forecastBilling(plan(), TODAY, steady('2024-12-01'))
    expect(refund.balance!.value).toBeCloseTo(-370)
    expect(refund.level!.value).toBeCloseTo((730 - 600) / 5)
    // An unpaid instalment is not money the supplier received.
    const unpaid = forecastBilling(plan({ instalments: paidAs([false]) }), TODAY, steady('2024-12-01'))
    expect(unpaid.balance!.value).toBeCloseTo(-270)
    // Too much was paid already: nothing below zero is asked for.
    const much = plan({ instalments: generateInstalments('2025-09-05', 11, 300) })
    expect(forecastBilling(much, TODAY, steady('2024-12-01')).level).toEqual({
      low: 0,
      value: 0,
      high: 0,
    })
  })

  it('has no levelled instalment when none remains', () => {
    const early = plan({ instalments: generateInstalments('2025-09-05', 6, 100) })
    const result = forecastBilling(early, TODAY, steady('2024-12-01'))
    expect(result.payments.next).toBeNull()
    expect(result.level).toBeNull()
    expect(result.balance!.value).toBeCloseTo(130)
  })

  it('warns above the threshold only', () => {
    const at = (amount: number, warningMultiple = 2) =>
      forecastBilling(
        plan({ warningMultiple, instalments: generateInstalments('2025-09-05', 11, amount) }),
        TODAY,
        steady('2024-12-01'),
      ).warning
    // 11 x 56 leaves 114 EUR, more than 2 x 56. 11 x 57 leaves 103.
    expect(at(56)).toEqual({ multiple: 2, limitEur: 112, exceeded: true })
    expect(at(57)).toEqual({ multiple: 2, limitEur: 114, exceeded: false })
    expect(at(57, 1.5).exceeded).toBe(true)
    // A large refund is not an amount to pay.
    expect(at(300).exceeded).toBe(false)
  })

  it('prices each day with its dated tariff and subscription, then with the latest one', () => {
    const dearer: Tariff = {
      ...base,
      validFrom: '2026-02-01',
      prices: { base: 0.3 },
      subscriptionEurMonth: 15,
    }
    const future: Tariff = { ...dearer, validFrom: '2026-07-01', prices: { base: 0.4 } }
    const past = 153 * 2 + 5 * 30
    const now = forecastBilling(plan(), TODAY, steady('2024-12-01', [base, dearer]))
    expect(now.toDate.cost.totalEur).toBeCloseTo(past + 28 * 3 + 15)
    expect(now.projection!.eur!.value).toBeCloseTo(past + 212 * 3 + 7 * 15)
    expect(now.projection!.subscriptionEur).toBeCloseTo(5 * 30 + 7 * 15)
    expect(now.tariff).toEqual({ from: '2020-01-01', last: '2026-02-01', changes: [] })
    const later = forecastBilling(plan(), TODAY, steady('2024-12-01', [base, dearer, future]))
    expect(later.projection!.eur!.value).toBeCloseTo(past + 150 * 3 + 62 * 4 + 7 * 15)
    expect(later.tariff).toMatchObject({ last: '2026-07-01', changes: ['2026-07-01'] })
    // The subscription has no margin.
    const idle = forecastBilling(
      plan(),
      TODAY,
      history('2024-12-01', TODAY, () => 0, [base]),
    )
    expect(idle.projection!.eur).toEqual({
      low: expect.closeTo(360),
      value: expect.closeTo(360),
      high: expect.closeTo(360),
    })
  })

  it('keeps the peak and off-peak split of the days it rests on', () => {
    // 1 kWh an hour off-peak (8 h), 0.5 kWh otherwise: half and half.
    const days = new Map(
      eachDate('2025-09-01', TODAY).map((date) => [
        date,
        record(
          date,
          16_000,
          curve(date, (hour) => (hour < 6 || hour >= 22 ? 1000 : 500)),
          hphc,
        ),
      ]),
    )
    const usage: History = { days, power: new Map(), pricing: pricing([hphc]) }
    const { projection } = forecastBilling(plan(), TODAY, usage)
    expect(projection!.splitEstimated).toBe(false)
    // The clock changes move an hour in October and March.
    expect(projection!.buckets.hp!.wh / projection!.wh.value).toBeCloseTo(0.5, 2)
    expect(projection!.buckets.hc!.eur / projection!.buckets.hc!.wh).toBeCloseTo(0.0001)
    const total = projection!.buckets.hp!.eur + projection!.buckets.hc!.eur
    expect(total).toBeCloseTo(projection!.energyEur!)
    const flat = forecastBilling(plan(), TODAY, steady('2025-09-01', [hphc]))
    expect(flat.projection!.splitEstimated).toBe(true)
  })

  it('keeps the Tempo colours of the same season', () => {
    const colors = Object.fromEntries(
      eachDate('2025-01-01', TODAY).map((date) => [date, /-(12|01|02)-/.test(date) ? 'red' : 'blue']),
    ) as Record<string, 'red' | 'blue'>
    const usage = steady('2025-01-01', [tempo])
    const priced = { ...usage, pricing: pricing([tempo], colors) }
    const { projection, toDate } = forecastBilling(plan(), TODAY, priced)
    expect(projection!.buckets.red_hp!.wh).toBeCloseTo(toDate.buckets.red_hp!.wh)
    expect(projection!.buckets.blue_hp!.wh).toBeGreaterThan(toDate.buckets.blue_hp!.wh)
  })

  it('compares consumption with the estimate over the same days', () => {
    const { supplier, elapsedDays, periodDays, toDate, projection } = forecastBilling(
      plan(),
      TODAY,
      steady('2025-09-01'),
    )
    expect([elapsedDays, periodDays]).toEqual([181, 365])
    expect(supplier.proratedWh).toBeCloseTo(1_810_000)
    expect(toDate.totalWh).toBe(1_810_000)
    expect(projection!.wh.value).toBeCloseTo(supplier.estimatedWh)
  })

  it('returns a readable series that ends on the projected total', () => {
    const { series, projection, toDate } = forecastBilling(plan(), TODAY, steady('2024-12-01'))
    expect(series.length).toBeLessThan(70)
    expect(series[0].date).toBe('2025-09-01')
    const now = series.find(({ date }) => date === '2026-02-28')!
    expect(now.actualEur).toBeCloseTo(toDate.cost.totalEur!)
    expect(now.projectedEur!.value).toBeCloseTo(now.actualEur!)
    expect(series.filter(({ date }) => date > now.date).every((p) => p.actualEur === null)).toBe(true)
    expect(series.at(-1)).toMatchObject({ date: '2026-08-31', projectedEur: projection!.eur })
  })
})

describe('periods', () => {
  it('projects a period that has not started', () => {
    const next = plan({
      periodStart: '2026-04-01',
      trueUpDate: '2027-04-01',
      instalments: generateInstalments('2026-04-05', 11, 60),
    })
    const result = forecastBilling(next, TODAY, steady('2024-12-01'))
    expect(result).toMatchObject({ phase: 'upcoming', elapsedDays: 0 })
    expect(result.toDate.totalWh).toBeNull()
    expect(result.supplier.proratedWh).toBe(0)
    expect(result.payments).toMatchObject({ paidEur: 0, scheduledCount: 11, current: { amountEur: 60 } })
    expect(result.balance!.value).toBeCloseTo(70)
    expect(result.level!.value).toBeCloseTo(730 / 11)
  })

  it('settles a period whose true-up has passed, the true-up day excluded', () => {
    const past = plan({
      periodStart: '2025-02-01',
      trueUpDate: '2026-02-01',
      instalments: generateInstalments('2025-02-05', 11, 60),
    })
    const usage = history('2025-02-01', TODAY, (d) => (d < '2026-02-01' ? 10_000 : 90_000), [free])
    const result = forecastBilling(past, TODAY, usage)
    expect(result).toMatchObject({
      phase: 'ended',
      lastDay: '2026-01-31',
      level: null,
      elapsedDays: 365,
    })
    expect(result.balance).toEqual({
      low: expect.closeTo(70),
      value: expect.closeTo(70),
      high: expect.closeTo(70),
    })
    expect(result.warning.exceeded).toBe(false)
    // Nothing recent, but nothing to estimate either.
    const only = history('2025-02-01', '2026-02-01', () => 10_000, [free])
    const late = forecastBilling(past, '2026-08-01', only)
    expect(late.usage.basis).toBeNull()
    expect(late.balance!.value).toBeCloseTo(70)
    expect(late.next).toBeNull()
  })

  it('reads the period and the recent days, without what lies between', () => {
    expect(billingRanges(plan(), TODAY)).toEqual([{ start: '2024-12-26', endExclusive: '2026-03-02' }])
    expect(billingRanges(plan(), '2026-11-20')).toEqual([
      { start: '2025-09-01', endExclusive: '2026-11-21' },
    ])
    expect(billingRanges(plan(), '2030-01-01')).toEqual([
      { start: '2025-09-01', endExclusive: '2026-09-01' },
      { start: addDays('2030-01-01', -430), endExclusive: '2030-01-02' },
    ])
  })
})

describe('incomplete data', () => {
  it('keeps the known cost as a minimum and fills gaps in the projection only', () => {
    const gap = (date: string) => date >= '2025-11-10' && date < '2025-11-20'
    const usage = history('2025-09-01', TODAY, (d) => (gap(d) ? null : 10_000), [free])
    const { toDate, projection } = forecastBilling(plan(), TODAY, usage)
    expect(toDate.cost).toMatchObject({ totalEur: expect.closeTo(171 * 2), lowerBound: true })
    expect(toDate.completeness.missingDays).toBe(10)
    expect(projection).toMatchObject({ filledDays: 10, futureDays: 184 })
    expect(projection!.toDateWh).toBeCloseTo(1_810_000)
    expect(projection!.eur!.value).toBeCloseTo(730)
  })

  it('never goes below what a partial day measured', () => {
    const usage = steady('2025-09-01')
    const measure = (date: string, watts: number) =>
      (usage.days as Map<string, unknown>).set(
        date,
        record(date, null, curve(date, () => watts).slice(0, 24), free),
      )
    measure('2026-02-10', 5000) // 60 kWh in half a day, more than usual
    measure('2026-02-11', 100) // 1.2 kWh, a usual day stands in
    const { toDate, projection } = forecastBilling(plan(), TODAY, usage)
    expect(toDate.completeness.partialDays).toBe(2)
    expect(toDate.totalWh).toBeCloseTo(179 * 10_000 + 60_000 + 1200)
    expect(projection!.toDateWh).toBeCloseTo(179 * 10_000 + 60_000 + 10_000)
    expect(projection!.wh.low).toBeGreaterThan(toDate.totalWh!)
  })

  it('keeps a true zero', () => {
    const usage = history('2025-09-01', TODAY, (d) => (d < '2025-09-11' ? 0 : 10_000), [free])
    const { toDate, projection } = forecastBilling(plan(), TODAY, usage)
    expect(toDate.cost).toMatchObject({ totalEur: expect.closeTo(342), lowerBound: false })
    expect(projection).toMatchObject({ filledDays: 0, eur: { value: expect.closeTo(710) } })
  })

  it('says what is missing instead of giving a number', () => {
    const few = forecastBilling(plan(), TODAY, steady('2026-02-24'))
    expect(few).toMatchObject({ missing: 'history', projection: null, balance: null, next: null })
    expect(few.usage).toMatchObject({ basis: null, recentDays: 5 })
    expect(few.series.every(({ projectedEur }) => projectedEur === null)).toBe(true)

    const none = forecastBilling(plan(), TODAY, steady('2024-12-01', []))
    expect(none).toMatchObject({ missing: 'tariff', balance: null, tariff: { from: null } })
    expect(none.projection).toMatchObject({ eur: null, wh: { value: expect.closeTo(3_650_000) } })
    const late = steady('2024-12-01', [{ ...free, validFrom: '2025-10-01' }])
    expect(forecastBilling(plan(), TODAY, late)).toMatchObject({
      missing: 'tariff',
      balance: null,
      tariff: { from: '2025-10-01' },
    })
    const noPrice = steady('2024-12-01', [{ ...tempo, prices: { blue_hp: 1 } }])
    expect(forecastBilling(plan(), TODAY, noPrice)).toMatchObject({ missing: 'price', balance: null })
  })
})

describe('usage changes', () => {
  /** Nearly empty until someone moves in on 10 January 2026. */
  const moved = (end = TODAY) =>
    history('2025-09-01', end, (d) => (d < '2026-01-10' ? 400 : 12_000), [free])

  it('projects the new level after a detected change, whatever the empty months', () => {
    const result = forecastBilling(plan(), TODAY, moved())
    expect(result.usage).toMatchObject({
      source: 'detected',
      since: '2026-01-10',
      basis: 'recent',
      detected: { beforeWh: 400, afterWh: 12_000 },
    })
    expect(result.projection!.wh.value).toBeCloseTo(131 * 400 + (50 + 184) * 12_000)
  })

  it('does not let a full year of older history lower the new level', () => {
    const usage = history('2024-12-01', TODAY, (d) => (d < '2026-01-10' ? 400 : 12_000), [free])
    const { usage: used, projection } = forecastBilling(plan(), TODAY, usage)
    expect(used).toMatchObject({ basis: 'recent', since: '2026-01-10' })
    expect(projection!.wh.value).toBeCloseTo(131 * 400 + 234 * 12_000)
  })

  it('prefers the manual date and still reports the detected one', () => {
    const { usage } = forecastBilling(plan({ usageSince: '2026-02-15' }), TODAY, moved())
    expect(usage).toMatchObject({
      source: 'manual',
      since: '2026-02-15',
      detected: { date: '2026-01-10' },
      basisDays: 14,
      basisStart: '2026-02-15',
    })
    const soon = forecastBilling(plan({ usageSince: '2026-02-25' }), TODAY, moved())
    expect(soon).toMatchObject({ missing: 'history', usage: { recentDays: 4 } })
    // A manual date more than a year old changes nothing to the seasons.
    const old = plan({ usageSince: '2025-01-15' })
    expect(forecastBilling(old, TODAY, steady('2024-12-01')).usage.basis).toBe('seasonal')
  })

  it('does not read before usageSince when computing the yearly trend', () => {
    // Vacant home until moving in exactly one year ago (365 days before TODAY).
    const movedIn = history('2024-12-01', TODAY, (d) => (d < '2025-03-01' ? 400 : 10_000), [free])
    const exactYear = forecastBilling(plan({ usageSince: '2025-03-01' }), TODAY, movedIn)
    expect(exactYear.usage).toMatchObject({ basis: 'seasonal', trend: null })
    expect(exactYear.projection!.eur!.value).toBeCloseTo(730)
    expect(exactYear.projection!.eur!.high).toBeCloseTo(730 + 184 * 2 * 0.1)

    // Moved in 395 days before TODAY: enough post-usageSince pairs (>= 28) exist to compute a trend,
    // without letting vacant days before usageSince distort it.
    const earlier = history(
      '2024-12-01',
      TODAY,
      (d) => (d < '2025-01-30' ? 400 : d >= '2026-01-01' ? 14_400 : 10_000),
      [free],
    )
    const withTrend = forecastBilling(plan({ usageSince: '2025-01-30' }), TODAY, earlier)
    expect(withTrend.usage.basis).toBe('seasonal')
    expect(withTrend.usage.trend).toBeCloseTo(1.2)
  })

  it('fills a gap with the level of its own side', () => {
    const hole = (d: string) => d >= '2025-11-03' && d < '2025-11-08'
    const usage = history(
      '2025-09-01',
      TODAY,
      (d) => (hole(d) ? null : d < '2026-01-10' ? 400 : 12_000),
      [free],
    )
    const { projection } = forecastBilling(plan(), TODAY, usage)
    expect(projection!.toDateWh).toBeCloseTo(131 * 400 + 50 * 12_000)
    // Nothing at all before a manual date: those days may have been empty.
    const unknown = history('2026-01-10', TODAY, () => 10_000, [free])
    const blind = forecastBilling(plan({ usageSince: '2026-01-10' }), TODAY, unknown)
    expect(blind.projection!.filledDays).toBe(131)
    expect(blind.projection!.wh.low).toBeLessThan(50 * 10_000 + 184 * 10_000)
  })
})
