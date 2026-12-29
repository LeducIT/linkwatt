import { parisClock } from './dates'
import type { Interval } from './intervals'
import { median } from './stats'
import { offPeakOf, TEMPO_DAY_START, type Tariff } from './tariff'

/** What the load curve says about one Paris day. Energy only: no price, no Tempo colour. */
export type DayCurve = {
  curveWh: number
  coveredMinutes: number
  /** Null when the tariff does not tell peak from off-peak. */
  hpWh: number | null
  hcWh: number | null
  /** Part of `hcWh` used before 06:00, which belongs to the previous Tempo day. */
  earlyHcWh: number | null
  baseloadW: number | null
  /** Off-peak ranges used, as `OffPeak.key`. */
  offPeakKey: string | null
}

const NIGHT = { start: 60, end: 300 }
/** Half of the usual 01:00 to 05:00 window. */
const MIN_NIGHT_MINUTES = 120

/**
 * Sums up the intervals of one Paris day. An interval that straddles the edge of an
 * off-peak range is shared in proportion to its minutes.
 */
export function rollupDay(intervals: Interval[], tariff: Tariff | null): DayCurve {
  const offPeak = offPeakOf(tariff)
  let curveWh = 0
  let coveredMinutes = 0
  let hcWh = 0
  let earlyHcWh = 0
  let nightMinutes = 0
  const nightWatts: number[] = []

  for (const { startUtc, minutes, wh } of intervals) {
    const { minute } = parisClock(startUtc)
    curveWh += wh
    coveredMinutes += minutes
    if (offPeak) {
      const hc = (wh * offPeak.within(minute, minutes)) / minutes
      hcWh += hc
      if (minute < TEMPO_DAY_START) earlyHcWh += hc
    }
    if (minute >= NIGHT.start && minute < NIGHT.end) {
      nightMinutes += minutes
      nightWatts.push((wh * 60) / minutes)
    }
  }

  return {
    curveWh,
    coveredMinutes,
    hpWh: offPeak ? Math.max(0, curveWh - hcWh) : null,
    hcWh: offPeak ? hcWh : null,
    earlyHcWh: offPeak ? earlyHcWh : null,
    // The median ignores a water heater or a car that charges for part of the night.
    baseloadW: nightMinutes >= MIN_NIGHT_MINUTES ? median(nightWatts) : null,
    offPeakKey: offPeak?.key ?? null,
  }
}
