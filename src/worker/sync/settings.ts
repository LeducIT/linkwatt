import * as z from 'zod'
import { meterDatasets, type MeterDataset } from '../../domain/readings'
import { CONSO_MAX_DAILY_CALLS } from './budget'

export type SyncSettings = {
  /** Conso API calls per day, from 0 (paused) to the hard limit. */
  consoDailyBudget: number
  /** Datasets to fetch, most important first: the first ones get the calls of a small budget. */
  datasets: MeterDataset[]
  /**
   * Most calls that the external collector may bring the day's total to. 0 pauses it. The Worker
   * and the collector share one count, so together they never exceed the hard limit.
   */
  collectorDailyBudget: number
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  consoDailyBudget: CONSO_MAX_DAILY_CALLS,
  datasets: [...meterDatasets],
  collectorDailyBudget: CONSO_MAX_DAILY_CALLS,
}

const dailyBudget = z
  .int()
  .min(0)
  .max(CONSO_MAX_DAILY_CALLS, `maximum ${CONSO_MAX_DAILY_CALLS} appels par jour`)
const datasets = z
  .array(z.enum(meterDatasets))
  .min(1)
  .refine((list) => new Set(list).size === list.length, 'jeu de données en double')

export const syncSettingsPatch = z
  .strictObject({
    consoDailyBudget: dailyBudget.optional(),
    datasets: datasets.optional(),
    collectorDailyBudget: dailyBudget.optional(),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), 'aucun réglage fourni')

const keys = {
  consoDailyBudget: 'sync_conso_daily_budget',
  datasets: 'sync_datasets',
  collectorDailyBudget: 'sync_collector_daily_budget',
} as const

function parseStored<T>(schema: z.ZodType<T>, value: string | undefined, fallback: T): T {
  if (value === undefined) return fallback
  try {
    return schema.parse(JSON.parse(value))
  } catch {
    return fallback
  }
}

/** Reads its own keys only: a version 1 instance keeps secrets in the same table. */
export async function loadSyncSettings(db: D1Database): Promise<SyncSettings> {
  const { results } = await db
    .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)')
    .bind(keys.consoDailyBudget, keys.datasets, keys.collectorDailyBudget)
    .all<{ key: string; value: string }>()
  const stored = new Map(results.map((row) => [row.key, row.value]))
  return {
    consoDailyBudget: parseStored(
      dailyBudget,
      stored.get(keys.consoDailyBudget),
      DEFAULT_SYNC_SETTINGS.consoDailyBudget,
    ),
    datasets: parseStored(datasets, stored.get(keys.datasets), DEFAULT_SYNC_SETTINGS.datasets),
    collectorDailyBudget: parseStored(
      dailyBudget,
      stored.get(keys.collectorDailyBudget),
      DEFAULT_SYNC_SETTINGS.collectorDailyBudget,
    ),
  }
}

/** Writes the settings that were sent. The others keep their value, or their default. */
export async function saveSyncSettings(db: D1Database, patch: Partial<SyncSettings>): Promise<void> {
  const upsert = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?1, ?2)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  )
  const writes = (Object.keys(keys) as (keyof SyncSettings)[])
    .filter((name) => patch[name] !== undefined)
    .map((name) => upsert.bind(keys[name], JSON.stringify(patch[name])))
  if (writes.length > 0) await db.batch(writes)
}
