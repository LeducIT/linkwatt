import { useEffect, useState } from 'react'
import { addDays, daysBetween, eachDate, parisClock, parisToday } from '../../domain/dates'
import type { Anomalies } from '../../domain/anomalies'
import type { IntervalCost } from '../../domain/cost'
import type { DailyReading } from '../../domain/dashboard'
import type { Interval } from '../../domain/intervals'
import type { PeriodKind, PeriodSummary } from '../../domain/periods'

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

export function format(en: boolean) {
  const locale = en ? 'en-GB' : 'fr-FR'
  const missing = en ? 'n/a' : 'n.\u00a0d.'
  const number = (n: number | null | undefined, digits = 1, min = 0) =>
    n == null
      ? missing
      : n.toLocaleString(locale, { maximumFractionDigits: digits, minimumFractionDigits: min })
  function date(day: string, options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }) {
    const label = new Date(day + 'T12:00Z').toLocaleDateString(locale, {
      timeZone: 'Europe/Paris',
      ...options,
    })
    return label[0].toUpperCase() + label.slice(1)
  }
  function period(kind: PeriodKind, start: string) {
    if (kind === 'week')
      return (
        date(start) +
        ' – ' +
        date(addDays(start, 6), { day: 'numeric', month: 'short', year: 'numeric' })
      )
    if (kind === 'year') return start.slice(0, 4)
    return date(start, { day: kind === 'day' ? 'numeric' : undefined, month: 'long', year: 'numeric' })
  }
  return {
    number,
    date,
    period,
    eur: (n?: number | null) => (n == null ? missing : number(n, 2, 2) + ' €'),
    kwh: (wh?: number | null) => (wh == null ? missing : number(wh / 1000, 2) + ' kWh'),
  }
}

export function clock(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((n) => String(n).padStart(2, '0')).join(':')
}
