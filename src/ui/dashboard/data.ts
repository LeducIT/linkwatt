import { useEffect, useState } from 'react'
import { addDays, daysBetween, eachDate, minutesInDay, parisClock, parisToday } from '../../domain/dates'
import type { Anomalies } from '../../domain/anomalies'
import type { IntervalCost } from '../../domain/cost'
import type { DailyReading } from '../../domain/dashboard'
import type { Interval } from '../../domain/intervals'
import type { PeriodSummary, Totals } from '../../domain/periods'

export type Summary = PeriodSummary & { intervals?: IntervalCost[] }

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + url, init)
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

// Keys change when the user navigates. Never label the previous response with new dates.
// Nothing is loaded for a null key.
export function useData<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
): { data?: T; error?: boolean } {
  const [result, setResult] = useState<{ key: string; data?: T; error?: boolean }>()
  useEffect(() => {
    if (key === null) return
    const controller = new AbortController()
    load(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult({ key, data })
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ key, error: true })
      })
    return () => controller.abort()
  }, [key])
  return key !== null && result?.key === key ? result : {}
}

/** Last day the period can be judged on: today only counts once it has data. */
export function lastKnowableDay(s: Summary) {
  return addDays(s.start, Math.max(1, s.completeness.elapsedDays) - 1)
}

/**
 * What is known of a day, or of all the days of a month:
 * - `full`: all its energy, with its load curve.
 * - `total`: all its energy, but not all of its load curve.
 * - `partial`: some of its energy, so its bar is a minimum.
 * - `missing`: nothing.
 */
export type Coverage = 'full' | 'total' | 'partial' | 'missing'
export function coverageOf({ completeness: c }: Pick<Totals, 'completeness'>): Coverage {
  if (c.measuredDays + c.estimatedDays + c.partialDays === 0) return 'missing'
  if (c.partialDays + c.missingDays > 0) return 'partial'
  return c.detailedDays < c.elapsedDays ? 'total' : 'full'
}
export const knownDays = ({ completeness: c }: Pick<Totals, 'completeness'>) =>
  c.measuredDays + c.estimatedDays + c.partialDays

// The first supported ISO week starts in December 1999.
export function clampStart(date: string) {
  return date < '2000-01-01' ? '2000-01-01' : date
}

export function through(endExclusive: string) {
  const end = addDays(endExclusive, -1)
  const today = parisToday()
  return end < today ? end : today
}

export function windows(from: string, to: string, size: number) {
  const ranges = []
  for (let start = from; start <= to; start = addDays(start, size)) {
    const end = addDays(start, size - 1)
    ranges.push({ from: start, to: end > to ? to : end })
  }
  return ranges
}

export async function alerts(from: string, to: string, signal: AbortSignal) {
  const pages = await Promise.all(
    windows(clampStart(from), to, 92).map((range) =>
      api<Anomalies>(`anomalies?date=${range.to}&days=${daysBetween(range.from, range.to) + 1}`, {
        signal,
      }),
    ),
  )
  const sum = (kind: keyof Anomalies['checkedDays']) =>
    pages.reduce((days, page) => days + page.checkedDays[kind], 0)
  return {
    energy: pages.flatMap((p) => p.energy),
    power: pages.flatMap((p) => p.power),
    checkedDays: { energy: sum('energy'), power: sum('power') },
  }
}

type Feeds = { days: DailyReading; intervals: Interval }
export async function readings<K extends keyof Feeds>(
  kind: K,
  from: string,
  to: string,
  signal: AbortSignal,
) {
  const rows: Feeds[K][] = []
  for (const page of windows(from, to, kind === 'days' ? 366 : 7)) {
    const data = await api<Feeds[K][]>(`readings?kind=${kind}&from=${page.from}&to=${page.to}`, {
      signal,
    })
    rows.push(...data)
  }
  return rows
}

export function csv(rows: Interval[] | DailyReading[], kind: keyof Feeds) {
  const header = kind === 'days' ? 'date_paris,wh,whole,mean_celsius' : 'start_utc,minutes,wh'
  const lines = rows.map((row) =>
    'date' in row
      ? [row.date, row.wh, row.wh === null ? null : row.whole, row.tmean].join(',')
      : [new Date(row.startUtc * 1000).toISOString(), row.minutes, row.wh].join(','),
  )
  return [header, ...lines, ''].join('\r\n')
}

export function hourly(intervals: Interval[], from: string, to: string) {
  const grid = eachDate(from, addDays(to, 1)).map((date) => ({
    date,
    /** Energy in kWh. Null without any reading, which is not 0. */
    hours: Array<number | null>(24).fill(null),
    /** Minutes with a reading. Below `expected`, the energy is a minimum. */
    minutes: Array<number>(24).fill(0),
    /** 60, except when the clocks skip or repeat 02:00. */
    expected: Array.from({ length: 24 }, (_, hour) =>
      hour === 2 ? 60 + minutesInDay(date) - 1440 : 60,
    ),
  }))
  const byDate = new Map(grid.map((row) => [row.date, row]))
  for (const { startUtc, minutes, wh } of intervals) {
    const { date, minute } = parisClock(startUtc)
    const row = byDate.get(date)
    if (!row) continue
    const index = Math.floor(minute / 60)
    row.hours[index] = (row.hours[index] ?? 0) + wh / 1000
    row.minutes[index] += minutes
  }
  return grid
}
