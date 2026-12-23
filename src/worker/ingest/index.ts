import { z } from 'zod'
import { minutesInDay } from '../../domain/dates'
import type { MeterDataset, Readings } from '../../domain/readings'
import type { IngestSource } from './source'

export type IngestResult = Partial<Record<MeterDataset, number>>

// D1 caps a bound value at 2 MB and a Free invocation at 50 queries, so rows travel
// as JSON, thousands per statement.
const ROWS_PER_STATEMENT = 5000

function insertRows(db: D1Database, sql: string, rows: unknown[][]): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = []
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    statements.push(db.prepare(sql).bind(JSON.stringify(rows.slice(i, i + ROWS_PER_STATEMENT))))
  }
  return statements
}

function write(db: D1Database, readings: Readings, at: string): D1PreparedStatement[] {
  const intervals = (readings.load_curve ?? []).map((row) => [row.startUtc, row.minutes, row.wh])
  return [
    ...insertRows(
      db,
      `INSERT INTO day (date, official_wh, expected_minutes)
       SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1) WHERE true
       ON CONFLICT (date) DO UPDATE SET official_wh = excluded.official_wh`,
      (readings.daily ?? []).map((row) => [row.date, row.wh, minutesInDay(row.date)]),
    ),
    // A meter can switch between hourly and half-hourly points. Remove what the new
    // rows overlap, otherwise that energy counts twice.
    ...insertRows(
      db,
      `DELETE FROM interval WHERE start_utc IN (
         SELECT old.start_utc FROM json_each(?1) AS new
         JOIN interval AS old
           ON old.start_utc > (new.value ->> 0) - 3600
          AND old.start_utc < (new.value ->> 0) + (new.value ->> 1) * 60
         WHERE old.start_utc <> (new.value ->> 0)
           AND old.start_utc + old.minutes * 60 > (new.value ->> 0)
       )`,
      intervals,
    ),
    ...insertRows(
      db,
      `INSERT INTO interval (start_utc, minutes, wh)
       SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1) WHERE true
       ON CONFLICT (start_utc) DO UPDATE SET minutes = excluded.minutes, wh = excluded.wh`,
      intervals,
    ),
    ...insertRows(
      db,
      `INSERT INTO max_power (date, va, measured_at, updated_at)
       SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?1) WHERE true
       ON CONFLICT (date) DO UPDATE SET
         va = excluded.va, measured_at = excluded.measured_at, updated_at = excluded.updated_at`,
      (readings.max_power ?? []).map((row) => [row.date, row.va, row.at, at]),
    ),
  ]
}

/** Keeps the meter number out of the database if an upstream message quotes it. */
function describe(error: unknown): string {
  const message =
    error instanceof z.ZodError
      ? z.prettifyError(error)
      : error instanceof Error
        ? error.message
        : String(error)
  return message.replace(/\d{14}/g, '[PRM]').slice(0, 500)
}

/**
 * Reads a source and stores it. Data and job status commit together, so a failed
 * write leaves nothing behind. Reading the same data twice changes nothing.
 */
export async function ingest(
  db: D1Database,
  source: IngestSource,
  now = new Date(),
): Promise<IngestResult> {
  const at = now.toISOString()
  try {
    const readings = await source.read()
    const succeeded = db.prepare(
      `UPDATE sync_job SET status = 'ok', source = ?1, last_attempt_at = ?2, last_success_at = ?2,
       last_error = NULL WHERE dataset = ?3`,
    )
    await db.batch([
      ...write(db, readings, at),
      ...source.datasets.map((dataset) => succeeded.bind(source.id, at, dataset)),
    ])
    return Object.fromEntries(
      source.datasets.map((dataset) => [dataset, readings[dataset]?.length ?? 0]),
    )
  } catch (error) {
    const failed = db.prepare(
      `UPDATE sync_job SET status = 'error', source = ?1, last_attempt_at = ?2, last_error = ?3
       WHERE dataset = ?4`,
    )
    await db.batch(
      source.datasets.map((dataset) => failed.bind(source.id, at, describe(error), dataset)),
    )
    throw error
  }
}
