import { addDays, parseEnedisStamp } from './dates'

export type TempoColor = 'blue' | 'white' | 'red'
export type OffPeakWindow = { startHour: number; endHour: number }

/** Whole-hour check kept from v1. The `tariff_off_peak` table already stores minutes. */
export function isOffPeakHour(hour: number, window: OffPeakWindow): boolean {
  const start = ((window.startHour % 24) + 24) % 24
  const end = ((window.endHour % 24) + 24) % 24
  if (start === end) return false
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

/** Tempo days run from 06:00 to 06:00 the next morning, Paris time. */
export function tempoDayDate(intervalStartStamp: string): string {
  const start = parseEnedisStamp(intervalStartStamp)
  return start.hour < 6 ? addDays(start.date, -1) : start.date
}
