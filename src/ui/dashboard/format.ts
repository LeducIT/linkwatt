// Every date and time shown by the private dashboard is formatted here. French is the default.
// English is the in-app option: `en-GB`, so it keeps the 24-hour clock and day-first dates.
// Native date and time inputs follow the browser locale instead, so their text is not shown.
import { addDays, isValidIsoDate } from '../../domain/dates'
import type { PeriodKind } from '../../domain/periods'

const timeZone = 'Europe/Paris'
// Noon UTC is the same calendar day in Paris all year, clock changes included.
const noon = (day: string) => new Date(day + 'T12:00Z')

const plainCents = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

/** Rounds an amount to cents the same way `eur` displays it. */
export function roundEur(value: number): number {
  return Number.isFinite(value) ? Number(plainCents.format(value)) : value
}

const numeric = new Intl.DateTimeFormat('fr-FR', {
  timeZone,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})

/** `2026-12-29` as `29/12/2026`, the same in both languages. */
export function numericDate(day: string) {
  return day ? numeric.format(noon(day)) : ''
}

/** A typed `29/12/2026` (or `29122026`) as `2026-12-29`, or null when it is not a date. */
export function parseDate(text: string): string | null {
  const match = /^(?:(\d{1,2})[/.-](\d{1,2})[/.-]|(\d{2})(\d{2}))(\d{4})$/.exec(text.trim())
  if (!match) return null
  const [, day = match[3], month = match[4]] = match
  const iso = `${match[5]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  return isValidIsoDate(iso) ? iso : null
}

/** Minutes since midnight as `22:00`. */
export function clock(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((n) => String(n).padStart(2, '0')).join(':')
}

/** What a 24-hour time field accepts: `22:00`, `22h00`, `2200` or `8:00`. */
export const clockPattern = '([01]?[0-9]|2[0-3])[:hH]?[0-5][0-9]'
const clockExpression = new RegExp(`^(?:${clockPattern})$`)

export function parseClock(text: string): number | null {
  if (!clockExpression.test(text)) return null
  return Number(text.slice(0, -2).replace(/\D/g, '')) * 60 + Number(text.slice(-2))
}

/** Compact hour of a chart axis: `08h`. */
export function hourTick(hour: number) {
  return String(hour).padStart(2, '0') + 'h'
}

export function format(en: boolean) {
  const locale = en ? 'en-GB' : 'fr-FR'
  const missing = en ? 'n/a' : 'n.\u00a0d.'
  const instant = new Intl.DateTimeFormat(locale, {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'short',
    hourCycle: 'h23',
  })
  const number = (n: number | null | undefined, digits = 1, min = 0) =>
    n == null
      ? missing
      : n.toLocaleString(locale, { maximumFractionDigits: digits, minimumFractionDigits: min })
  function date(day: string, options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }) {
    const label = noon(day).toLocaleDateString(locale, { timeZone, ...options })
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
  /** `12 jours`, or another noun given in the singular and the plural. */
  const count = (n: number, one = en ? 'day' : 'jour', many = one + 's') =>
    // French keeps the singular for 0, English does not.
    `${number(n, 0)}\u00a0${n === 1 || (n === 0 && !en) ? one : many}`
  return {
    number,
    date,
    period,
    count,
    /** `3 mars 2026`, for sentences. */
    fullDate: (day: string) => date(day, { day: 'numeric', month: 'long', year: 'numeric' }),
    /** Minutes as `18 h` or `18 h 30`. */
    duration: (minutes: number) =>
      `${Math.floor(minutes / 60)}\u00a0h` +
      (minutes % 60 ? `\u00a0${String(minutes % 60).padStart(2, '0')}` : ''),
    /** An instant, such as `30 déc. 2026, 06:00`, in Paris time. */
    dateTime: (at: string | number | Date) => instant.format(new Date(at)),
    eur: (n?: number | null) => (n == null ? missing : number(roundEur(n), 2, 2) + ' €'),
    kwh: (wh?: number | null) => (wh == null ? missing : number(wh / 1000, 2) + ' kWh'),
  }
}
