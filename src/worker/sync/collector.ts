import {
  historyStart,
  mark,
  planCalls,
  type CallResult,
  type Coverage,
  type DatasetDays,
  type DayRange,
  type LastCalls,
  type Lane,
  type PlannedCall,
} from '../../domain/collection'
import { addDays, dayBounds, daysBetween, eachDate, minutesInDay, parisToday } from '../../domain/dates'
import type { MeterDataset } from '../../domain/readings'
import {
  closeConso,
  CONSO_MAX_DAILY_CALLS,
  IGNORED_BAN_KEY,
  reserveConso,
  stillOpen,
  type Caller,
} from './budget'
import { loadSyncSettings } from './settings'

const SEEN_KEY = 'collector_last_seen'
/** The collector runs once a day. A late or missed run is not worth a warning yet. */
const SILENT_AFTER_MS = 2.5 * 86_400_000

/**
 * Days to wait before asking again for a day that was already asked for, by number of tries.
 * Enedis may publish a recent day late, but rarely completes an old one. Nothing is ever given
 * up: a day leaves the list once it is stored, or once it is older than what Enedis keeps.
 */
const RECENT_WAITS = [1, 1, 1, 1, 7, 14, 30, 90]
const OLD_WAITS = [7, 30, 90]
const OLD_AFTER_DAYS = 30
/** One last check of a range without data, in case the answer came from an outage. */
const RECHECK_DAYS = 90
/** The last days are never written off, whatever the answer. */
const KEPT_DAYS = 7
/** Days whose rollup is late are measured on `interval`. Beyond that, they wait for the rollup. */
const MAX_STALE_DAYS = 60

type Island = { dataset: MeterDataset; kind: string; first: string; last: string }
/** `held`: still left alone. A range without data is then due for one more check. */
type Written = Island & { held: 0 | 1 }
type JobRow = {
  dataset: MeterDataset
  blocked_until: string | null
  blocked_by: Caller | null
  collector_since: string
}

/** Turns one row per day into one row per run of consecutive days. */
const islands = (days: string) =>
  `SELECT dataset, kind, min(date) AS first, max(date) AS last FROM (
     SELECT dataset, kind, date, julianday(date)
       - row_number() OVER (PARTITION BY dataset, kind ORDER BY date) AS island FROM (${days})
   ) GROUP BY dataset, kind, island`

/**
 * What is missing, and the calls to make now. A single batch reads one row per day and per table,
 * never `interval`, and returns runs of days: the Worker's own work stays small over 36 months.
 * Records that the collector was seen, and once, the day from which gaps are caught up.
 */
export async function collectorCoverage(db: D1Database, now = new Date()): Promise<Coverage> {
  const today = parisToday(now)
  const yesterday = addDays(today, -1)
  const at = now.toISOString()
  const { datasets, collectorDailyBudget } = await loadSyncSettings(db)
  const daily = historyStart('daily', today)
  const curve = historyStart('load_curve', today)

  const batch = await db.batch([
    db
      .prepare(
        `INSERT INTO settings (key, value) VALUES ('${SEEN_KEY}', ?1)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .bind(at),
    // An instance that already holds data started with its first day, whoever provided it.
    db
      .prepare(
        `UPDATE sync_job SET collector_since = min(
           ?1,
           coalesce((SELECT min(date) FROM sync_job_day AS s WHERE s.dataset = sync_job.dataset), ?1),
           coalesce(CASE dataset
             WHEN 'daily' THEN (SELECT min(date) FROM day WHERE official_wh IS NOT NULL)
             WHEN 'load_curve' THEN (SELECT min(date) FROM day WHERE curve_rev > 0)
             ELSE (SELECT min(date) FROM max_power)
           END, ?1)
         )
         WHERE collector_since IS NULL AND dataset IN (SELECT value FROM json_each(?2))`,
      )
      .bind(yesterday, JSON.stringify(datasets)),
    db
      .prepare(
        islands(
          `SELECT 'daily' AS dataset, 'present' AS kind, date FROM day
             WHERE official_wh IS NOT NULL AND date >= ?1 AND date < ?3
           UNION ALL SELECT 'load_curve',
             CASE WHEN curve_rev = rollup_rev AND covered_minutes >= expected_minutes
               THEN 'present' ELSE 'partial' END,
             date FROM day
             WHERE (curve_rev > 0 OR covered_minutes > 0) AND date >= ?2 AND date < ?3
           UNION ALL SELECT 'max_power', 'present', date FROM max_power WHERE date >= ?1 AND date < ?3`,
        ),
      )
      .bind(daily, curve, today),
    db
      .prepare(
        islands(
          `SELECT dataset, CASE WHEN collector_next_on > ?2 OR last_attempt_at >= ?3 THEN 'waiting'
             ELSE 'retry' END AS kind, date FROM sync_job_day
           WHERE date >= ?1 AND date < ?2 AND (collector_attempts > 0 OR last_attempt_at >= ?3)`,
        ),
      )
      .bind(daily, today, new Date(dayBounds(today).start * 1000).toISOString()),
    db
      .prepare(
        `SELECT dataset, reason AS kind, start AS first, end_exclusive AS last,
           (recheck_on IS NULL OR recheck_on > ?1) AS held FROM conso_unavailable`,
      )
      .bind(today),
    db
      .prepare(
        `SELECT date FROM day WHERE curve_rev <> rollup_rev AND date >= ?1 AND date < ?2
         ORDER BY date DESC`,
      )
      .bind(curve, today),
    db.prepare(`SELECT dataset, blocked_until, blocked_by, collector_since FROM sync_job`),
    // Older calls all rank as "long ago".
    db
      .prepare(
        `SELECT DISTINCT dataset, lane, date FROM conso_call
         WHERE lane IS NOT NULL AND date >= ?1`,
      )
      .bind(addDays(today, -90)),
    db
      .prepare(
        `SELECT
           (SELECT used FROM api_budget WHERE service = 'conso' AND date = ?1) AS used,
           EXISTS (SELECT 1 FROM conso_call WHERE result IS NULL AND expires_at > ?2) AS busy,
           (SELECT value FROM settings WHERE key = '${IGNORED_BAN_KEY}') AS ignored`,
      )
      .bind(today, at),
  ])
  const rows = <T>(index: number) => batch[index].results as T[]
  const [present, asked, written] = [rows<Island>(2), rows<Island>(3), rows<Written>(4)]
  const stale = rows<{ date: string }>(5).map(({ date }) => date)
  const jobs = new Map(rows<JobRow>(6).map((job) => [job.dataset, job]))
  const [state] = rows<{ used: number | null; busy: 0 | 1; ignored: string | null }>(8)
  const complete = datasets.includes('load_curve') ? await completeCurves(db, stale) : new Set<string>()

  const days = datasets.map((dataset): DatasetDays => {
    const from = historyStart(dataset, today)
    const marks = new Uint8Array(daysBetween(from, today))
    const empty = new Uint8Array(marks.length)
    const partial = new Uint8Array(marks.length)
    const paint = (value: number, start: string, end: string, on = marks) => {
      const [first, last] = [daysBetween(from, start), daysBetween(from, end)]
      if (last > 0) on.fill(value, Math.max(0, first), last)
    }
    const own = <T extends Island>(list: T[]) => list.filter((row) => row.dataset === dataset)
    // Each step overrides the ones before: stored data always wins.
    for (const { kind, first, last } of own(asked)) {
      paint(kind === 'waiting' ? mark.waiting : mark.retry, first, addDays(last, 1))
    }
    for (const { kind, first, last, held } of own(written)) {
      if (held) paint(mark.unavailable, first, last)
      if (kind === 'no_data') paint(1, first, last, empty)
    }
    if (dataset === 'load_curve') {
      stale.forEach((date, index) => {
        if (complete.has(date)) paint(mark.present, date, addDays(date, 1))
        else if (index >= MAX_STALE_DAYS) paint(mark.waiting, date, addDays(date, 1))
      })
    }
    for (const { kind, first, last } of own(present)) {
      if (kind === 'present') paint(mark.present, first, addDays(last, 1))
      else paint(1, first, addDays(last, 1), partial)
    }
    const refused = own(written).filter((row) => row.kind === 'out_of_history')
    return {
      dataset,
      from,
      since: jobs.get(dataset)?.collector_since ?? yesterday,
      floor:
        refused
          .map((row) => row.last)
          .sort()
          .at(-1) ?? null,
      marks,
      empty,
      partial,
    }
  })

  const ban = jobs.get('daily')
  const until = ban?.blocked_until && ban.blocked_until > at ? ban.blocked_until : null
  const by = until === null ? null : (ban?.blocked_by ?? 'worker')
  const ignored = by === 'worker' && until === state.ignored
  const limit = Math.min(collectorDailyBudget, CONSO_MAX_DAILY_CALLS)
  const used = state.used ?? 0
  const remaining = Math.max(0, limit - used)
  const allowed = state.busy === 1 || (until !== null && !ignored) ? 0 : remaining

  // Before planning, which writes on the marks.
  const summary = days.map(({ dataset, from, since, marks }) => {
    const missing = missingRanges(from, marks)
    return {
      dataset,
      from,
      since,
      missing,
      missingDays: missing.reduce((sum, { start, end }) => sum + daysBetween(start, end), 0),
      waitingDays: count(marks, mark.waiting),
      unavailableDays: count(marks, mark.unavailable),
    }
  })
  return {
    today,
    budget: { limit, used, remaining },
    busy: state.busy === 1,
    ban: { active: until !== null, until, by, ignored },
    datasets: summary,
    next: allowed === 0 ? [] : planCalls(days, allowed, lastCalls(rows(7)), today),
  }
}

function count(marks: Uint8Array, value: number): number {
  let total = 0
  for (const state of marks) if (state === value) total++
  return total
}

function missingRanges(from: string, marks: Uint8Array): DayRange[] {
  const ranges: DayRange[] = []
  let first = -1
  for (let day = 0; day <= marks.length; day++) {
    const missing = day < marks.length && marks[day] !== mark.present && marks[day] !== mark.unavailable
    if (missing && first < 0) first = day
    if (!missing && first >= 0) {
      ranges.push({ start: addDays(from, first), end: addDays(from, day) })
      first = -1
    }
  }
  return ranges
}

function lastCalls(groups: { dataset: MeterDataset; lane: Lane; date: string }[]): LastCalls {
  const recent: Partial<Record<MeterDataset, string[]>> = {}
  const history: string[] = []
  let retry: string | null = null
  for (const { dataset, lane, date } of groups) {
    if (lane === 'recent') (recent[dataset] ??= []).push(date)
    else history.push(date)
    if (lane === 'retry' && date > (retry ?? '')) retry = date
  }
  return { recent, history, retry }
}

/** Among days whose rollup is late, those that the stored intervals cover completely. */
async function completeCurves(db: D1Database, stale: string[]): Promise<Set<string>> {
  if (stale.length === 0) return new Set()
  const wanted = stale.slice(0, MAX_STALE_DAYS).map((date) => {
    const { start, end } = dayBounds(date)
    return [date, start, end, minutesInDay(date)]
  })
  const { results } = await db
    .prepare(
      `SELECT w.value ->> 0 AS date FROM json_each(?1) AS w
       WHERE (SELECT sum(minutes) FROM interval
              WHERE start_utc >= (w.value ->> 1) AND start_utc < (w.value ->> 2)) >= (w.value ->> 3)`,
    )
    .bind(JSON.stringify(wanted))
    .all<{ date: string }>()
  return new Set(results.map(({ date }) => date))
}

export type Refusal = 'paused' | 'banned' | 'busy' | 'budget_used' | 'already_asked'

/**
 * Grants one call, or says why not. The days of the range count as asked for from now on, so a
 * run that dies half-way does not ask for them again on the same day.
 */
export async function reserveForCollector(
  db: D1Database,
  call: PlannedCall,
  now = new Date(),
): Promise<{ id: string } | { refused: Refusal }> {
  const { collectorDailyBudget: limit } = await loadSyncSettings(db)
  if (limit === 0) return { refused: 'paused' }
  const today = parisToday(now)
  const id = await reserveConso(db, { ...call, caller: 'collector' }, { limit, now }, (id) => [
    db
      .prepare(
        `INSERT INTO sync_job_day
           (dataset, date, status, last_attempt_at, collector_attempts, collector_next_on)
         SELECT ?2, d.value, 'missing', ?3, 1, ${nextTry('d.value', '0')} FROM json_each(?4) AS d
         WHERE EXISTS (SELECT 1 FROM conso_call WHERE id = ?1)
         ON CONFLICT (dataset, date) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at, collector_attempts = collector_attempts + 1,
           collector_next_on = ${nextTry('sync_job_day.date', 'sync_job_day.collector_attempts')}`,
      )
      .bind(
        id,
        call.dataset,
        now.toISOString(),
        JSON.stringify(eachDate(call.start, call.end)),
        today,
        addDays(today, -OLD_AFTER_DAYS),
        JSON.stringify(RECENT_WAITS),
        JSON.stringify(OLD_WAITS),
      ),
  ])
  if (id !== null) return { id }

  // Only explains the refusal, which is already decided.
  const { budget, busy, ban } = await callState(db, limit, now)
  if (ban) return { refused: 'banned' }
  if (busy) return { refused: 'busy' }
  return { refused: budget >= limit ? 'budget_used' : 'already_asked' }
}

/** SQL for the next date to ask for `date`, after `tries` tries. Uses ?5 to ?8 above. */
function nextTry(date: string, tries: string): string {
  const wait = (list: string, length: number) =>
    `json_extract(${list}, '$[' || min(${tries}, ${length - 1}) || ']')`
  return `date(?5, '+' || CASE WHEN ${date} >= ?6 THEN ${wait('?7', RECENT_WAITS.length)}
    ELSE ${wait('?8', OLD_WAITS.length)} END || ' days')`
}

async function callState(db: D1Database, limit: number, now: Date) {
  const row = await db
    .prepare(
      `SELECT
         coalesce((SELECT used FROM api_budget WHERE service = 'conso' AND date = ?1), 0) AS used,
         EXISTS (SELECT 1 FROM conso_call WHERE result IS NULL AND expires_at > ?2) AS busy,
         EXISTS (SELECT 1 FROM sync_job WHERE dataset = 'daily' AND blocked_until > ?2 AND NOT (
           coalesce(blocked_by, 'worker') = 'worker'
           AND blocked_until = coalesce((SELECT value FROM settings WHERE key = '${IGNORED_BAN_KEY}'), '')
         )) AS ban`,
    )
    .bind(parisToday(now), now.toISOString())
    .first<{ used: number; busy: 0 | 1; ban: 0 | 1 }>()
  return { budget: row?.used ?? limit, busy: row?.busy === 1, ban: row?.ban === 1 }
}

/**
 * Closes a call of the collector. Returns false when it is unknown or already closed, and then
 * changes nothing.
 */
export async function closeForCollector(
  db: D1Database,
  outcome: { id: string; result: CallResult; status: number },
  now = new Date(),
): Promise<boolean> {
  const { id, result, status } = outcome
  const call = await db
    .prepare(
      `SELECT dataset, start, end_exclusive AS end FROM conso_call
       WHERE id = ?1 AND caller = 'collector' AND result IS NULL`,
    )
    .bind(id)
    .first<{ dataset: MeterDataset; start: string; end: string }>()
  if (!call) return false
  const { dataset, start, end } = call
  const today = parisToday(now)
  const failed = !['ok', 'no_data', 'out_of_history'].includes(result)
  const open = stillOpen('collector')
  const extra: D1PreparedStatement[] = []

  if (result === 'out_of_history') {
    // The refusal only proves that the first day is too old. The others were not looked at.
    const limit = [addDays(start, 1), addDays(today, -KEPT_DAYS)].sort()[0]
    if (limit > start) {
      extra.push(
        db
          .prepare(
            `INSERT INTO conso_unavailable (dataset, reason, start, end_exclusive)
             SELECT ?2, 'out_of_history', '2000-01-01', ?3 WHERE ${open}
             ON CONFLICT (dataset, reason, start) DO UPDATE
               SET end_exclusive = max(end_exclusive, excluded.end_exclusive)`,
          )
          .bind(id, dataset, limit),
      )
    }
  }
  if (result === 'out_of_history' || failed) {
    // Same-day deduplication still holds via `last_attempt_at`; tomorrow the range returns to its lane.
    extra.push(
      db
        .prepare(
          `UPDATE sync_job_day SET collector_attempts = max(0, collector_attempts - 1), collector_next_on = ?5
           WHERE dataset = ?2 AND date >= ?3 AND date < ?4 AND ${open}`,
        )
        .bind(id, dataset, start, end, addDays(today, 1)),
    )
  }
  if (result === 'no_data' && end <= addDays(today, -OLD_AFTER_DAYS)) {
    // Recent days may only be late. An old range is checked once more, then left alone.
    extra.push(
      db
        .prepare(
          `INSERT INTO conso_unavailable (dataset, reason, start, end_exclusive, recheck_on)
           SELECT ?2, 'no_data', ?3, ?4, CASE WHEN EXISTS (
             SELECT 1 FROM conso_unavailable WHERE dataset = ?2 AND reason = 'no_data'
               AND start < ?4 AND end_exclusive > ?3 AND recheck_on <= ?5
           ) THEN NULL ELSE ?6 END WHERE ${open}
           ON CONFLICT (dataset, reason, start) DO UPDATE
             SET end_exclusive = excluded.end_exclusive, recheck_on = excluded.recheck_on`,
        )
        .bind(id, dataset, start, end, today, addDays(today, RECHECK_DAYS)),
    )
  }

  extra.push(
    db
      .prepare(
        `UPDATE sync_job SET status = ?3, source = 'collector', last_attempt_at = ?4, last_error = ?5
         WHERE dataset = ?2 AND ${open}`,
      )
      .bind(
        id,
        dataset,
        failed ? 'error' : 'ok',
        now.toISOString(),
        failed ? `Collecteur externe : ${result} (HTTP ${status})` : null,
      ),
  )
  const reason = 'refus signalé par le collecteur externe'
  return closeConso(db, { id, caller: 'collector', result, status, reason }, now, extra)
}

/** For `GET /api/sync`: when the collector last came, and whether it has gone quiet. */
export async function collectorStatus(db: D1Database, now: Date) {
  const lastSeenAt = await db
    .prepare(`SELECT value FROM settings WHERE key = '${SEEN_KEY}'`)
    .first<string>('value')
  return {
    lastSeenAt,
    silent: lastSeenAt !== null && now.getTime() - Date.parse(lastSeenAt) > SILENT_AFTER_MS,
  }
}
