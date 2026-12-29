import { addDays, parisToday } from '../../domain/dates'
import { meterFingerprint } from '../../domain/meter'
import { meterDatasets, type MeterDataset } from '../../domain/readings'
import type { Bindings } from '../auth/middleware'
import { callConso } from './budget'
import { gapWindow, loadDayStates, MAX_DAY_ATTEMPTS, recordDays, type DayState } from './days'
import { claimMeter, OTHER_METER } from './meter'
import { loadSyncSettings } from './settings'

/**
 * Days that one retry may cover. Three half-hourly days are the 150 points that a request
 * is sized for (see `MAX_BUNDLE_POINTS`). Daily datasets have one point per day.
 */
const RETRY_SPAN: Record<MeterDataset, number> = { daily: 14, load_curve: 3, max_power: 14 }

export type ConsoConfig = { base: string; token: string; prm: string }

/** The connection to Conso API, or the names of the secrets that are missing or malformed. */
export function readConsoConfig(env: Bindings): { config?: ConsoConfig; missing: string[] } {
  const token = env.CONSO_API_TOKEN?.trim() ?? ''
  const prm = env.CONSO_PRM?.trim() ?? ''
  const missing: string[] = []
  if (!token) missing.push('CONSO_API_TOKEN')
  if (!/^\d{14}$/.test(prm)) missing.push('CONSO_PRM')
  return missing.length > 0 ? { missing } : { config: { base: env.CONSO_API_BASE, token, prm }, missing }
}

/**
 * Fetches yesterday, one call per dataset, then spends what is left of the day's budget on
 * recent missing days. Running it again on the same day repeats no request: a day that is
 * complete is not fetched, and one that was asked for today waits until tomorrow.
 */
export async function syncConso(
  db: D1Database,
  env: Bindings,
  now: Date,
  fetcher?: typeof fetch,
): Promise<void> {
  const { config } = readConsoConfig(env)
  if (!config) return
  const { consoDailyBudget: limit, datasets } = await loadSyncSettings(db)
  if (limit === 0) return
  if (!(await claimMeter(db, await meterFingerprint(config.prm)))) {
    await db
      .prepare(
        `UPDATE sync_job SET status = 'error', source = 'conso', last_attempt_at = ?1, last_error = ?2
         WHERE dataset IN (SELECT value FROM json_each(?3))`,
      )
      .bind(now.toISOString(), OTHER_METER, JSON.stringify(meterDatasets))
      .run()
    return
  }

  const today = parisToday(now)
  const yesterday = addDays(today, -1)
  const todo = (await loadDayStates(db, datasets, gapWindow(today))).filter(
    (day) =>
      day.state !== 'ok' &&
      (day.lastAttemptAt === null || parisToday(new Date(day.lastAttemptAt)) !== today),
  )

  const failed = new Set<MeterDataset>()
  /** Returns false when the run must stop. */
  const request = async (days: DayState[]): Promise<boolean> => {
    const { dataset, date: start } = days[0]
    const endExclusive = addDays(days[days.length - 1].date, 1)
    const call = await callConso(
      db,
      { ...config, dataset, start, end: endExclusive },
      { limit, now, fetcher },
    )
    if (call.outcome === 'refused') return false
    const asked = new Set(days.map((day) => day.date))
    if (call.outcome === 'failed') {
      await recordDays(
        db,
        dataset,
        days.map(({ date }) => ({ date, status: 'error' as const })),
        { at: now, error: call.message, counted: !call.fatal },
      )
      failed.add(dataset)
      return !call.fatal
    }
    const after = (await loadDayStates(db, [dataset], { start, endExclusive })).filter((day) =>
      asked.has(day.date),
    )
    await recordDays(
      db,
      dataset,
      after.map(({ date, state }) => ({
        date,
        status: state === 'ok' || state === 'partial' ? state : 'missing',
      })),
      { at: now, counted: true },
    )
    return true
  }

  for (const day of todo.filter(({ date }) => date === yesterday)) {
    if (!(await request([day]))) return
  }

  let gaps = todo.filter(({ date, attempts }) => date < yesterday && attempts < MAX_DAY_ATTEMPTS)
  while (gaps.length > 0) {
    const [oldest] = gaps
    const end = addDays(oldest.date, RETRY_SPAN[oldest.dataset])
    const batch = gaps.filter(({ dataset, date }) => dataset === oldest.dataset && date < end)
    if (!failed.has(oldest.dataset) && !(await request(batch))) return
    gaps = gaps.filter((day) => !batch.includes(day))
  }
}
