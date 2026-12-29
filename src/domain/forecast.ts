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

type Sample = { weekday: number; value: number }

/** Mean of the same weekday, or of all days while that weekday is too rare. */
function expected(samples: Sample[], weekday: number): number | null {
  const same = samples.filter((sample) => sample.weekday === weekday)
  return mean((same.length >= MIN_SAME_WEEKDAY ? same : samples).map((sample) => sample.value))
}

/**
 * Month to date, then every day whose energy or price is not fully known replaced by the
 * recent average of its weekday. Recent days are priced again with the tariff of the day
 * they stand for, so that a price change applies from its date. Tempo colours are taken
 * from the recent days, since future ones are unknown.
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
    projection: null,
  }

  const recent: DayRecord[] = []
  for (const date of eachDate(addDays(today, -FORECAST_WINDOW_DAYS), today)) {
    const record = history.days.get(date)
    if (record && dayEnergy(record).whole) recent.push(record)
  }
  if (recent.length < MIN_DAYS) return result

  const energy = recent.map((record) => ({
    weekday: isoWeekday(record.date),
    value: dayEnergy(record).wh!,
  }))
  const costs = new Map<Tariff | null, Sample[]>()
  const costsWith = (tariff: Tariff | null): Sample[] => {
    let samples = costs.get(tariff)
    if (!samples) {
      samples = recent.flatMap((record) => {
        const { energyEur } = costRecord(record, tariff, history.pricing.colors)
        return energyEur === null ? [] : [{ weekday: isoWeekday(record.date), value: energyEur }]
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
      const usualWh = expected(energy, weekday)!
      const samples = costsWith(tariff)
      const usualEur = samples.length >= MIN_DAYS ? expected(samples, weekday) : null
      if (whole) {
        // Only the price is unknown: apply the usual price of a kWh.
        dayEur = usualEur === null || usualWh === 0 ? usualEur : (usualEur * dayWh) / usualWh
      } else {
        dayWh = Math.max(dayWh, usualWh)
        dayEur = usualEur === null ? null : Math.max(dayEur ?? 0, usualEur)
      }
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
  }
  return result
}
