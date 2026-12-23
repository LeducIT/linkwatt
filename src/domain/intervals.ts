import { parisToUtc } from './dates'
import { energyWh, type LoadPoint } from './parse'

/** Energy used from `startUtc` (Unix seconds) for `minutes`. */
export type Interval = { startUtc: number; minutes: number; wh: number }

/**
 * Enedis stamps each point with the Paris wall-clock time at which its interval ends.
 * In the repeated autumn hour a stamp names two instants. When it appears twice, the
 * payload order decides. When it appears once, it takes the first instant that no
 * other stamp needs, so a missing point leaves a gap instead of a wrong value.
 */
export function toIntervals(points: LoadPoint[]): Interval[] {
  const byStamp = new Map<string, LoadPoint[]>()
  for (const point of points) {
    const same = byStamp.get(point.ts)
    if (same) same.push(point)
    else byStamp.set(point.ts, [point])
  }

  const byEnd = new Map<number, LoadPoint>()
  const single: { point: LoadPoint; ends: number[] }[] = []
  for (const [stamp, same] of byStamp) {
    const ends = parisToUtc(stamp)
    if (same.length > 1 && ends.length > 1) {
      ends.forEach((end, i) => byEnd.set(end, same[i]))
    } else if (ends.length > 0) {
      single.push({ point: same[same.length - 1], ends })
    }
  }
  for (const { point, ends } of single) {
    const end = ends.find((candidate) => !byEnd.has(candidate))
    if (end !== undefined) byEnd.set(end, point)
  }

  return [...byEnd]
    .map(([end, point]) => ({
      startUtc: end / 1000 - point.stepMinutes * 60,
      minutes: point.stepMinutes,
      wh: energyWh(point),
    }))
    .sort((a, b) => a.startUtc - b.startUtc)
}
