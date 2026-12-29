import type { DayRecord, Pricing } from '../src/domain/cost'
import { dayBounds, eachDate, minutesInDay, parisClock } from '../src/domain/dates'
import type { Interval } from '../src/domain/intervals'
import type { History, PowerRecord } from '../src/domain/periods'
import { rollupDay } from '../src/domain/rollup'
import { tariffAt, type Tariff, type TempoColor } from '../src/domain/tariff'

// Every price here is invented and round, so that expected amounts can be checked by hand.
const contract = { validFrom: '2020-01-01', subscribedKva: 9, subscriptionEurMonth: 30, offPeak: [] }

export const base: Tariff = { ...contract, kind: 'base', prices: { base: 0.2 } }
export const hphc: Tariff = {
  ...contract,
  kind: 'hphc',
  prices: { hp: 0.3, hc: 0.1 },
  offPeak: [{ start: 22 * 60, end: 6 * 60 }],
}
export const tempo: Tariff = {
  ...contract,
  kind: 'tempo',
  prices: { blue_hp: 0.2, blue_hc: 0.1, white_hp: 0.4, white_hc: 0.3, red_hp: 2, red_hc: 1 },
}

/** The intervals of a Paris day. `watts` receives the local hour, twice for a repeated one. */
export function curve(date: string, watts: (hour: number) => number, minutes = 30): Interval[] {
  const { start, end } = dayBounds(date)
  const intervals: Interval[] = []
  for (let at = start; at < end; at += minutes * 60) {
    const hour = Math.floor(parisClock(at).minute / 60)
    intervals.push({ startUtc: at, minutes, wh: (watts(hour) * minutes) / 60 })
  }
  return intervals
}

/** A stored day, rolled up from its intervals as the Worker does. */
export function record(
  date: string,
  officialWh: number | null,
  intervals: Interval[] = [],
  tariff: Tariff | null = null,
): DayRecord {
  const rolled = rollupDay(intervals, tariff)
  return {
    date,
    officialWh,
    expectedMinutes: minutesInDay(date),
    stale: false,
    ...rolled,
    curveWh: intervals.length > 0 ? rolled.curveWh : null,
  }
}

export function pricing(tariffs: Tariff[], colors: Record<string, TempoColor> = {}): Pricing {
  return { tariffs, colors: new Map(Object.entries(colors)) }
}

/** One record per date with only a daily total. Null leaves the date out. */
export function history(
  start: string,
  endExclusive: string,
  wh: (date: string) => number | null,
  tariffs: Tariff[] = [base],
  power: PowerRecord[] = [],
): History {
  const days = new Map<string, DayRecord>()
  for (const date of eachDate(start, endExclusive)) {
    const total = wh(date)
    if (total !== null) days.set(date, record(date, total, [], tariffAt(tariffs, date)))
  }
  return { days, power: new Map(power.map((row) => [row.date, row])), pricing: pricing(tariffs) }
}
