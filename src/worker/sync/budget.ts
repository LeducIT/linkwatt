import { parisToday } from '../../domain/dates'
import { meterDatasets } from '../../domain/readings'
import { describe, ingest, type IngestResult } from '../ingest'
import { assertConsoRequest, ConsoError, type ConsoRequest } from '../ingest/conso'
import { consoSource } from '../ingest/source'

/** Conso API allows 2 to 3 calls per meter and per day, retries included. Never raise it. */
export const CONSO_MAX_DAILY_CALLS = 3

export type Service = 'conso' | 'open_meteo' | 'tempo'

/** A ban can last for months. Each one in a row doubles the wait before a single new try. */
export const BACK_OFF_DAYS = [7, 14, 28] as const

const METER_JOBS = `dataset IN (${meterDatasets.map((dataset) => `'${dataset}'`).join(', ')})`

/**
 * Counts one call before it is made, and returns false when it must not be made. A single
 * statement, so that two concurrent runs cannot both take the last call of the day.
 */
export async function reserveCall(
  db: D1Database,
  service: Service,
  limit: number,
  now: Date,
): Promise<boolean> {
  const ceiling = Math.min(limit, CONSO_MAX_DAILY_CALLS)
  const row = await db
    .prepare(
      `INSERT INTO api_budget (service, date, used)
       SELECT ?1, ?2, 1 WHERE ?3 >= 1 AND (?1 <> 'conso' OR NOT EXISTS (
         SELECT 1 FROM sync_job WHERE ${METER_JOBS} AND blocked_until > ?4
       ))
       ON CONFLICT (service, date) DO UPDATE SET used = used + 1 WHERE used < ?3
       RETURNING used`,
    )
    .bind(service, parisToday(now), ceiling, now.toISOString())
    .first()
  return row !== null
}

export async function callsUsed(db: D1Database, service: Service, now: Date): Promise<number> {
  const used = await db
    .prepare('SELECT used FROM api_budget WHERE service = ?1 AND date = ?2')
    .bind(service, parisToday(now))
    .first<number>('used')
  return used ?? 0
}

async function block(db: D1Database, reason: string, now: Date): Promise<void> {
  const until = BACK_OFF_DAYS.map((days) => new Date(now.getTime() + days * 86_400_000).toISOString())
  await db
    .prepare(
      `UPDATE sync_job SET
         blocked_until = CASE block_count WHEN 0 THEN ?1 WHEN 1 THEN ?2 ELSE ?3 END,
         blocked_reason = ?4, block_count = block_count + 1
       WHERE ${METER_JOBS}`,
    )
    .bind(...until, reason)
    .run()
}

/** Forgets past bans once a call succeeds. A ban recorded meanwhile stays in force. */
async function unblock(db: D1Database, now: Date): Promise<void> {
  await db
    .prepare(
      `UPDATE sync_job SET blocked_until = NULL, blocked_reason = NULL, block_count = 0
       WHERE ${METER_JOBS} AND blocked_until <= ?1`,
    )
    .bind(now.toISOString())
    .run()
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
  if (!(await reserveCall(db, 'conso', limit, now))) return { outcome: 'refused' }
  try {
    const stored = await ingest(db, consoSource(request, fetcher), now)
    await unblock(db, now)
    return { outcome: 'ok', stored }
  } catch (error) {
    const message = describe(error)
    const status = error instanceof ConsoError ? error.status : 0
    const banned = error instanceof ConsoError && error.blocked
    if (banned) await block(db, `HTTP ${status} : ${message}`, now)
    return { outcome: 'failed', message, fatal: banned || status === 401 }
  }
}
