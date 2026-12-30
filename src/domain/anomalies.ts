import { dayEnergy } from './cost'
import { addDays, eachDate } from './dates'
import { powerPeak, type DateRange, type History, type PowerPeak } from './periods'
import { median } from './stats'

export const BASELINE_DAYS = 28
const MIN_BASELINE_DAYS = 10
/** Usual cut-off for a robust z-score. */
const SCORE_LIMIT = 3.5
/** Makes the median absolute deviation comparable with a standard deviation. */
const MAD_TO_SIGMA = 1.4826
/** A very regular home would otherwise raise an alert for a few Wh. */
const MIN_SIGMA_SHARE = 0.05

const NEAR_LIMIT = 0.9

export type EnergyAnomaly = {
  date: string
  wh: number
  /** Median of the known days among the 28 before. */
  baselineWh: number
  /** Distance to the baseline, in robust standard deviations. */
  score: number
  direction: 'high' | 'low'
}

export type PowerWarning = PowerPeak & { level: 'near' | 'over' }

export type Anomalies = DateRange & {
  energy: EnergyAnomaly[]
  power: PowerWarning[]
  /**
   * Days that could be judged: their energy and enough of the days before are known, or both
   * their highest power and the subscribed one. Without them, no alert means nothing.
   */
  checkedDays: { energy: number; power: number }
}

/**
 * Compares a day with the days before it. Uses the median and its absolute deviation,
 * which one unusual day in the baseline does not move, unlike a mean.
 */
export function scoreDay(wh: number, baseline: number[]): { baselineWh: number; score: number } | null {
  if (baseline.length < MIN_BASELINE_DAYS) return null
  const baselineWh = median(baseline)!
  const mad = median(baseline.map((value) => Math.abs(value - baselineWh)))!
  const sigma = Math.max(mad * MAD_TO_SIGMA, baselineWh * MIN_SIGMA_SHARE)
  return sigma === 0 ? null : { baselineWh, score: (wh - baselineWh) / sigma }
}

export function powerWarning(peak: PowerPeak): PowerWarning | null {
  if (peak.ratio === null || peak.ratio < NEAR_LIMIT) return null
  return { ...peak, level: peak.ratio > 1 ? 'over' : 'near' }
}

/** Partial and missing days are neither judged nor used as a baseline. */
export function findAnomalies(range: DateRange, history: History): Anomalies {
  const known = new Map<string, number>()
  for (const [date, record] of history.days) {
    const { wh, whole } = dayEnergy(record)
    if (whole) known.set(date, wh!)
  }

  const checkedDays = { energy: 0, power: 0 }
  const energy: EnergyAnomaly[] = []
  for (const date of eachDate(range.start, range.endExclusive)) {
    const wh = known.get(date)
    if (wh === undefined) continue
    const baseline = eachDate(addDays(date, -BASELINE_DAYS), date).flatMap((day) => known.get(day) ?? [])
    const result = scoreDay(wh, baseline)
    if (result) checkedDays.energy++
    if (result && Math.abs(result.score) > SCORE_LIMIT) {
      energy.push({ date, wh, ...result, direction: result.score > 0 ? 'high' : 'low' })
    }
  }

  const power: PowerWarning[] = []
  for (const record of history.power.values()) {
    if (record.date < range.start || record.date >= range.endExclusive) continue
    const peak = powerPeak(record, history.pricing)
    if (peak.ratio !== null) checkedDays.power++
    const warning = powerWarning(peak)
    if (warning) power.push(warning)
  }
  return { ...range, energy, power, checkedDays }
}
