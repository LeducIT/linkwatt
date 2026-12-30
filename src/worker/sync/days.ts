import { addDays, dayBounds, eachDate, minutesInDay } from '../../domain/dates'
import type { MeterDataset } from '../../domain/readings'

/** Missing days are looked for, and retried, over this many days up to yesterday. */
export const GAP_WINDOW_DAYS = 14
/** A day that Enedis never publishes stops costing calls, but stays listed as a gap. */
export const MAX_DAY_ATTEMPTS = 5

export type DayStatus = 'ok' | 'partial' | 'missing' | 'error'

export type DayState = {
  dataset: MeterDataset
  date: string
  /** `pending`: never asked for yet. */
  state: DayStatus | 'pending'
  attempts: number
  lastAttemptAt: string | null
  lastError: string | null
}

type StateRow = {
  dataset: MeterDataset
  date: string
  coverage: number | null
  status: DayStatus | null
  attempts: number | null
  last_attempt_at: string | null
  last_error: string | null
}

export function gapWindow(today: string): { start: string; endExclusive: string } {
  return { start: addDays(today, -GAP_WINDOW_DAYS), endExclusive: today }
}

/**
 * The state of each day, oldest first. Whether a day is there comes from the data itself, so
 * that a file or a push also closes a gap. A load curve is `ok` once it covers the whole day.
 */
export async function loadDayStates(
  db: D1Database,
  datasets: readonly MeterDataset[],
  range: { start: string; endExclusive: string },
): Promise<DayState[]> {
  const wanted = eachDate(range.start, range.endExclusive).flatMap((date) => {
    const { start, end } = dayBounds(date)
    return datasets.map((dataset) => [dataset, date, start, end, minutesInDay(date)])
  })
  const { results } = await db
    .prepare(
      `SELECT w.value ->> 0 AS dataset, w.value ->> 1 AS date,
         CASE w.value ->> 0
           WHEN 'daily' THEN (SELECT official_wh IS NOT NULL FROM day WHERE date = (w.value ->> 1))
           WHEN 'max_power' THEN EXISTS (SELECT 1 FROM max_power WHERE date = (w.value ->> 1))
           ELSE (SELECT 1.0 * sum(minutes) / (w.value ->> 4) FROM interval
                 WHERE start_utc >= (w.value ->> 2) AND start_utc < (w.value ->> 3))
         END AS coverage,
         s.status, s.attempts, s.last_attempt_at, s.last_error
       FROM json_each(?1) AS w
       LEFT JOIN sync_job_day AS s ON s.dataset = (w.value ->> 0) AND s.date = (w.value ->> 1)
       ORDER BY w.key`,
    )
    .bind(JSON.stringify(wanted))
    .all<StateRow>()
  return results.map((row) => ({
    dataset: row.dataset,
    date: row.date,
    state: stateOf(row),
    attempts: row.attempts ?? 0,
    lastAttemptAt: row.last_attempt_at,
    lastError: row.last_error,
  }))
}

function stateOf({ coverage, status }: StateRow): DayState['state'] {
  if (coverage !== null && coverage >= 1) return 'ok'
  if (coverage !== null && coverage > 0) return 'partial'
  if (status === null) return 'pending'
  return status === 'error' ? 'error' : 'missing'
}

/** Records one attempt per day. `counted` is false when the failure says nothing about the day. */
export async function recordDays(
  db: D1Database,
  dataset: MeterDataset,
  days: { date: string; status: DayStatus }[],
  attempt: { at: Date; error?: string; counted: boolean },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sync_job_day (dataset, date, status, attempts, last_attempt_at, last_error)
       SELECT ?1, value ->> 0, value ->> 1, ?2, ?3, ?4 FROM json_each(?5) WHERE true
       ON CONFLICT (dataset, date) DO UPDATE SET
         status = excluded.status, attempts = attempts + excluded.attempts,
         last_attempt_at = excluded.last_attempt_at, last_error = excluded.last_error`,
    )
    .bind(
      dataset,
      attempt.counted ? 1 : 0,
      attempt.at.toISOString(),
      attempt.error ?? null,
      JSON.stringify(days.map((day) => [day.date, day.status])),
    )
    .run()
}
