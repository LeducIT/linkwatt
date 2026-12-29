const PARIS = 'Europe/Paris'

export function parisParts(at: Date = new Date()): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  date: string
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: PARIS,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]))
  const year = Number(parts.year)
  const month = Number(parts.month)
  const day = Number(parts.day)
  return {
    year,
    month,
    day,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    date: `${parts.year}-${parts.month}-${parts.day}`,
  }
}

export function parisToday(at: Date = new Date()): string {
  return parisParts(at).date
}

export function addDays(isoDate: string, days: number): string {
  // Most calls stay in the month. Aggregates walk through hundreds of days, so skip `Date`.
  const day = parseDigits(isoDate, 8, 2) + days
  if (day >= 1 && day <= 28) return isoDate.slice(0, 8) + (day < 10 ? '0' + day : day)
  const [y, m, d] = isoDate.split('-').map(Number)
  const utc = Date.UTC(y, m - 1, d + days)
  const dt = new Date(utc)
  const yy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

export function compareDates(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function daysBetween(start: string, endExclusive: string): number {
  const [ys, ms, ds] = start.split('-').map(Number)
  const [ye, me, de] = endExclusive.split('-').map(Number)
  const a = Date.UTC(ys, ms - 1, ds)
  const b = Date.UTC(ye, me - 1, de)
  return Math.round((b - a) / 86_400_000)
}

export function eachDate(start: string, endExclusive: string): string[] {
  const out: string[] = []
  let cursor = start
  while (cursor < endExclusive) {
    out.push(cursor)
    cursor = addDays(cursor, 1)
  }
  return out
}

export function startOfWeek(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const utc = new Date(Date.UTC(y, m - 1, d))
  const weekday = utc.getUTCDay() // 0 Sunday
  const offset = weekday === 0 ? 6 : weekday - 1
  return addDays(isoDate, -offset)
}

/** 1 for Monday to 7 for Sunday. */
export function isoWeekday(isoDate: string): number {
  return new Date(`${isoDate}T00:00:00Z`).getUTCDay() || 7
}

/** ISO 8601 week, such as `2026-W53`. A week belongs to the year of its Thursday. */
export function isoWeek(isoDate: string): string {
  const thursday = addDays(startOfWeek(isoDate), 3)
  const week = Math.floor(daysBetween(startOfYear(thursday), thursday) / 7) + 1
  return `${thursday.slice(0, 4)}-W${String(week).padStart(2, '0')}`
}

export function startOfMonth(isoDate: string): string {
  return `${isoDate.slice(0, 7)}-01`
}

export function startOfYear(isoDate: string): string {
  return `${isoDate.slice(0, 4)}-01-01`
}

export function addMonths(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1 + months, 1))
  const yy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const last = new Date(Date.UTC(yy, dt.getUTCMonth() + 1, 0)).getUTCDate()
  const day = Math.min(d, last)
  return `${yy}-${mm}-${String(day).padStart(2, '0')}`
}

export function daysInMonth(isoDate: string): number {
  return monthLength(parseDigits(isoDate, 0, 4), parseDigits(isoDate, 5, 2))
}

/** Parse Enedis local timestamps: `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`. */
export function parseEnedisStamp(stamp: string): {
  date: string
  hour: number
  minute: number
  second: number
} {
  const date = stamp.slice(0, 10)
  if (stamp.length < 13) {
    return { date, hour: 0, minute: 0, second: 0 }
  }
  return {
    date,
    hour: Number(stamp.slice(11, 13)),
    minute: Number(stamp.slice(14, 16)),
    second: Number(stamp.slice(17, 19) || '0'),
  }
}

export function shiftStampMinutes(stamp: string, deltaMinutes: number): string {
  const { date, hour, minute, second } = parseEnedisStamp(stamp)
  let total = hour * 60 + minute + deltaMinutes
  let day = date
  while (total < 0) {
    total += 24 * 60
    day = addDays(day, -1)
  }
  while (total >= 24 * 60) {
    total -= 24 * 60
    day = addDays(day, 1)
  }
  const hh = String(Math.floor(total / 60)).padStart(2, '0')
  const mm = String(total % 60).padStart(2, '0')
  const ss = String(second).padStart(2, '0')
  return `${day} ${hh}:${mm}:${ss}`
}

export function stepMinutes(step: string | undefined, fallback = 30): number {
  if (!step) return fallback
  switch (step) {
    case 'PT30M':
      return 30
    case 'PT60M':
    case 'PT1H':
      return 60
    case 'PT15M':
      return 15
    case 'PT10M':
      return 10
    case 'PT5M':
      return 5
  }
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?$/.exec(step)
  if (!match) return fallback
  return Number(match[1] || 0) * 60 + Number(match[2] || 0) || fallback
}

const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function parseDigits(s: string, start: number, len: number): number {
  let n = 0
  for (let i = start; i < start + len; i++) {
    const c = s.charCodeAt(i) - 48
    if (c < 0 || c > 9) return -1
    n = n * 10 + c
  }
  return n
}

function monthLength(year: number, month: number): number {
  const leap = month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
  return leap ? 29 : MONTH_DAYS[month]
}

/** Fast calendar check for `YYYY-MM-DD`, without allocating `Date` objects. */
export function isValidIsoDate(date: string): boolean {
  if (date.length !== 10 || date.charCodeAt(4) !== 45 || date.charCodeAt(7) !== 45) return false
  const y = parseDigits(date, 0, 4)
  const m = parseDigits(date, 5, 2)
  const d = parseDigits(date, 8, 2)
  if (y < 0 || m < 1 || m > 12 || d < 1) return false
  return d <= monthLength(y, m)
}

/** Fast check for Enedis timestamps: `YYYY-MM-DD`, `YYYY-MM-DD HH:MM`, or `YYYY-MM-DD HH:MM:SS` (`T` allowed). */
export function isValidEnedisStamp(stamp: string): boolean {
  const len = stamp.length
  if (len !== 10 && len !== 16 && len !== 19) return false
  if (!isValidIsoDate(stamp.slice(0, 10))) return false
  if (len === 10) return true
  const sep = stamp.charCodeAt(10)
  if ((sep !== 32 && sep !== 84) || stamp.charCodeAt(13) !== 58) return false
  const hour = parseDigits(stamp, 11, 2)
  const minute = parseDigits(stamp, 14, 2)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return false
  if (len === 16) return true
  if (stamp.charCodeAt(16) !== 58) return false
  const second = parseDigits(stamp, 17, 2)
  return second >= 0 && second <= 59
}

/** 01:00 UTC on the last Sunday of a month, when every EU clock changes. */
function clockChange(year: number, month: number): number {
  const last = new Date(Date.UTC(year, month, 0, 1))
  return last.getTime() - last.getUTCDay() * 86_400_000
}

type YearBounds = { start: number; end: number; spring: number; autumn: number }
const yearBoundsCache = new Map<number, YearBounds>()

function yearBounds(year: number): YearBounds {
  let bounds = yearBoundsCache.get(year)
  if (!bounds) {
    bounds = {
      start: Date.UTC(year, 0, 1),
      end: Date.UTC(year + 1, 0, 1),
      spring: clockChange(year, 3),
      autumn: clockChange(year, 10),
    }
    yearBoundsCache.set(year, bounds)
  }
  return bounds
}

let lastYearBounds = yearBounds(2026)

/** Paris offset from UTC in minutes. Arithmetic, because Intl is too slow for thousands of points. */
export function parisOffsetMinutes(utcMs: number): 60 | 120 {
  if (utcMs < lastYearBounds.start || utcMs >= lastYearBounds.end) {
    lastYearBounds = yearBounds(new Date(utcMs).getUTCFullYear())
  }
  return utcMs >= lastYearBounds.spring && utcMs < lastYearBounds.autumn ? 120 : 60
}

/** Howard Hinnant's civil-from-date formula: days since 1970-01-01, pure integer math. */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146_097 + doe - 719_468
}

function wallUtcMs(stamp: string): number {
  const y = parseDigits(stamp, 0, 4)
  const m = parseDigits(stamp, 5, 2)
  const d = parseDigits(stamp, 8, 2)
  const dayMs = daysFromCivil(y, m, d) * 86_400_000
  if (stamp.length < 13) return dayMs
  const hour = parseDigits(stamp, 11, 2)
  const minute = parseDigits(stamp, 14, 2)
  const second = stamp.length >= 19 ? parseDigits(stamp, 17, 2) : 0
  return dayMs + (hour * 3600 + minute * 60 + second) * 1000
}

/**
 * Every UTC instant (ms) that a Paris wall-clock stamp can name, earliest first.
 * Usually one. Two in the repeated autumn hour, none inside the skipped spring hour.
 */
export function parisToUtc(stamp: string): number[] {
  const wall = wallUtcMs(stamp)
  const at120 = wall - 7_200_000
  const ok120 = parisOffsetMinutes(at120) === 120
  const at60 = wall - 3_600_000
  const ok60 = parisOffsetMinutes(at60) === 60
  if (ok120 && ok60) return [at120, at60]
  if (ok120) return [at120]
  if (ok60) return [at60]
  return []
}

/**
 * When an interval ends exactly on a Paris DST change, Enedis may stamp its end with
 * the pre-change offset (`02:00` CET in spring, `03:00` CEST in autumn). Returns that
 * transition instant (ms), or `null` for every other wall-clock stamp.
 */
export function parisTransitionEndUtc(stamp: string): number | null {
  if (stamp.length < 16) return null
  const m = parseDigits(stamp, 5, 2)
  if (m !== 3 && m !== 10) return null
  const wall = wallUtcMs(stamp)
  const at120 = wall - 7_200_000
  if (parisOffsetMinutes(at120) !== 120 && parisOffsetMinutes(at120 - 1) === 120) return at120
  const at60 = wall - 3_600_000
  if (parisOffsetMinutes(at60) !== 60 && parisOffsetMinutes(at60 - 1) === 60) return at60
  return null
}

/**
 * Fast resolution for interval-end stamps: returns the single exact UTC instant (ms)
 * for the 99.95% unambiguous case, or `-1` when the stamp is skipped, repeated, or on
 * a DST transition edge and needs `parisToUtc`/`parisTransitionEndUtc`.
 */
export function parisExactUniqueUtc(stamp: string): number {
  const wall = wallUtcMs(stamp)
  const at120 = wall - 7_200_000
  const ok120 = parisOffsetMinutes(at120) === 120
  const at60 = wall - 3_600_000
  const ok60 = parisOffsetMinutes(at60) === 60
  if (ok120 === ok60) return -1
  return ok120 ? at120 : at60
}

/** Length of a Paris calendar day: 1440, or 1380 and 1500 when the clocks change. */
export function minutesInDay(isoDate: string): number {
  const [start] = parisToUtc(isoDate)
  const [end] = parisToUtc(addDays(isoDate, 1))
  return (end - start) / 60_000
}

/** UTC bounds of a Paris calendar day, in Unix seconds, end excluded. */
export function dayBounds(isoDate: string): { start: number; end: number } {
  return { start: parisToUtc(isoDate)[0] / 1000, end: parisToUtc(addDays(isoDate, 1))[0] / 1000 }
}

let lastDay = { number: 0, date: '1970-01-01' }

/** Paris date and minutes since midnight of an instant in Unix seconds. */
export function parisClock(utcSeconds: number): { date: string; minute: number } {
  const wall = utcSeconds / 60 + parisOffsetMinutes(utcSeconds * 1000)
  const number = Math.floor(wall / 1440)
  if (number !== lastDay.number) {
    lastDay = { number, date: new Date(number * 86_400_000).toISOString().slice(0, 10) }
  }
  return { date: lastDay.date, minute: wall - number * 1440 }
}
