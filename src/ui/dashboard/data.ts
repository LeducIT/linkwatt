import { useEffect, useState } from 'react'
import { addDays, daysBetween, eachDate, parisClock, parisToday } from '../../domain/dates'
import type { Anomalies } from '../../domain/anomalies'
import type { IntervalCost } from '../../domain/cost'
import type { DailyReading } from '../../domain/dashboard'
import type { Interval } from '../../domain/intervals'
import type { PeriodSummary } from '../../domain/periods'

export type Summary = PeriodSummary & { intervals?: IntervalCost[] }

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + url, init)
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

// Keys change when the user navigates. Never label the previous response with new dates.
export function useData<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
): { data?: T; error?: boolean } {
  const [result, setResult] = useState<{ key: string; data?: T; error?: boolean }>()
  useEffect(() => {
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
  return result?.key === key ? result : {}
}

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
  return { energy: pages.flatMap((p) => p.energy), power: pages.flatMap((p) => p.power) }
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
    hours: Array<number | null>(24).fill(null),
  }))
  const byDate = new Map(grid.map((row) => [row.date, row.hours]))
  for (const { startUtc, wh } of intervals) {
    const { date, minute } = parisClock(startUtc)
    const hours = byDate.get(date)
    const index = Math.floor(minute / 60)
    if (hours) hours[index] = (hours[index] ?? 0) + wh / 1000
  }
  return grid
}
