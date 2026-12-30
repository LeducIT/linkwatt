import {
  costDay,
  dayEnergy,
  type BucketTotals,
  type DayCost,
  type DayRecord,
  type Pricing,
} from './cost'
import {
  addDays,
  addMonths,
  daysBetween,
  eachDate,
  isoWeek,
  startOfMonth,
  startOfWeek,
  startOfYear,
} from './dates'
import { median } from './stats'
import { tariffAt, type Bucket } from './tariff'

export const periodKinds = ['day', 'week', 'month', 'year'] as const
export type PeriodKind = (typeof periodKinds)[number]
export type DateRange = { start: string; endExclusive: string }

export type PowerRecord = { date: string; va: number; at: string }

/** Everything the aggregates read. A year is about 365 records, never intervals. */
export type History = {
  days: ReadonlyMap<string, DayRecord>
  power: ReadonlyMap<string, PowerRecord>
  pricing: Pricing
}

/** The calendar period that contains a Paris date. Weeks start on Monday. */
export function periodRange(kind: PeriodKind, date: string): DateRange {
  switch (kind) {
    case 'day':
      return { start: date, endExclusive: addDays(date, 1) }
    case 'week': {
      const start = startOfWeek(date)
      return { start, endExclusive: addDays(start, 7) }
    }
    case 'month': {
      const start = startOfMonth(date)
      return { start, endExclusive: addMonths(start, 1) }
    }
    case 'year': {
      const start = startOfYear(date)
      return { start, endExclusive: addMonths(start, 12) }
    }
  }
}

export function periodLabel(kind: PeriodKind, date: string): string {
  if (kind === 'day') return date
  if (kind === 'week') return isoWeek(date)
  return date.slice(0, kind === 'month' ? 7 : 4)
}

/**
 * The days a period can be judged on. Enedis publishes a day the next morning, so today
 * only counts once it has data. Days to come never count as missing.
 */
export function elapsedRange(range: DateRange, today: string, days: History['days']): DateRange {
  const last = dayEnergy(days.get(today)).wh === null ? today : addDays(today, 1)
  const end = range.endExclusive < last ? range.endExclusive : last
  return { start: range.start, endExclusive: end < range.start ? range.start : end }
}

/** The preceding period, cut after as many days as have elapsed when this one is in progress. */
export function previousRange(kind: PeriodKind, range: DateRange, elapsed: DateRange): DateRange {
  const start =
    kind === 'day' || kind === 'week'
      ? addDays(range.start, kind === 'day' ? -1 : -7)
      : addMonths(range.start, kind === 'month' ? -1 : -12)
  if (elapsed.endExclusive === range.endExclusive) return { start, endExclusive: range.start }
  const length = daysBetween(elapsed.start, elapsed.endExclusive)
  // A year is cut on the calendar, after the last elapsed day rather than on the day that
  // follows it: a year before 29 February is 28 February, which would then be left out.
  const cut =
    kind === 'year' && length > 0
      ? addDays(addMonths(addDays(elapsed.endExclusive, -1), -12), 1)
      : addDays(start, length)
  return { start, endExclusive: cut < range.start ? cut : range.start }
}

export type Completeness = {
  /** Every day has all of its energy, and all of it has a price. Always false in progress. */
  complete: boolean
  /** Some days only have a daily total: their peak and off-peak split is an estimate. */
  splitEstimated: boolean
  splitEstimatedDays: number
  elapsedDays: number
  measuredDays: number
  estimatedDays: number
  /** Days whose energy is a lower bound. */
  partialDays: number
  missingDays: number
  /** Days whose load curve covers all of the day, then only a part of it. */
  detailedDays: number
  partlyDetailedDays: number
  /** Days whose energy is entirely known, without any load curve. */
  dailyOnlyDays: number
  /** Days whose load curve has not been summed up yet. */
  staleDays: number
  /** Days without a tariff, whether or not their energy is known. */
  noTariffDays: number
  /** Days with a tariff whose Tempo colour, or one of the prices, is missing. */
  noColorDays: number
  noPriceDays: number
}

export type CostTotals = {
  /** Null as soon as some known energy has no price. See `pricedEnergyEur`. */
  energyEur: number | null
  subscriptionEur: number | null
  totalEur: number | null
  /** Some elapsed days are partial or missing, so the real amounts are higher. */
  lowerBound: boolean
  /** Cost of the energy that has a price. It leaves `unpricedWh` out. */
  pricedEnergyEur: number
  unpricedWh: number
}

export type Totals = DateRange & {
  totalWh: number | null
  /** Mean of the days whose energy is entirely known. */
  avgDailyWh: number | null
  buckets: BucketTotals
  cost: CostTotals
  completeness: Completeness
}

/** All the energy of the day is known, whether or not its curve is. */
const isWhole = ({ status }: DayCost) => status === 'measured' || status === 'estimated'

/** Adds up days. `inProgress` tells that more days will come. */
export function sumDays(range: DateRange, days: DayCost[], inProgress: boolean): Totals {
  const counts = { measured: 0, estimated: 0, partial: 0, missing: 0 }
  const detail = { whole: 0, partial: 0, none: 0, stale: 0 }
  const unpriced = { color: 0, price: 0 }
  let dailyOnlyDays = 0
  let splitEstimatedDays = 0
  let noTariffDays = 0
  const buckets: BucketTotals = {}
  let totalWh = 0
  let wholeWh = 0
  let unpricedWh = 0
  let pricedEnergyEur = 0
  let priced = false
  let subscriptionEur: number | null = days.length > 0 ? 0 : null

  for (const day of days) {
    counts[day.status]++
    detail[day.detail]++
    if (day.splitEstimated) splitEstimatedDays++
    if (day.unpriced) unpriced[day.unpriced]++
    if (day.subscriptionEur === null) noTariffDays++
    totalWh += day.wh ?? 0
    if (isWhole(day)) {
      wholeWh += day.wh ?? 0
      if (day.detail === 'none') dailyOnlyDays++
    }
    unpricedWh += day.unpricedWh
    if (day.energyEur !== null) priced = true
    for (const bucket in day.buckets) {
      const { wh, eur } = day.buckets[bucket as Bucket]!
      const sum = (buckets[bucket as Bucket] ??= { wh: 0, eur: 0 })
      sum.wh += wh
      sum.eur += eur
      pricedEnergyEur += eur
    }
    subscriptionEur =
      subscriptionEur === null || day.subscriptionEur === null
        ? null
        : subscriptionEur + day.subscriptionEur
  }

  const wholeDays = counts.measured + counts.estimated
  const known = wholeDays + counts.partial > 0
  const lowerBound = counts.partial + counts.missing > 0
  // Days without energy nor price add nothing to a sum, but alone they do not make it 0.
  const energyEur = priced && unpricedWh === 0 ? pricedEnergyEur : null
  return {
    ...range,
    totalWh: known ? totalWh : null,
    avgDailyWh: wholeDays > 0 ? wholeWh / wholeDays : null,
    buckets,
    cost: {
      energyEur,
      subscriptionEur,
      totalEur: energyEur === null || subscriptionEur === null ? null : energyEur + subscriptionEur,
      lowerBound,
      pricedEnergyEur,
      unpricedWh,
    },
    completeness: {
      complete: !inProgress && known && !lowerBound && energyEur !== null && subscriptionEur !== null,
      splitEstimated: splitEstimatedDays > 0,
      splitEstimatedDays,
      elapsedDays: days.length,
      measuredDays: counts.measured,
      estimatedDays: counts.estimated,
      partialDays: counts.partial,
      missingDays: counts.missing,
      detailedDays: detail.whole,
      partlyDetailedDays: detail.partial,
      dailyOnlyDays,
      staleDays: detail.stale,
      noTariffDays,
      noColorDays: unpriced.color,
      noPriceDays: unpriced.price,
    },
  }
}

export type PowerPeak = PowerRecord & {
  subscribedKva: number | null
  /** Peak over subscribed power. Above 1, the meter may trip. */
  ratio: number | null
}

export function powerPeak(record: PowerRecord, pricing: Pricing): PowerPeak {
  const subscribedKva = tariffAt(pricing.tariffs, record.date)?.subscribedKva ?? null
  return {
    ...record,
    subscribedKva,
    ratio: subscribedKva === null ? null : record.va / (subscribedKva * 1000),
  }
}

function maxPower(days: DayCost[], history: History): Pick<Aggregate, 'maxPower' | 'maxPowerDays'> {
  let peak: PowerRecord | undefined
  let maxPowerDays = 0
  for (const { date } of days) {
    const record = history.power.get(date)
    if (!record) continue
    maxPowerDays++
    if (!peak || record.va > peak.va) peak = record
  }
  return { maxPower: peak ? powerPeak(peak, history.pricing) : null, maxPowerDays }
}

function baseload(days: DayCost[], history: History): Pick<Aggregate, 'baseloadW' | 'baseloadNights'> {
  const watts: number[] = []
  for (const { date } of days) {
    const record = history.days.get(date)
    if (record && !record.stale && record.baseloadW !== null) watts.push(record.baseloadW)
  }
  return { baseloadW: median(watts), baseloadNights: watts.length }
}

export type Aggregate = Totals & {
  label: string
  /** Median of the nights. */
  baseloadW: number | null
  /** Nights with enough detailed readings to count. */
  baseloadNights: number
  maxPower: PowerPeak | null
  /** Days with a highest power. */
  maxPowerDays: number
}

/** Daily averages of two periods over the same days of each, so that missing ones do not weigh. */
export type LikeForLike = {
  days: number
  current: number
  previous: number
  /** Some of these costs rest on an estimated split. Always false for energy. */
  estimated: boolean
}

export type Comparison = {
  previous: Totals
  /** Both periods have all their days. Otherwise the differences are null. */
  comparable: boolean
  deltaWh: number | null
  deltaEur: number | null
  /** Change in average daily energy, which stays fair when lengths differ or days are missing. */
  dailyRatio: number | null
  /**
   * Stands in for a null `deltaWh` or `deltaEur`. Null when the difference exists, or when too
   * few days are complete in both periods.
   */
  likeForLike: { energy: LikeForLike | null; cost: LikeForLike | null }
}

export type PeriodSummary = Aggregate & {
  period: PeriodKind
  inProgress: boolean
  comparison: Comparison
  /** Months of a year, days otherwise. Only elapsed ones. */
  series: Aggregate[]
}

/** Fewest days that can stand for a period. */
const MIN_MATCHED_DAYS: Record<PeriodKind, number> = { day: 1, week: 3, month: 7, year: 28 }

/**
 * Pairs each day with the one at the same place in the previous period: same weekday of a week,
 * same day of a month, same date of a year. Only pairs that are known on both sides count, so a
 * winter is never compared with a summer because of a gap.
 */
function matchDays(
  kind: PeriodKind,
  current: DayCost[],
  previous: DayCost[],
  value: (day: DayCost) => number | null,
): (Omit<LikeForLike, 'estimated'> & { splitEstimated: boolean }) | null {
  const key = (day: DayCost, index: number) => (kind === 'year' ? day.date.slice(5) : index)
  const before = new Map(previous.map((day, index) => [key(day, index), day]))
  let days = 0
  let sum = 0
  let previousSum = 0
  let splitEstimated = false
  current.forEach((day, index) => {
    const other = before.get(key(day, index))
    if (!other || !isWhole(day) || !isWhole(other)) return
    const [a, b] = [value(day), value(other)]
    if (a === null || b === null) return
    days++
    sum += a
    previousSum += b
    splitEstimated ||= day.splitEstimated || other.splitEstimated
  })
  if (days < MIN_MATCHED_DAYS[kind]) return null
  return { days, current: sum / days, previous: previousSum / days, splitEstimated }
}

const dayEur = ({ energyEur, subscriptionEur }: DayCost) =>
  energyEur === null || subscriptionEur === null ? null : energyEur + subscriptionEur

function likeForLike(
  kind: PeriodKind,
  current: DayCost[],
  previous: DayCost[],
  { deltaWh, deltaEur }: Omit<Comparison, 'likeForLike'>,
): Comparison['likeForLike'] {
  const match = (value: (day: DayCost) => number | null, priced: boolean): LikeForLike | null => {
    const found = matchDays(kind, current, previous, value)
    if (!found) return null
    const { splitEstimated, ...averages } = found
    return { ...averages, estimated: priced && splitEstimated }
  }
  return {
    energy: deltaWh === null ? match((day) => day.wh, false) : null,
    cost: deltaEur === null ? match(dayEur, true) : null,
  }
}

export function compare(current: Totals, previous: Totals): Omit<Comparison, 'likeForLike'> {
  const comparable =
    current.completeness.elapsedDays > 0 &&
    previous.completeness.elapsedDays > 0 &&
    !current.cost.lowerBound &&
    !previous.cost.lowerBound
  const difference = (a: number | null, b: number | null) =>
    comparable && a !== null && b !== null ? a - b : null
  return {
    previous,
    comparable,
    deltaWh: difference(current.totalWh, previous.totalWh),
    deltaEur: difference(current.cost.totalEur, previous.cost.totalEur),
    dailyRatio:
      current.avgDailyWh === null || !previous.avgDailyWh
        ? null
        : current.avgDailyWh / previous.avgDailyWh - 1,
  }
}

/** The cost of every date of a range, in order. */
export function costDays(range: DateRange, history: History): DayCost[] {
  return eachDate(range.start, range.endExclusive).map((date) =>
    costDay(date, history.days.get(date), history.pricing),
  )
}

/** The dates `summarize()` reads, previous period included. */
export function summaryRange(kind: PeriodKind, date: string): DateRange {
  const range = periodRange(kind, date)
  return { start: previousRange(kind, range, range).start, endExclusive: range.endExclusive }
}

export function summarize(
  kind: PeriodKind,
  date: string,
  today: string,
  history: History,
): PeriodSummary {
  const range = periodRange(kind, date)
  const elapsed = elapsedRange(range, today, history.days)
  const inProgress = range.endExclusive > today
  const aggregate = (unit: PeriodKind, whole: DateRange, days: DayCost[], open: boolean): Aggregate => ({
    label: periodLabel(unit, whole.start),
    ...sumDays(whole, days, open),
    ...baseload(days, history),
    ...maxPower(days, history),
  })

  const days = costDays(elapsed, history)
  const total = aggregate(kind, range, days, inProgress)

  const unit = kind === 'year' ? 'month' : 'day'
  const length = unit === 'month' ? 7 : 10
  const groups = new Map<string, DayCost[]>()
  for (const day of days) {
    const key = day.date.slice(0, length)
    const group = groups.get(key)
    if (group) group.push(day)
    else groups.set(key, [day])
  }
  const series = [...groups.values()].map((group) => {
    const part = periodRange(unit, group[0].date)
    return aggregate(unit, part, group, part.endExclusive > today)
  })

  const previous = previousRange(kind, range, elapsed)
  const previousDays = costDays(previous, history)
  const comparison = compare(total, sumDays(previous, previousDays, false))
  return {
    period: kind,
    inProgress,
    ...total,
    comparison: { ...comparison, likeForLike: likeForLike(kind, days, previousDays, comparison) },
    series,
  }
}
