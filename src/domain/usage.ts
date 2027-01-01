import { dayEnergy, type DayRecord } from './cost'
import { addDays, daysBetween } from './dates'
import type { DateRange } from './periods'
import { median } from './stats'

/** Days compared on each side of a possible change. */
const WINDOW = 28
/** The days before must be close, so that two seasons on each side of a gap are never compared. */
const MAX_LOOK_BACK = 42
const MIN_BEFORE = 14
/** Known days needed on the new level. A drop needs more, because it may be a holiday. */
const MIN_AFTER_RISE = 21
const MIN_AFTER_DROP = 42
/** The usual level must at least double, or halve, and by more than a small appliance. */
const MIN_RATIO = 2
const MIN_CHANGE_WH = 1000
/** Share of the days that must stay on their side: a weekend away does not end a new level. */
const MIN_SHARE_AFTER = 0.75
const MIN_SHARE_BEFORE = 0.8
/** A level already seen for this many days is a season that comes back, not a change... */
const SEEN_DAYS = 28
/** ...unless the home was nearly empty for so long that it was more than a holiday. */
const EMPTY_RATIO = 0.2
const EMPTY_DAYS = 56
const MIN_EMPTY_KNOWN = 42

/** Only a change within the last year can hide a level: older days are not used. */
export const YEAR_DAYS = 365

export type UsageChange = {
  /** First day on the new level. */
  date: string
  /** Usual energy of a day before and after it. */
  beforeWh: number
  afterWh: number
}

type Known = { date: string; day: number; wh: number }

const share = (days: Known[], test: (day: Known) => boolean) =>
  days.length === 0 ? 0 : days.reduce((count, day) => count + (test(day) ? 1 : 0), 0) / days.length

/**
 * The last sustained change in daily usage, such as moving into a home. Compares medians, which a
 * few unusual days do not move, and asks that the new level still holds today. Missing and partial
 * days are ignored: a gap is never read as low usage.
 */
export function detectChange(
  days: ReadonlyMap<string, DayRecord>,
  range: DateRange,
): UsageChange | null {
  const known: Known[] = []
  for (const [date, record] of days) {
    if (date < range.start || date >= range.endExclusive) continue
    const { wh, whole } = dayEnergy(record)
    if (whole) known.push({ date, day: daysBetween(range.start, date), wh: wh! })
  }
  const sums = [0]
  for (const { wh } of known) sums.push(sums.at(-1)! + wh)
  const average = (from: number, to: number) => (sums[to] - sums[from]) / (to - from)
  const oldest = addDays(range.endExclusive, -YEAR_DAYS)

  let best: { index: number; score: number; change: UsageChange } | null = null
  for (let i = known.length - MIN_AFTER_RISE; i >= MIN_BEFORE; i--) {
    const { date, day, wh } = known[i]
    if (date <= oldest || (best && best.index - i > WINDOW)) break
    let first = Math.max(0, i - WINDOW)
    while (day - known[first].day > MAX_LOOK_BACK) first++
    if (i - first < MIN_BEFORE) continue
    // Averages are cheap, and rule out nearly every day before any sorting.
    const quick = average(i, Math.min(known.length, i + WINDOW)) / Math.max(1, average(first, i))
    if (quick < 1.4 && quick > 1 / 1.4) continue

    const before = known.slice(first, i)
    const after = known.slice(i)
    const recent = after.slice(0, WINDOW)
    const beforeWh = median(before.map((one) => one.wh))!
    const afterWh = median(recent.map((one) => one.wh))!
    const rise = afterWh > beforeWh
    const high = Math.max(beforeWh, afterWh)
    const low = Math.min(beforeWh, afterWh)
    if (high - low < MIN_CHANGE_WH || high < MIN_RATIO * low) continue
    if (after.length < (rise ? MIN_AFTER_RISE : MIN_AFTER_DROP)) continue

    // Halfway in proportion, so that a mild season on the new level stays on its side.
    const middle = Math.sqrt(Math.max(low, high * 0.05) * high)
    const isNew = (one: { wh: number }) => (rise ? one.wh >= middle : one.wh < middle)
    if (!isNew({ wh })) continue
    if (share(after, isNew) < MIN_SHARE_AFTER || share(after.slice(-14), isNew) < 0.7) continue
    const old = 1 - share(before, isNew)
    if (old < MIN_SHARE_BEFORE) continue

    const earlier = known.slice(0, i)
    if (earlier.filter(isNew).length >= SEEN_DAYS) {
      const stretch = earlier.filter((one) => day - one.day <= EMPTY_DAYS)
      const empty =
        rise &&
        low <= EMPTY_RATIO * high &&
        stretch.length >= MIN_EMPTY_KNOWN &&
        1 - share(stretch, isNew) >= 0.9
      if (!empty) continue
    }
    const score = old + share(recent, isNew)
    if (!best || score > best.score) best = { index: i, score, change: { date, beforeWh, afterWh } }
  }
  return best?.change ?? null
}
