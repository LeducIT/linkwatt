import { parisExactUniqueUtc, parisToUtc, parisTransitionEndUtc } from './dates.ts'
import { energyWh, type LoadPoint, type LoadSlot } from './parse.ts'

/** Energy used from `startUtc` (Unix seconds) for `minutes`. */
export type Interval = { startUtc: number; minutes: number; wh: number }

/**
 * Enedis stamps each point with the Paris wall-clock time at which its interval ends.
 * In the repeated autumn hour a stamp names two instants. When it appears twice, the
 * payload order decides. When it appears once, exact wall-clock instants are preferred
 * (so a single `03:00` on the autumn change maps to `03:00 CET` rather than shifting
 * back to `03:00 CEST`), and payload neighbor order disambiguates the repeated hour.
 *
 * A null reading takes its instant like any other point, so that it keeps the points
 * around it in place, and is left out of the result.
 */
export function toIntervals(points: LoadSlot[]): Interval[] {
  const n = points.length
  if (n === 0) return []

  const firstIndex = new Map<string, number>()
  const duplicates = new Map<string, number[]>()
  for (let i = 0; i < n; i++) {
    const ts = points[i].ts
    const prev = firstIndex.get(ts)
    if (prev === undefined) {
      firstIndex.set(ts, i)
    } else {
      let list = duplicates.get(ts)
      if (!list) {
        list = [prev]
        duplicates.set(ts, list)
      }
      list.push(i)
    }
  }

  const byEnd = new Map<number, LoadSlot>()
  const assignedAt = new Float64Array(n)
  assignedAt.fill(Number.NaN)
  const ambiguous: { point: LoadSlot; index: number; ends: number[] }[] = []
  /** A later point replaces an earlier one at the same instant, unless it has no reading. */
  const assign = (end: number, index: number) => {
    const point = points[index]
    const current = byEnd.get(end)
    if (point.watts !== null || current === undefined || current.watts === null) {
      byEnd.set(end, point)
    }
    assignedAt[index] = end
  }

  // First resolve stamps that appeared multiple times (e.g. repeated autumn hour).
  for (const [stamp, indices] of duplicates) {
    const exact = parisToUtc(stamp)
    const transitionEnd = parisTransitionEndUtc(stamp)
    const candidates =
      transitionEnd !== null && !exact.includes(transitionEnd)
        ? [transitionEnd, ...exact].sort((a, b) => a - b)
        : exact

    if (candidates.length > 1) {
      for (let i = 0; i < candidates.length && i < indices.length; i++) {
        assign(candidates[i], indices[i])
      }
      continue
    }

    const latestIdx = indices.findLast((i) => points[i].watts !== null) ?? indices[indices.length - 1]
    const ends = exact.length > 0 ? exact : transitionEnd !== null ? [transitionEnd] : []
    if (ends.length === 1) {
      assign(ends[0], latestIdx)
    } else if (ends.length > 1) {
      ambiguous.push({ point: points[latestIdx], index: latestIdx, ends })
    }
  }

  // Fast path for all single-occurrence stamps (99.95% of points).
  for (let i = 0; i < n; i++) {
    const point = points[i]
    if (duplicates.has(point.ts)) continue
    const unique = parisExactUniqueUtc(point.ts)
    if (unique !== -1) {
      assign(unique, i)
      continue
    }
    const exact = parisToUtc(point.ts)
    if (exact.length > 1) {
      ambiguous.push({ point, index: i, ends: exact })
    } else if (exact.length === 0) {
      const transitionEnd = parisTransitionEndUtc(point.ts)
      if (transitionEnd !== null) {
        assign(transitionEnd, i)
      }
    }
  }

  for (const { point, index, ends } of ambiguous) {
    let chosen: number | undefined
    let prevEnd = Number.NaN
    for (let j = index - 1; j >= 0; j--) {
      if (!Number.isNaN(assignedAt[j])) {
        prevEnd = assignedAt[j]
        break
      }
    }
    let nextEnd = Number.NaN
    for (let j = index + 1; j < n; j++) {
      if (!Number.isNaN(assignedAt[j])) {
        nextEnd = assignedAt[j]
        break
      }
    }
    if (!Number.isNaN(prevEnd) && !Number.isNaN(nextEnd) && prevEnd < nextEnd) {
      chosen = ends.find(
        (candidate) => !byEnd.has(candidate) && candidate > prevEnd && candidate < nextEnd,
      )
    }
    if (chosen === undefined) {
      chosen = ends.find((candidate) => !byEnd.has(candidate))
    }
    if (chosen !== undefined) {
      assign(chosen, index)
    }
  }

  const intervals: Interval[] = []
  let sorted = true
  let prevStart = -Infinity
  for (const [end, point] of byEnd) {
    if (point.watts === null) continue
    const startUtc = end / 1000 - point.stepMinutes * 60
    if (startUtc < prevStart) sorted = false
    prevStart = startUtc
    intervals.push({
      startUtc,
      minutes: point.stepMinutes,
      wh: energyWh(point as LoadPoint),
    })
  }
  if (!sorted) intervals.sort((a, b) => a.startUtc - b.startUtc)
  return intervals
}
