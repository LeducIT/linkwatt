import { costRecord, dailySubscription, dayEnergy, type DayRecord } from './cost'
import { addDays, eachDate, isoWeekday } from './dates'
import {
  costDays,
  elapsedRange,
  periodLabel,
  periodRange,
  sumDays,
  type DateRange,
  type History,
  type Totals,
} from './periods'
import { mean } from './stats'
import { tariffAt, type Tariff } from './tariff'

/** Four weeks: every weekday appears four times. */
export const FORECAST_WINDOW_DAYS = 28
const MIN_DAYS = 7
const MIN_SAME_WEEKDAY = 2

export type Forecast = {
  month: string
  today: string
  /** The projection is an estimate, never a bill. */
  estimate: true
  /** What is known since the start of the month. */
  toDate: Pick<Totals, 'totalWh' | 'cost' | 'completeness'>
  /** Days known entirely among the last 28. The projection needs 7. */
  recentDays: number
  /** The whole month. Null when there are fewer than 7 recent days to learn from. */
  projection: {
    totalWh: number
    energyEur: number | null
    subscriptionEur: number | null
    totalEur: number | null
    /** Days of the month that were estimated, past ones without data included. */
    projectedDays: number
    /** Recent days the estimate rests on. */
    basedOnDays: number
    /** Some of these costs rest on an estimated peak and off-peak split. */
    splitEstimated: boolean
  } | null
}

export function forecastRange(today: string): DateRange {
  const month = periodRange('month', today)
  const window = addDays(today, -FORECAST_WINDOW_DAYS)
  return {
    start: window < month.start ? window : month.start,
    endExclusive: month.endExclusive,
  }
}

type Sample = { weekday: number; wh: number }
type PricedSample = Sample & { eur: number }

/** The samples of the same weekday, or all of them while that weekday is too rare. */
function alike<T extends Sample>(samples: T[], weekday: number): T[] {
  const same = samples.filter((sample) => sample.weekday === weekday)
  return same.length >= MIN_SAME_WEEKDAY ? same : samples
}

/**
 * Price of a Wh over recent days, their energy and cost taken from the same days. Null
 * when fewer than 7 of them have a price, or none of them used anything.
 */
function usualRate(samples: PricedSample[], weekday: number): number | null {
  if (samples.length < MIN_DAYS) return null
  let pool = alike(samples, weekday)
  if (pool.every((sample) => sample.wh === 0)) pool = samples
  const wh = pool.reduce((sum, sample) => sum + sample.wh, 0)
  return wh > 0 ? pool.reduce((sum, sample) => sum + sample.eur, 0) / wh : null
}

/**
 * Month to date, then every day whose energy or price is not fully known replaced by the
 * recent average of its weekday. Recent days are priced again with the tariff of the day
 * they stand for, so that a price change applies from its date. Tempo colours are taken
 * from the recent days, since future ones are unknown. The cost is null when some energy
 * cannot be priced that way.
 */
export function forecastMonth(today: string, history: History): Forecast {
  const month = periodRange('month', today)
  const elapsed = elapsedRange(month, today, history.days)
  const { totalWh, cost, completeness } = sumDays(month, costDays(elapsed, history), true)
  const result: Forecast = {
    month: periodLabel('month', today),
    today,
    estimate: true,
    toDate: { totalWh, cost, completeness },
    recentDays: 0,
    projection: null,
  }

  const recent: DayRecord[] = []
  for (const date of eachDate(addDays(today, -FORECAST_WINDOW_DAYS), today)) {
    const record = history.days.get(date)
    if (record && dayEnergy(record).whole) recent.push(record)
  }
  result.recentDays = recent.length
  if (recent.length < MIN_DAYS) return result

  const energy: Sample[] = recent.map((record) => ({
    weekday: isoWeekday(record.date),
    wh: dayEnergy(record).wh!,
  }))
  let splitEstimated = completeness.splitEstimated
  const costs = new Map<Tariff | null, PricedSample[]>()
  const costsWith = (tariff: Tariff | null): PricedSample[] => {
    let samples = costs.get(tariff)
    if (!samples) {
      samples = recent.flatMap((record) => {
        const cost = costRecord(record, tariff, history.pricing.colors)
        const { wh, energyEur } = cost
        if (energyEur !== null && cost.splitEstimated) splitEstimated = true
        return energyEur === null ? [] : [{ weekday: isoWeekday(record.date), wh: wh!, eur: energyEur }]
      })
      costs.set(tariff, samples)
    }
    return samples
  }

  let projectedWh = 0
  let energyEur: number | null = 0
  let subscriptionEur: number | null = 0
  let projectedDays = 0
  for (const date of eachDate(month.start, month.endExclusive)) {
    const tariff = tariffAt(history.pricing.tariffs, date)
    const record = history.days.get(date)
    const { wh, whole } = dayEnergy(record)
    let dayEur = record ? costRecord(record, tariff, history.pricing.colors).energyEur : null
    let dayWh = wh ?? 0
    if (!whole || dayEur === null) {
      projectedDays++
      const weekday = isoWeekday(date)
      const usualWh = mean(alike(energy, weekday).map((sample) => sample.wh))!
      if (!whole) dayWh = Math.max(dayWh, usualWh)
      // A day without a price of its own pays the usual one on all its energy. A partial
      // day with a price costs that much, and no less than a usual day.
      const estimatedWh = dayEur === null ? dayWh : usualWh
      const rate = usualRate(costsWith(tariff), weekday)
      const estimate = estimatedWh === 0 ? 0 : rate === null ? null : rate * estimatedWh
      dayEur = estimate === null ? null : Math.max(dayEur ?? 0, estimate)
    }
    projectedWh += dayWh
    energyEur = energyEur === null || dayEur === null ? null : energyEur + dayEur
    const subscription = dailySubscription(tariff, date)
    subscriptionEur =
      subscriptionEur === null || subscription === null ? null : subscriptionEur + subscription
  }

  result.projection = {
    totalWh: projectedWh,
    energyEur,
    subscriptionEur,
    totalEur: energyEur === null || subscriptionEur === null ? null : energyEur + subscriptionEur,
    projectedDays,
    basedOnDays: recent.length,
    splitEstimated,
  }
  return result
}
