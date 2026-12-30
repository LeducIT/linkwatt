import { z } from 'zod'
import { minutesInDay, parisClock } from '../../domain/dates'
import { meterDatasets, type MeterDataset, type Readings } from '../../domain/readings'
import { refreshDays } from '../consumption/store'
import type { IngestSource } from './source'

export type IngestResult = Partial<Record<MeterDataset, number>>

// D1 caps a bound value at 2 MB and a Free invocation at 50 queries, so rows travel
// as bounded JSON chunks with a strict statement ceiling per invocation.
// The row ceiling is not a CPU bound: bundles are limited by MAX_BUNDLE_POINTS, and a
// Conso API caller bounds its date range (7 days of half-hourly points are 336 rows).
export const ROWS_PER_STATEMENT = 1_000
export const MAX_STATEMENTS_PER_BATCH = 50
export const MAX_ROWS_PER_INGEST = 2_000

function insertRows(db: D1Database, sql: string, rows: unknown[][]): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = []
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    statements.push(db.prepare(sql).bind(JSON.stringify(rows.slice(i, i + ROWS_PER_STATEMENT))))
  }
  return statements
}

function write(
  db: D1Database,
  readings: Readings,
  datasets: readonly MeterDataset[],
  at: string,
): D1PreparedStatement[] {
  const allowed = new Set<MeterDataset>(datasets)
  const statements: D1PreparedStatement[] = []

  if (allowed.has('daily') && readings.daily?.length) {
    statements.push(
      ...insertRows(
        db,
        `INSERT INTO day (date, official_wh, expected_minutes)
         SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1) WHERE true
         ON CONFLICT (date) DO UPDATE SET official_wh = excluded.official_wh`,
        readings.daily.map((row) => [row.date, row.wh, minutesInDay(row.date)]),
      ),
    )
  }

  if (allowed.has('load_curve') && readings.load_curve?.length) {
    const intervals = readings.load_curve.map((row) => [row.startUtc, row.minutes, row.wh])
    // A meter can switch between hourly and half-hourly points. Remove what the new
    // rows overlap, otherwise that energy counts twice.
    statements.push(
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
    )
    const dates = new Set(readings.load_curve.map((row) => parisClock(row.startUtc).date))
    statements.push(
      ...insertRows(
        db,
        `INSERT INTO day (date, expected_minutes, curve_rev)
         SELECT value ->> 0, value ->> 1, 1 FROM json_each(?1) WHERE true
         ON CONFLICT (date) DO UPDATE SET curve_rev = curve_rev + 1`,
        [...dates].map((date) => [date, minutesInDay(date)]),
      ),
    )
  }

  if (allowed.has('max_power') && readings.max_power?.length) {
    statements.push(
      ...insertRows(
        db,
        `INSERT INTO max_power (date, va, measured_at, updated_at)
         SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?1) WHERE true
         ON CONFLICT (date) DO UPDATE SET
           va = excluded.va, measured_at = excluded.measured_at, updated_at = excluded.updated_at`,
        readings.max_power.map((row) => [row.date, row.va, row.at, at]),
      ),
    )
  }

  return statements
}

/** Keeps the meter number out of the database if an upstream message quotes it. */
export function describe(error: unknown): string {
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
 * New intervals mark their days out of date, then the day rollup is refreshed.
 *
 * The database holds a single meter: no table has a meter key and no identity reaches
 * this function, so another meter's rows silently replace these for the same dates.
 * Whatever exposes a source must first make sure that the data is this meter's.
 */
export async function ingest(
  db: D1Database,
  source: IngestSource,
  now = new Date(),
): Promise<IngestResult> {
  const datasets = [...new Set(source.datasets)]
  if (datasets.length === 0) {
    throw new Error('Aucun jeu de données déclaré pour la source')
  }
  const at = now.toISOString()
  try {
    const readings = await source.read()
    const declared = new Set<MeterDataset>(datasets)
    for (const key of Object.keys(readings)) {
      if (!meterDatasets.includes(key as MeterDataset) || !declared.has(key as MeterDataset)) {
        if (readings[key as MeterDataset] !== undefined) {
          throw new Error(`Jeu de données non déclaré retourné par la source : ${key}`)
        }
      }
    }

    const totalRows = datasets.reduce((sum, dataset) => sum + (readings[dataset]?.length ?? 0), 0)
    if (totalRows > MAX_ROWS_PER_INGEST) {
      throw new Error(`Trop de lignes dans un seul import (maximum ${MAX_ROWS_PER_INGEST})`)
    }

    const succeeded = db.prepare(
      `UPDATE sync_job SET status = 'ok', source = ?1, last_attempt_at = ?2, last_success_at = ?2,
       last_error = NULL WHERE dataset = ?3`,
    )
    const statements = [
      ...write(db, readings, datasets, at),
      ...datasets.map((dataset) => succeeded.bind(source.id, at, dataset)),
    ]
    if (statements.length > MAX_STATEMENTS_PER_BATCH) {
      throw new Error(
        `Lot D1 trop volumineux (${statements.length} requêtes, maximum ${MAX_STATEMENTS_PER_BATCH})`,
      )
    }
    await db.batch(statements)
    if (readings.load_curve?.length) {
      // The readings are safe by now. Days left out of date are taken by the next refresh.
      await refreshDays(db).catch((error) => console.error('Agrégats non recalculés', describe(error)))
    }
    return Object.fromEntries(datasets.map((dataset) => [dataset, readings[dataset]?.length ?? 0]))
  } catch (error) {
    const failed = db.prepare(
      `UPDATE sync_job SET status = 'error', source = ?1, last_attempt_at = ?2, last_error = ?3
       WHERE dataset = ?4`,
    )
    await db.batch(datasets.map((dataset) => failed.bind(source.id, at, describe(error), dataset)))
    throw error
  }
}
