import { lastDay, nextPeriod, sumPayments, type BillingPlan, type Payments } from './billing'
import {
  costRecord,
  dailySubscription,
  dayEnergy,
  type BucketTotals,
  type DayCost,
  type DayRecord,
} from './cost'
import { addDays, addMonths, daysBetween, eachDate } from './dates'
import { FORECAST_WINDOW_DAYS } from './forecast'
import { costDays, elapsedRange, sumDays, type DateRange, type History, type Totals } from './periods'
import { tariffAt, type Bucket, type Tariff } from './tariff'
import { detectChange, YEAR_DAYS, type UsageChange } from './usage'

/** A year, and enough before it to compare the last weeks with the same ones a year earlier. */
export const HISTORY_DAYS = 430
/** Fewest whole days that can stand for others, and fewest with a price. */
export const MIN_BASIS_DAYS = 7
/** Each calendar month needs this many whole days for the year to be usable. */
const MIN_MONTH_DAYS = 15

const TREND_DAYS = 56
const MIN_TREND_DAYS = 28
/** The same weekday, a year earlier. */
const SAME_WEEKDAY = -364

/*
 * Margins around an estimated day. A rule of thumb, not a statistical interval: a whole year of
 * habits is worth 10 %. Recent usage alone says nothing of the other seasons, so its margin grows
 * with the distance to today, up to 40 % six months away.
 */
const BASE_MARGIN = 0.1
const SEASON_MARGIN = 0.3
const SEASON_REACH_DAYS = 180

/** Days between two points of the series, besides month ends, today and both ends. */
const SERIES_STEP = 7

export type Range = { low: number; value: number; high: number }

export type BillingForecast = {
  today: string
  /** Every projected amount is an estimate, never a bill. */
  estimate: true
  phase: 'upcoming' | 'active' | 'ended'
  /** Last day of consumption of the period: the day before the true-up. */
  lastDay: string
  periodDays: number
  /** Days that can be judged, as in a summary. */
  elapsedDays: number
  /** What is known since the start of the period, as the rest of the dashboard computes it. */
  toDate: Pick<Totals, 'totalWh' | 'buckets' | 'cost' | 'completeness'>
  payments: Payments
  usage: {
    /** Where the start of the current usage comes from. Null when all history counts. */
    source: 'manual' | 'detected' | null
    since: string | null
    /** The change found in the readings, even when a manual date is used instead. */
    detected: UsageChange | null
    /** `seasonal`: a full year of habits. `recent`: the last days. Null without enough of them. */
    basis: 'seasonal' | 'recent' | null
    /** Whole days the estimate rests on, and the first and last of them. */
    basisDays: number
    basisStart: string | null
    basisEnd: string | null
    /** Whole days among the last 28 that belong to the current usage. */
    recentDays: number
    /** Factor applied to last year's days, from the last weeks compared with a year earlier. */
    trend: number | null
  }
  tariff: {
    /** Start of the first tariff on record. */
    from: string | null
    /** Tariff that prices the last day of the period, and that no later one replaces. */
    last: string | null
    /** Dated changes still to come within the period. */
    changes: string[]
  }
  /** Why there is no projected cost. Null when there is one. */
  missing: 'history' | 'tariff' | 'price' | null
  /** The full period: known days as they are, the others estimated. */
  projection: {
    wh: Range
    /** Energy of the elapsed days, with an estimate for what is missing. */
    toDateWh: number
    /** The four amounts are null together. See `missing`. */
    eur: Range | null
    energyEur: number | null
    subscriptionEur: number | null
    buckets: BucketTotals
    /** Elapsed days that were estimated, in whole or in part, and days to come. */
    filledDays: number
    futureDays: number
    splitEstimated: boolean
  } | null
  /** Projected cost minus every payment. Positive: an amount to pay. Negative: a refund. */
  balance: Range | null
  /** The amount of each remaining instalment that would bring the balance to 0. */
  level: Range | null
  /** The monthly instalment multiplied by the threshold, and whether the balance exceeds it. */
  warning: { multiple: number; limitEur: number; exceeded: boolean }
  supplier: {
    estimatedWh: number
    /** The estimate spread evenly over the days, for the elapsed ones. */
    proratedWh: number
  }
  /** The year after the true-up. */
  next: (DateRange & { eur: Range; instalments: number; instalmentEur: Range }) | null
  /** Running totals at the end of each date. */
  series: {
    date: string
    /** Known cost. Null for days to come, and when a price is missing. */
    actualEur: number | null
    /** From the last elapsed day on. */
    projectedEur: Range | null
  }[]
}

/** What to read: the period so far, and the recent history. One range when they touch. */
export function billingRanges(plan: BillingPlan, today: string): DateRange[] {
  const endExclusive = addDays(today, 1)
  const recent = { start: addDays(today, -HISTORY_DAYS), endExclusive }
  if (plan.periodStart >= recent.start) return [recent]
  if (plan.trueUpDate >= recent.start) return [{ start: plan.periodStart, endExclusive }]
  return [{ start: plan.periodStart, endExclusive: plan.trueUpDate }, recent]
}

/** Known days that stand for others. */
type Sample = { record: DayRecord; wh: number; weight: number }
type Pool = {
  samples: Sample[]
  /** Average energy of a day, weights included. */
  wh: number
  prices: Map<Tariff | null, PoolPrice | null>
}
/** Price and share between bands of one Wh, from the same days. */
type PoolPrice = { eur: number; buckets: BucketTotals; splitEstimated: boolean }

function poolOf(samples: Sample[]): Pool | null {
  if (samples.length < MIN_BASIS_DAYS) return null
  const wh = samples.reduce((sum, { wh, weight }) => sum + wh * weight, 0) / samples.length
  return { samples, wh, prices: new Map() }
}

/**
 * Prices the days of a pool with another tariff. Their own split between bands is kept, and so are
 * their Tempo colours: those of the days to come are unknown. Null when too few have a price.
 */
function priceOf(pool: Pool, tariff: Tariff | null, colors: History['pricing']['colors']) {
  let price = pool.prices.get(tariff)
  if (price !== undefined) return price
  let days = 0
  let wh = 0
  let eur = 0
  let splitEstimated = false
  const buckets: BucketTotals = {}
  for (const { record, weight } of pool.samples) {
    const cost = costRecord(record, tariff, colors)
    if (cost.energyEur === null) continue
    days++
    wh += cost.wh! * weight
    eur += cost.energyEur * weight
    if (cost.splitEstimated) splitEstimated = true
    for (const bucket in cost.buckets) add(buckets, bucket as Bucket, cost.buckets, weight)
  }
  price = null
  if (days >= MIN_BASIS_DAYS) {
    const scaled: BucketTotals = {}
    if (wh > 0) for (const bucket in buckets) add(scaled, bucket as Bucket, buckets, 1 / wh)
    price = { eur: wh > 0 ? eur / wh : 0, buckets: scaled, splitEstimated }
  }
  pool.prices.set(tariff, price)
  return price
}

function add(into: BucketTotals, bucket: Bucket, from: BucketTotals, factor: number) {
  const sum = (into[bucket] ??= { wh: 0, eur: 0 })
  sum.wh += from[bucket]!.wh * factor
  sum.eur += from[bucket]!.eur * factor
}

/** The last weeks compared with the same ones a year earlier. Null when too few can be. */
function yearlyTrend(today: string, days: History['days'], since: string | null): number | null {
  let count = 0
  let now = 0
  let before = 0
  for (const date of eachDate(addDays(today, -TREND_DAYS), today)) {
    const prior = addDays(date, SAME_WEEKDAY)
    if (since !== null && prior < since) continue
    const [a, b] = [dayEnergy(days.get(date)), dayEnergy(days.get(prior))]
    if (!a.whole || !b.whole) continue
    count++
    now += a.wh!
    before += b.wh!
  }
  if (count < MIN_TREND_DAYS || before <= 0) return null
  // Two months say as much about the weather as about habits: only half of the gap is kept.
  return Math.sqrt(Math.min(2, Math.max(0.5, now / before)))
}

type Estimate = {
  wh: Range
  /** Null without a price. */
  eur: Range | null
  /** Splits `wh.value` between bands. */
  price: PoolPrice | null
}

/** Estimates the days that are not known, and says what the estimate rests on. */
function buildModel(plan: BillingPlan, today: string, history: History) {
  const { days, pricing } = history
  const sample = (date: string, weight = 1): Sample[] => {
    const record = days.get(date)
    const { wh, whole } = dayEnergy(record)
    return whole ? [{ record: record!, wh: wh!, weight }] : []
  }
  const window = { start: addDays(today, -HISTORY_DAYS), endExclusive: today }
  const detected = detectChange(days, window)
  const since = plan.usageSince ?? detected?.date ?? null

  const yearStart = addDays(today, -YEAR_DAYS)
  const months = new Map<string, Pool>()
  let trend: number | null = null
  // After a change, the year holds two levels: the older one would lower the new one.
  if (since === null || since <= yearStart) {
    trend = yearlyTrend(today, days, since)
    const trendFrom = addDays(today, -TREND_DAYS)
    const byMonth = new Map<string, Sample[]>()
    for (const date of eachDate(yearStart, today)) {
      const month = date.slice(5, 7)
      // The last weeks are already on the current level.
      const found = sample(date, date < trendFrom ? (trend ?? 1) : 1)
      const samples = byMonth.get(month)
      if (samples) samples.push(...found)
      else byMonth.set(month, found)
    }
    for (const [month, samples] of byMonth) {
      if (samples.length >= MIN_MONTH_DAYS) months.set(month, poolOf(samples)!)
    }
  }
  const seasonal = months.size === 12

  const windowStart = addDays(today, -FORECAST_WINDOW_DAYS)
  const recentSamples = eachDate(
    since !== null && since > windowStart ? since : windowStart,
    today,
  ).flatMap((date) => sample(date))
  const recent = poolOf(recentSamples)
  const basis = seasonal ? 'seasonal' : recent ? 'recent' : null
  const basisSamples = seasonal
    ? [...months.values()].flatMap(({ samples }) => samples)
    : basis
      ? recentSamples
      : []
  const basisDates = basisSamples.map(({ record }) => record.date).sort()

  const ahead = (date: string) => (seasonal ? months.get(date.slice(5, 7))! : recent)
  const isBefore = (date: string) => since !== null && date < since
  const local = new Map<string, Pool | null>()
  let older: Pool | null | undefined
  /** Days around a gap describe it better than today's, on the same side of a change. */
  function behind(date: string): Pool | null {
    const before = isBefore(date)
    const month = date.slice(0, 7)
    const key = month + before
    let pool = local.get(key)
    if (pool === undefined) {
      const around = eachDate(month + '-01', month + '-32').filter((one) => isBefore(one) === before)
      pool = poolOf(around.flatMap((one) => sample(one)))
      if (!pool && before) {
        older ??= poolOf([...days.keys()].filter(isBefore).flatMap((one) => sample(one)))
        pool = older
      }
      local.set(key, pool)
    }
    return pool
  }

  function margin(distance: number) {
    if (seasonal) return BASE_MARGIN + Math.abs((trend ?? 1) - 1)
    return BASE_MARGIN + SEASON_MARGIN * Math.min(1, Math.abs(distance) / SEASON_REACH_DAYS)
  }

  /**
   * `distance`: days from today. `known`: what is known of an elapsed day, which is never lowered.
   * Runs for every day of two years: the split between bands is left to the caller.
   */
  function estimate(date: string, distance: number, known?: DayCost): Estimate | null {
    const elapsed = known !== undefined
    const nearby = elapsed ? behind(date) : null
    const pool = nearby ?? ahead(date)
    if (!pool) return null
    const tariff = tariffAt(pricing.tariffs, date)
    const whole = known?.status === 'measured' || known?.status === 'estimated'
    const knownWh = known?.wh ?? 0
    const wh = whole ? knownWh : Math.max(knownWh, pool.wh)
    const price = tariff && priceOf(pool, tariff, pricing.colors)
    // Nothing tells what an unread day before the change was like: it may have been empty.
    const blind = elapsed && !nearby && isBefore(date)
    const spread = margin(distance)
    const lowFactor = blind ? 0 : 1 - spread
    const whRange = whole
      ? { low: wh, value: wh, high: wh }
      : { low: Math.max(knownWh, wh * lowFactor), value: wh, high: wh * (1 + spread) }

    let eur: Range | null = null
    // Some usage cannot be priced by days that used nothing.
    if (price && (price.eur > 0 || pool.wh > 0 || wh === 0)) {
      const knownEur = known?.energyEur ?? 0
      const value = Math.max(knownEur, price.eur * wh)
      eur = {
        low: Math.max(knownEur, value * lowFactor),
        value,
        high: value * (1 + spread),
      }
    }
    return { wh: whRange, eur, price: eur && price }
  }

  return {
    estimate,
    usage: {
      source: plan.usageSince !== null ? 'manual' : detected ? 'detected' : null,
      since,
      detected,
      basis,
      basisDays: basisDates.length,
      basisStart: basisDates[0] ?? null,
      basisEnd: basisDates.at(-1) ?? null,
      recentDays: recentSamples.length,
      trend: seasonal ? trend : null,
    } satisfies BillingForecast['usage'],
  }
}

const zero = (): Range => ({ low: 0, value: 0, high: 0 })
function accumulate(sum: Range, by: Range | number) {
  const { low, value, high } = typeof by === 'number' ? { low: by, value: by, high: by } : by
  sum.low += low
  sum.value += value
  sum.high += high
}
const map = (range: Range, change: (value: number) => number): Range => ({
  low: change(range.low),
  value: change(range.value),
  high: change(range.high),
})

/**
 * Compares the cost of a billing period with its instalments. Known days keep their cost, priced
 * as everywhere else with the tariff of their date. What is unknown, before or after today, is
 * estimated from a full year of habits when there is one, else from recent usage.
 */
export function forecastBilling(plan: BillingPlan, today: string, history: History): BillingForecast {
  const period = { start: plan.periodStart, endExclusive: plan.trueUpDate }
  const { tariffs } = history.pricing
  const phase = today < period.start ? 'upcoming' : today < period.endExclusive ? 'active' : 'ended'
  const elapsed = elapsedRange(period, today, history.days)
  const known = costDays(elapsed, history)
  const { totalWh, buckets, cost, completeness } = sumDays(period, known, phase !== 'ended')
  const periodDays = daysBetween(period.start, period.endExclusive)
  const payments = sumPayments(plan, today)
  const model = buildModel(plan, today, history)

  const series: BillingForecast['series'] = []
  const wh = zero()
  const eur = zero()
  const projected: BucketTotals = {}
  let toDateWh = 0
  let energyEur = 0
  let subscriptionEur = 0
  let filledDays = 0
  let splitEstimated = false
  let missing: BillingForecast['missing'] = null
  let energyKnown = true
  let actual = 0
  /** Estimated energy by the prices that split it. There are few of them. */
  const shares = new Map<PoolPrice, number>()
  const offset = daysBetween(today, period.start)
  const noTariff = () => (missing = missing === 'history' ? missing : 'tariff')

  eachDate(period.start, period.endExclusive).forEach((date, i) => {
    const day = known[i] as DayCost | undefined
    const fee = day ? day.subscriptionEur : dailySubscription(tariffAt(tariffs, date), date)
    const whole = day?.status === 'measured' || day?.status === 'estimated'
    if (fee === null) noTariff()
    else {
      accumulate(eur, fee)
      subscriptionEur += fee
    }
    if (whole && day.energyEur !== null) {
      accumulate(wh, day.wh!)
      accumulate(eur, day.energyEur)
      energyEur += day.energyEur
      if (day.splitEstimated) splitEstimated = true
      for (const bucket in day.buckets) add(projected, bucket as Bucket, day.buckets, 1)
    } else {
      if (day) filledDays++
      const guess = model.estimate(date, offset + i, day)
      if (guess) {
        accumulate(wh, guess.wh)
        if (guess.price) shares.set(guess.price, (shares.get(guess.price) ?? 0) + guess.wh.value)
      } else if (whole) accumulate(wh, day.wh!)
      else {
        energyKnown = false
        missing = 'history'
      }
      if (guess?.eur) {
        accumulate(eur, guess.eur)
        energyEur += guess.eur.value
      } else if (fee !== null) missing ??= guess ? 'price' : 'history'
    }
    if (day) {
      actual += (day.energyEur ?? 0) + (fee ?? 0)
      toDateWh = wh.value
    }

    const lastElapsed = i === known.length - 1
    const last = i === periodDays - 1
    const monthEnd = addDays(date, 1).endsWith('-01')
    if (i % SERIES_STEP === SERIES_STEP - 1 || monthEnd || lastElapsed || last || i === 0)
      series.push({
        date,
        actualEur: day && cost.totalEur !== null ? actual : null,
        projectedEur: i >= known.length - 1 ? { ...eur } : null,
      })
  })
  for (const [price, energy] of shares) {
    if (price.splitEstimated) splitEstimated = true
    for (const bucket in price.buckets) add(projected, bucket as Bucket, price.buckets, energy)
  }
  if (missing) for (const point of series) point.projectedEur = null

  const total = missing ? null : eur
  const paid = payments.paidEur + payments.scheduledEur
  const balance = total && map(total, (value) => value - paid)
  const { scheduledCount } = payments
  const limitEur = plan.warningMultiple * payments.current.amountEur
  const lastTariff = tariffAt(tariffs, lastDay(plan))
  return {
    today,
    estimate: true,
    phase,
    lastDay: lastDay(plan),
    periodDays,
    elapsedDays: known.length,
    toDate: { totalWh, buckets, cost, completeness },
    payments,
    usage: model.usage,
    tariff: {
      from: tariffs[0]?.validFrom ?? null,
      last: lastTariff?.validFrom ?? null,
      changes: tariffs
        .filter(({ validFrom }) => validFrom > today && validFrom < period.endExclusive)
        .map(({ validFrom }) => validFrom),
    },
    missing,
    projection: energyKnown
      ? {
          wh,
          toDateWh,
          eur: total,
          energyEur: total && energyEur,
          subscriptionEur: total && subscriptionEur,
          buckets: projected,
          filledDays,
          futureDays: periodDays - known.length,
          splitEstimated,
        }
      : null,
    balance,
    level:
      total && scheduledCount > 0
        ? map(total, (value) => Math.max(0, (value - payments.paidEur) / scheduledCount))
        : null,
    warning: {
      multiple: plan.warningMultiple,
      limitEur,
      exceeded: phase !== 'ended' && balance !== null && balance.value > limitEur,
    },
    supplier: {
      estimatedWh: plan.estimatedKwh * 1000,
      proratedWh: (plan.estimatedKwh * 1000 * known.length) / periodDays,
    },
    next: nextYear(plan, periodDays, model, today, history),
    series,
  }
}

/** The cost of the year after the true-up, spread over as many instalments as this year. */
function nextYear(
  plan: BillingPlan,
  periodDays: number,
  model: ReturnType<typeof buildModel>,
  today: string,
  history: History,
): BillingForecast['next'] {
  const range = nextPeriod(plan)
  const eur = zero()
  // The days of a month cost the same until the tariff changes, but for a margin that grows
  // steadily: the middle day stands for them. This is 13 estimates instead of 365.
  const { tariffs } = history.pricing
  let start = range.start
  while (start < range.endExclusive) {
    const ends = [addMonths(start.slice(0, 8) + '01', 1), range.endExclusive]
    for (const { validFrom } of tariffs) if (validFrom > start) ends.push(validFrom)
    const end = ends.reduce((a, b) => (a < b ? a : b))
    const length = daysBetween(start, end)
    const fee = dailySubscription(tariffAt(tariffs, start), start)
    const guess = model.estimate(start, daysBetween(today, start) + (length - 1) / 2)
    if (fee === null || !guess?.eur) return null
    accumulate(eur, fee * length)
    accumulate(
      eur,
      map(guess.eur, (value) => value * length),
    )
    start = end
  }
  const instalments = Math.max(1, Math.round((plan.instalments.length * YEAR_DAYS) / periodDays))
  return { ...range, eur, instalments, instalmentEur: map(eur, (value) => value / instalments) }
}
