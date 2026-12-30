import { addDays, daysInMonth, parisClock } from './dates'
import type { Interval } from './intervals'
import type { DayCurve } from './rollup'
import {
  offPeakMinutesInDay,
  offPeakOf,
  tariffAt,
  TEMPO_DAY_START,
  TEMPO_EVENING_MINUTES,
  tempoBuckets,
  type Bucket,
  type OffPeak,
  type Tariff,
  type TempoColor,
} from './tariff'

/** A stored day: the total published by Enedis, and the rollup of its load curve. */
export type DayRecord = Omit<DayCurve, 'curveWh'> & {
  date: string
  officialWh: number | null
  curveWh: number | null
  expectedMinutes: number
  /** Intervals changed since the rollup: only `officialWh` can be trusted. */
  stale: boolean
}

/**
 * - `measured`: the total is known, and so is its split if the tariff needs one.
 * - `estimated`: the total is known, but the load curve is too incomplete to split it.
 * - `partial`: no daily total and an incomplete curve. The energy is a lower bound.
 * - `missing`: nothing is known.
 */
export type DayStatus = 'measured' | 'estimated' | 'partial' | 'missing'

/**
 * How much of a day its load curve covers, whatever is known of its total. `stale`: intervals
 * arrived since the rollup, so nothing can be said until it runs.
 */
export type DayDetail = 'whole' | 'partial' | 'none' | 'stale'

export type BucketTotals = Partial<Record<Bucket, { wh: number; eur: number }>>

export type DayCost = {
  date: string
  status: DayStatus
  detail: DayDetail
  /** Some of the energy was shared between price bands without a curve to measure it. */
  splitEstimated: boolean
  /** Why some energy has no price although a tariff applies. Without a tariff, see `subscriptionEur`. */
  unpriced: 'color' | 'price' | null
  /** Null when unknown, never 0. */
  wh: number | null
  buckets: BucketTotals
  /** Energy without a price: no tariff yet, a missing price, or an unknown Tempo colour. */
  unpricedWh: number
  /**
   * Null when some of the energy has no price, rather than a cost that leaves it out. A day
   * without energy also needs its prices: an unknown cost is never 0.
   */
  energyEur: number | null
  /** Null when no tariff applies on that date. */
  subscriptionEur: number | null
}

export type Pricing = {
  /** Sorted by `validFrom`. */
  tariffs: Tariff[]
  /** Colour of each Tempo day, keyed on the date on which it starts at 06:00. */
  colors: ReadonlyMap<string, TempoColor>
}

/** The subscription of one day: a month costs the same whatever its length. */
export function dailySubscription(tariff: Tariff | null, date: string): number | null {
  return tariff ? tariff.subscriptionEurMonth / daysInMonth(date) : null
}

/** The energy of a day, and whether it is all of it. */
export function dayEnergy(record: DayRecord | undefined): { wh: number | null; whole: boolean } {
  if (!record) return { wh: null, whole: false }
  if (record.officialWh !== null) return { wh: record.officialWh, whole: true }
  return {
    wh: record.curveWh,
    whole: !record.stale && record.curveWh !== null && record.coveredMinutes >= record.expectedMinutes,
  }
}

export function dayDetail(record: DayRecord | undefined): DayDetail {
  if (!record) return 'none'
  if (record.stale) return 'stale'
  if (record.curveWh === null || record.coveredMinutes === 0) return 'none'
  return record.coveredMinutes >= record.expectedMinutes ? 'whole' : 'partial'
}

type Part = { bucket: Bucket | null; minutes: number; knownWh: number }

/** The parts of a day that have their own price. `split` tells whether the curve measured them. */
function partsOf(
  record: DayRecord,
  tariff: Tariff | null,
  offPeak: OffPeak | null,
  split: boolean,
  colors: Pricing['colors'],
): Part[] {
  const minutes = record.expectedMinutes
  if (!tariff || !offPeak) return [{ bucket: tariff ? 'base' : null, minutes, knownWh: 0 }]
  const hpWh = split ? record.hpWh! : 0
  const hcWh = split ? record.hcWh! : 0
  const hcMinutes = offPeakMinutesInDay(offPeak, minutes)
  if (tariff.kind === 'hphc') {
    return [
      { bucket: 'hp', minutes: minutes - hcMinutes, knownWh: hpWh },
      { bucket: 'hc', minutes: hcMinutes, knownWh: hcWh },
    ]
  }
  const earlyWh = split ? record.earlyHcWh! : 0
  const color = colors.get(record.date)
  const previous = colors.get(addDays(record.date, -1))
  return [
    {
      bucket: previous ? tempoBuckets[previous].hc : null,
      minutes: hcMinutes - TEMPO_EVENING_MINUTES,
      knownWh: earlyWh,
    },
    { bucket: color ? tempoBuckets[color].hp : null, minutes: minutes - hcMinutes, knownWh: hpWh },
    {
      bucket: color ? tempoBuckets[color].hc : null,
      minutes: TEMPO_EVENING_MINUTES,
      knownWh: Math.max(0, hcWh - earlyWh),
    },
  ]
}

/**
 * Shares `totalWh` between the parts of a day. What the curve measured is kept. The rest
 * goes where energy is lacking compared with a steady use over the whole day, so that a
 * curve that only covers the night does not price the whole day off-peak.
 */
function share(totalWh: number, parts: Part[]): number[] {
  const known = parts.reduce((sum, part) => sum + part.knownWh, 0)
  // The tolerance absorbs rounding when the curve is all that is known.
  if (known >= totalWh - 1e-6) {
    return parts.map((part) => (known > 0 ? (part.knownWh * totalWh) / known : 0))
  }
  const minutes = parts.reduce((sum, part) => sum + part.minutes, 0)
  const lacking = parts.map((part) => Math.max(0, (totalWh * part.minutes) / minutes - part.knownWh))
  const lack = lacking.reduce((sum, wh) => sum + wh, 0)
  return parts.map((part, i) => part.knownWh + ((totalWh - known) * lacking[i]) / lack)
}

/**
 * Prices a stored day with a given tariff, which may not be the one of its own date.
 * A year view runs this 730 times on a cold isolate: plain loops keep it cheap.
 */
export function costRecord(
  record: DayRecord,
  tariff: Tariff | null,
  colors: Pricing['colors'],
  subscriptionEur: number | null = null,
): DayCost {
  const { date } = record
  const { wh, whole } = dayEnergy(record)
  if (wh === null) return missingDay(date, subscriptionEur, dayDetail(record))

  const offPeak = offPeakOf(tariff)
  const split =
    offPeak !== null && !record.stale && record.offPeakKey === offPeak.key && record.hpWh !== null
  const wholeCurve = split && record.coveredMinutes >= record.expectedMinutes && record.curveWh! > 0
  const parts = partsOf(record, tariff, offPeak, split, colors)
  const shares = wholeCurve ? null : share(wh, parts)

  const buckets: BucketTotals = {}
  let unpricedWh = 0
  let unpricedIdle = false
  let unpriced: DayCost['unpriced'] = null
  let energyEur = 0
  for (let i = 0; i < parts.length; i++) {
    const { bucket, knownWh, minutes } = parts[i]
    // A curve that covers the whole day is scaled to the official total.
    const amount = shares ? shares[i] : (knownWh * wh) / record.curveWh!
    const price = bucket ? tariff!.prices[bucket] : undefined
    if (bucket === null || price === undefined) {
      unpricedWh += amount
      // With no energy at all, there is no `unpricedWh` to tell that a price is missing.
      if (wh === 0 && minutes > 0) unpricedIdle = true
      if (tariff && (amount > 0 || unpricedIdle)) unpriced = bucket === null ? 'color' : 'price'
      continue
    }
    const eur = (amount / 1000) * price
    const current = buckets[bucket]
    if (current) {
      current.wh += amount
      current.eur += eur
    } else {
      buckets[bucket] = { wh: amount, eur }
    }
    energyEur += eur
  }
  const splitKnown = offPeak === null || wholeCurve || wh === 0
  return {
    date,
    status: !whole ? 'partial' : splitKnown ? 'measured' : 'estimated',
    detail: dayDetail(record),
    // The energy of a partial day is what its curve measured, so its split is too.
    splitEstimated: !splitKnown && (whole || !split),
    unpriced,
    wh,
    buckets,
    unpricedWh,
    energyEur: unpricedWh > 0 || unpricedIdle ? null : energyEur,
    subscriptionEur,
  }
}

function missingDay(date: string, subscriptionEur: number | null, detail: DayDetail): DayCost {
  return {
    date,
    status: 'missing',
    detail,
    splitEstimated: false,
    unpriced: null,
    wh: null,
    buckets: {},
    unpricedWh: 0,
    energyEur: null,
    subscriptionEur,
  }
}

/** Cost of one Paris day. Without a record, only the subscription is known. */
export function costDay(date: string, record: DayRecord | undefined, pricing: Pricing): DayCost {
  const tariff = tariffAt(pricing.tariffs, date)
  const subscriptionEur = dailySubscription(tariff, date)
  return record
    ? costRecord(record, tariff, pricing.colors, subscriptionEur)
    : missingDay(date, subscriptionEur, 'none')
}

export type IntervalCost = Interval & {
  /** Null when the tariff does not tell peak from off-peak. */
  offPeakWh: number | null
  eur: number | null
}

/** Cost of each interval as measured, without scaling to the daily total. */
export function costIntervals(intervals: Interval[], pricing: Pricing): IntervalCost[] {
  return intervals.map((interval) => {
    const { startUtc, minutes, wh } = interval
    const { date, minute } = parisClock(startUtc)
    const tariff = tariffAt(pricing.tariffs, date)
    const offPeak = offPeakOf(tariff)
    if (!tariff || !offPeak) {
      const price = tariff?.prices.base
      return { ...interval, offPeakWh: null, eur: price === undefined ? null : (wh / 1000) * price }
    }
    const offPeakWh = (wh * offPeak.within(minute, minutes)) / minutes
    const color =
      tariff.kind === 'tempo'
        ? pricing.colors.get(minute < TEMPO_DAY_START ? addDays(date, -1) : date)
        : undefined
    const buckets =
      tariff.kind === 'hphc' ? ({ hp: 'hp', hc: 'hc' } as const) : color && tempoBuckets[color]
    let eur: number | null = null
    if (buckets) {
      const hp = wh > offPeakWh ? tariff.prices[buckets.hp] : 0
      const hc = offPeakWh > 0 ? tariff.prices[buckets.hc] : 0
      if (hp !== undefined && hc !== undefined) {
        eur = ((wh - offPeakWh) * hp + offPeakWh * hc) / 1000
      }
    }
    return { ...interval, offPeakWh, eur }
  })
}
