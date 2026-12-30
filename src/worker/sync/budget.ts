import type { CallResult, Lane } from '../../domain/collection'
import { dayBounds, parisToday } from '../../domain/dates'
import { meterDatasets, type MeterDataset } from '../../domain/readings'
import { describe, ingest, type IngestResult } from '../ingest'
import { assertConsoRequest, ConsoError, type ConsoRequest } from '../ingest/conso'
import { consoSource } from '../ingest/source'

/** Conso API allows 2 to 3 calls per meter and per day, retries included. Never raise it. */
export const CONSO_MAX_DAILY_CALLS = 3

export type Service = 'conso' | 'open_meteo' | 'tempo'

/** Who calls Conso API: the cron, or a collector that runs elsewhere and pushes. */
export type Caller = 'worker' | 'collector'

/** A ban can last for months. Each one in a row doubles the wait before a single new try. */
export const BACK_OFF_DAYS = [7, 14, 28] as const

/** Holds the `blocked_until` of the one Worker ban that the owner lets the collector ignore. */
export const IGNORED_BAN_KEY = 'collector_ignored_worker_ban'

const METER_JOBS = `dataset IN (${meterDatasets.map((dataset) => `'${dataset}'`).join(', ')})`

/**
 * Counts one call before it is made, and returns false when it must not be made. A single
 * statement, so that two concurrent runs cannot both take the last call of the day.
 * Conso API has its own function, `reserveConso()`.
 */
export async function reserveCall(
  db: D1Database,
  service: Exclude<Service, 'conso'>,
  limit: number,
  now: Date,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO api_budget (service, date, used) SELECT ?1, ?2, 1 WHERE ?3 >= 1
       ON CONFLICT (service, date) DO UPDATE SET used = used + 1 WHERE used < ?3
       RETURNING used`,
    )
    .bind(service, parisToday(now), Math.min(limit, CONSO_MAX_DAILY_CALLS))
    .first()
  return row !== null
}

/** The last moment at which an unreported call may still hold back the others. */
function expiry(now: Date): string {
  const tomorrow = dayBounds(parisToday(now)).end * 1000
  return new Date(Math.max(tomorrow, now.getTime() + 15 * 60_000)).toISOString()
}

/**
 * The only way to be allowed one Conso API call, for the Worker and for the collector. In one
 * transaction, it counts the call and records it as in progress. Returns its id, or null when
 * the call must not be made:
 *
 * - the day's calls are spent, both callers together;
 * - a ban is in force. The owner can let the collector ignore a ban that the Worker received,
 *   because Conso API blocks addresses, but never one that the collector received;
 * - another call is in progress. One whose outcome was never reported may have been refused, so
 *   it holds everything back until the next day;
 * - the same days were already asked for today.
 *
 * `extra` statements run in the same transaction. They must check that the call `id` exists.
 */
export async function reserveConso(
  db: D1Database,
  call: { caller: Caller; dataset: MeterDataset; start: string; end: string; lane?: Lane },
  options: { limit: number; now: Date },
  extra: (id: string) => D1PreparedStatement[] = () => [],
): Promise<string | null> {
  const { caller, dataset, start, end, lane = null } = call
  const { limit, now } = options
  const id = crypto.randomUUID()
  const today = parisToday(now)
  const [reserved] = await db.batch([
    db
      .prepare(
        `INSERT INTO conso_call (id, caller, lane, dataset, start, end_exclusive, date, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
         WHERE ?10 > coalesce((SELECT used FROM api_budget WHERE service = 'conso' AND date = ?7), 0)
           AND NOT EXISTS (
             SELECT 1 FROM sync_job WHERE ${METER_JOBS} AND blocked_until > ?8 AND NOT (
               ?2 = 'collector' AND coalesce(blocked_by, 'worker') = 'worker'
               AND blocked_until = coalesce((SELECT value FROM settings WHERE key = '${IGNORED_BAN_KEY}'), '')
             )
           )
           AND NOT EXISTS (SELECT 1 FROM conso_call WHERE result IS NULL AND expires_at > ?8)
           AND NOT EXISTS (
             SELECT 1 FROM conso_call
             WHERE date = ?7 AND dataset = ?4 AND start < ?6 AND end_exclusive > ?5
           )
         RETURNING id`,
      )
      .bind(
        id,
        caller,
        lane,
        dataset,
        start,
        end,
        today,
        now.toISOString(),
        expiry(now),
        Math.min(limit, CONSO_MAX_DAILY_CALLS),
      ),
    // A fourth call would break the CHECK of this table, which cancels the whole transaction.
    db
      .prepare(
        `INSERT INTO api_budget (service, date, used)
         SELECT 'conso', ?2, 1 WHERE EXISTS (SELECT 1 FROM conso_call WHERE id = ?1)
         ON CONFLICT (service, date) DO UPDATE SET used = used + 1`,
      )
      .bind(id, today),
    ...extra(id),
  ])
  return reserved.results.length > 0 ? id : null
}

/**
 * Records how a reserved call ended, once, and lets the next one go. A refusal starts the
 * back-off for both callers. `extra` statements run first, in the same transaction: they must
 * check `stillOpen(caller)`. Returns false when the call is unknown or already closed.
 */
export async function closeConso(
  db: D1Database,
  call: { id: string; caller: Caller; result: CallResult; status: number; reason?: string },
  now: Date,
  extra: D1PreparedStatement[] = [],
): Promise<boolean> {
  const { id, caller, result, status, reason } = call
  const statements = [...extra]
  if (result === 'blocked') {
    statements.push(block(db, id, caller, `HTTP ${status} : ${reason ?? 'refus de Conso API'}`, now))
  } else if (result !== 'error' && result !== 'unauthorized') {
    statements.push(unblock(db, id, caller, now))
  }
  statements.push(
    db
      .prepare(
        `UPDATE conso_call SET result = ?3, http_status = ?4, closed_at = ?5
         WHERE id = ?1 AND caller = ?2 AND result IS NULL RETURNING id`,
      )
      .bind(id, caller, result, status, now.toISOString()),
  )
  const results = await db.batch(statements)
  return results[results.length - 1].results.length > 0
}

/** Condition for the statements given to `closeConso()`, where `?1` is the id of the call. */
export const stillOpen = (caller: Caller) =>
  `EXISTS (SELECT 1 FROM conso_call WHERE id = ?1 AND caller = '${caller}' AND result IS NULL)`

export async function callsUsed(db: D1Database, service: Service, now: Date): Promise<number> {
  const used = await db
    .prepare('SELECT used FROM api_budget WHERE service = ?1 AND date = ?2')
    .bind(service, parisToday(now))
    .first<number>('used')
  return used ?? 0
}

function block(
  db: D1Database,
  id: string,
  caller: Caller,
  reason: string,
  now: Date,
): D1PreparedStatement {
  const until = BACK_OFF_DAYS.map((days) => new Date(now.getTime() + days * 86_400_000).toISOString())
  return db
    .prepare(
      `UPDATE sync_job SET
         blocked_until = CASE block_count WHEN 0 THEN ?2 WHEN 1 THEN ?3 ELSE ?4 END,
         blocked_reason = ?5, blocked_by = ?6, block_count = block_count + 1
       WHERE ${METER_JOBS} AND ${stillOpen(caller)}`,
    )
    .bind(id, ...until, reason, caller)
}

/**
 * Forgets past bans once a call succeeds. A ban still in force stays, and so does one that the
 * other caller received: a success from another address says nothing about it.
 */
function unblock(db: D1Database, id: string, caller: Caller, now: Date): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE sync_job SET blocked_until = NULL, blocked_reason = NULL, blocked_by = NULL, block_count = 0
       WHERE ${METER_JOBS} AND blocked_until <= ?2 AND coalesce(blocked_by, 'worker') = ?3 AND ${stillOpen(caller)}`,
    )
    .bind(id, now.toISOString(), caller)
}

/**
 * Lets the collector call despite the ban that the Worker received. The Worker stays banned, and
 * the choice only covers this ban. Returns false when there is no such ban.
 */
export async function ignoreWorkerBan(db: D1Database, now: Date): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO settings (key, value)
       SELECT '${IGNORED_BAN_KEY}', blocked_until FROM sync_job
       WHERE dataset = 'daily' AND blocked_until > ?1 AND coalesce(blocked_by, 'worker') = 'worker'
       ON CONFLICT (key) DO UPDATE SET value = excluded.value RETURNING key`,
    )
    .bind(now.toISOString())
    .first()
  return row !== null
}

export type ConsoCall =
  | { outcome: 'ok'; stored: IngestResult }
  /** The day's budget is spent, or a ban is in force. No request was made. */
  | { outcome: 'refused' }
  /** `fatal`: any other call would fail too, so the run must stop. */
  | { outcome: 'failed'; message: string; fatal: boolean }

/**
 * The only way to Conso API from the Worker: checks the request, counts it, makes it once
 * and stores the answer. A ban-like answer stops every later call for days.
 */
export async function callConso(
  db: D1Database,
  request: ConsoRequest,
  options: { limit: number; now: Date; fetcher?: typeof fetch },
): Promise<ConsoCall> {
  const { limit, now, fetcher } = options
  assertConsoRequest(request)
  const id = await reserveConso(db, { ...request, caller: 'worker' }, { limit, now })
  if (id === null) return { outcome: 'refused' }
  const close = (result: CallResult, status: number, reason?: string) =>
    closeConso(db, { id, caller: 'worker', result, status, reason }, now)
  try {
    const stored = await ingest(db, consoSource(request, fetcher), now)
    await close('ok', 200)
    return { outcome: 'ok', stored }
  } catch (error) {
    const message = describe(error)
    const status = error instanceof ConsoError ? error.status : 0
    const banned = error instanceof ConsoError && error.blocked
    await close(banned ? 'blocked' : status === 401 ? 'unauthorized' : 'error', status, message)
    return { outcome: 'failed', message, fatal: banned || status === 401 }
  }
}
