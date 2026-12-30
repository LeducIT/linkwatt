import {
  countMissing,
  type Availability,
  type CollectionStatus,
  type DayMark,
} from '../../domain/availability'
import { historyStart } from '../../domain/collection'
import { addDays, eachDate, parisToday } from '../../domain/dates'
import { periodKinds, periodRange, type DateRange, type PeriodKind } from '../../domain/periods'
import { meterDatasets, type MeterDataset } from '../../domain/readings'
import type { Bindings } from '../auth/middleware'
import { IGNORED_BAN_KEY, type Caller } from '../sync/budget'
import { collectorStatus } from '../sync/collector'
import { readConsoConfig } from '../sync/conso'
import { gapWindow, MAX_DAY_ATTEMPTS } from '../sync/days'
import { loadSyncSettings } from '../sync/settings'

/** Enedis usually publishes a day the next morning, sometimes a few days later. */
const RECENT_DAYS = 7

const HAS_ENERGY = '(official_wh IS NOT NULL OR curve_rev > 0)'
const HAS_CURVE = 'curve_rev > 0'
/** Same rule as the collector. A late rollup is not a missing curve. */
const WHOLE_CURVE =
  '(curve_rev > 0 AND (curve_rev <> rollup_rev OR covered_minutes >= expected_minutes))'

type JobRow = {
  dataset: MeterDataset
  status: 'idle' | 'ok' | 'error'
  source: string | null
  blocked_until: string | null
  blocked_by: Caller | null
}
type Source = { caller: Caller | null; status: CollectionStatus; failing: boolean; enabled: Set<string> }

/**
 * Who fetches data, if anyone does. Reads the settings and the job rows only:
 * `collectorCoverage()` would record a visit of the collector.
 */
async function findSource(env: Bindings, now: Date): Promise<Source> {
  const db = env.DB
  const [settings, { lastSeenAt, silent }, [jobs, ignored]] = await Promise.all([
    loadSyncSettings(db),
    collectorStatus(db, now),
    db.batch([
      db.prepare(
        `SELECT dataset, status, source, blocked_until, blocked_by FROM sync_job
         WHERE dataset IN ('daily', 'load_curve', 'max_power')`,
      ),
      db.prepare('SELECT value FROM settings WHERE key = ?1').bind(IGNORED_BAN_KEY),
    ]),
  ])
  const rows = jobs.results as JobRow[]
  const until = rows.find((job) => job.dataset === 'daily')?.blocked_until ?? null
  const banned = until !== null && until > now.toISOString()
  const byWorker = (rows.find((job) => job.dataset === 'daily')?.blocked_by ?? 'worker') === 'worker'
  const ban = {
    worker: banned,
    collector: banned && !(byWorker && until === (ignored.results as { value: string }[])[0]?.value),
  }
  const statusOf = (caller: Caller, budget: number): CollectionStatus =>
    budget === 0
      ? 'paused'
      : caller === 'collector' && silent
        ? 'silent'
        : ban[caller]
          ? 'blocked'
          : 'active'

  const callers: { caller: Caller; status: CollectionStatus }[] = []
  // The collector goes back further than the Worker, so it comes first.
  if (lastSeenAt !== null)
    callers.push({ caller: 'collector', status: statusOf('collector', settings.collectorDailyBudget) })
  if (readConsoConfig(env).missing.length === 0)
    callers.push({ caller: 'worker', status: statusOf('worker', settings.consoDailyBudget) })
  const { caller, status } = callers.find((one) => one.status === 'active') ??
    callers[0] ?? { caller: null, status: 'off' as const }
  const name = caller === 'worker' ? 'conso' : 'collector'
  return {
    caller,
    status,
    enabled: new Set(settings.datasets),
    failing:
      caller !== null &&
      rows.some(
        (job) =>
          settings.datasets.includes(job.dataset) && job.status === 'error' && job.source === name,
      ),
  }
}

/** The periods around an empty one that may still have data. A week can straddle two of each. */
function widerPeriods(kind: PeriodKind, { start, endExclusive }: DateRange) {
  return periodKinds.slice(periodKinds.indexOf(kind) + 1).flatMap((period) => {
    const starts = [start, addDays(endExclusive, -1)].map((date) => periodRange(period, date))
    return starts[0].start === starts[1].start
      ? [{ period, ...starts[0] }]
      : starts.map((range) => ({ period, ...range }))
  })
}

type GroupRow = { days: number; recent: 0 | 1 } & Record<`${MeterDataset}_mark`, DayMark> &
  Record<`${MeterDataset}_reach`, 0 | 1>

/**
 * What is stored around a period and why the rest is not. Read-only, without any call to Conso
 * API. Reads one row per day and per table, never `interval`; SQL does the counting, so that a
 * year costs the Worker no more than a day.
 */
export async function loadAvailability(
  env: Bindings,
  kind: PeriodKind,
  date: string,
  now = new Date(),
): Promise<Availability> {
  const db = env.DB
  const today = parisToday(now)
  const { start, endExclusive } = periodRange(kind, date)
  const source = await findSource(env, now)
  // Yesterday is the last day that can be missing.
  const elapsedEnd = endExclusive < today ? endExclusive : today

  const stored = (table: string, condition: string) =>
    db
      .prepare(
        `SELECT
           (SELECT date FROM ${table} WHERE ${condition} AND date <= ?3 ORDER BY date LIMIT 1) AS first,
           (SELECT date FROM ${table} WHERE ${condition} AND date <= ?3 ORDER BY date DESC LIMIT 1) AS last,
           (SELECT count(*) FROM ${table}
             WHERE ${condition} AND date >= ?1 AND date < ?2 AND date <= ?3) AS days`,
      )
      .bind(start, endExclusive, today)
  const reach = (dataset: MeterDataset) =>
    !source.enabled.has(dataset) || source.caller === null
      ? '9999-12-31'
      : source.caller === 'worker'
        ? gapWindow(today).start
        : historyStart(dataset, today)
  const tries = source.caller === 'worker' ? 'attempts' : 'collector_attempts'
  const giveUp = source.caller === 'worker' ? MAX_DAY_ATTEMPTS : Number.MAX_SAFE_INTEGER
  const mark = (dataset: MeterDataset, present: string) =>
    `CASE WHEN ${present} THEN 'present' ELSE coalesce(
       (SELECT max(reason) FROM conso_unavailable AS u WHERE u.dataset = '${dataset}'
          AND u.start <= d.value AND u.end_exclusive > d.value
          AND (u.recheck_on IS NULL OR u.recheck_on > ?2)),
       (SELECT CASE WHEN ${tries} >= ${giveUp} THEN 'given_up' WHEN ${tries} > 0 THEN 'asked' END
          FROM sync_job_day AS s WHERE s.dataset = '${dataset}' AND s.date = d.value),
       'never') END AS ${dataset}_mark`

  const [energy, loadCurve, maxPower, weather, near, groups] = await db.batch([
    stored('day', HAS_ENERGY),
    stored('day', HAS_CURVE),
    stored('max_power', '1'),
    stored('weather', 'tmean IS NOT NULL'),
    db
      .prepare(
        `SELECT
           (SELECT max(date) FROM (
              SELECT * FROM (SELECT date FROM day WHERE ${HAS_ENERGY} AND date < ?1 ORDER BY date DESC LIMIT 1)
              UNION ALL SELECT max(date) FROM max_power WHERE date < ?1)) AS previous,
           (SELECT min(date) FROM (
              SELECT * FROM (SELECT date FROM day
                WHERE ${HAS_ENERGY} AND date >= ?2 AND date <= ?3 ORDER BY date LIMIT 1)
              UNION ALL SELECT min(date) FROM max_power WHERE date >= ?2 AND date <= ?3)) AS next,
           (SELECT min(valid_from) FROM tariff) AS tariffFrom`,
      )
      .bind(start, endExclusive, today),
    db
      .prepare(
        `SELECT count(*) AS days, d.value >= ?3 AS recent,
           ${mark('daily', `day.official_wh IS NOT NULL`)}, d.value >= ?4 AS daily_reach,
           ${mark('load_curve', WHOLE_CURVE)}, d.value >= ?5 AS load_curve_reach,
           ${mark('max_power', 'p.date IS NOT NULL')}, d.value >= ?6 AS max_power_reach
         FROM json_each(?1) AS d
         LEFT JOIN day ON day.date = d.value
         LEFT JOIN max_power AS p ON p.date = d.value
         GROUP BY ${Array.from({ length: 7 }, (_, i) => i + 2).join(', ')}`,
      )
      .bind(
        JSON.stringify(eachDate(start, elapsedEnd)),
        today,
        addDays(today, -RECENT_DAYS),
        ...meterDatasets.map(reach),
      ),
  ])
  const one = <T>(result: D1Result) => result.results[0] as T
  const datasets = {
    energy: one<Availability['stored']['energy']>(energy),
    loadCurve: one<Availability['stored']['energy']>(loadCurve),
    maxPower: one<Availability['stored']['energy']>(maxPower),
    weather: one<Availability['stored']['energy']>(weather),
  }
  const days = Object.values(datasets)
  const firsts = days.flatMap(({ first }) => first ?? []).sort()
  const lasts = days.flatMap(({ last }) => last ?? []).sort()

  let wider: Availability['wider'] = []
  if (datasets.energy.days === 0 && kind !== 'year' && firsts.length > 0) {
    const around = widerPeriods(kind, { start, endExclusive })
    const counts = await db.batch(
      around.map((range) =>
        db
          .prepare(
            `SELECT count(*) AS days, max(date) AS date FROM day
             WHERE ${HAS_ENERGY} AND date >= ?1 AND date < ?2 AND date <= ?3`,
          )
          .bind(range.start, range.endExclusive, today),
      ),
    )
    wider = around.flatMap(({ period }, i) => {
      const { days, date } = one<{ days: number; date: string }>(counts[i])
      return days > 0 ? [{ period, date, days }] : []
    })
  }

  return {
    period: kind,
    start,
    endExclusive,
    first: firsts[0] ?? null,
    last: lasts.at(-1) ?? null,
    stored: datasets,
    ...one<Pick<Availability, 'previous' | 'next' | 'tariffFrom'>>(near),
    wider,
    collection: {
      status: source.status,
      failing: source.failing,
      missing: countMissing(
        (groups.results as GroupRow[]).map((row) => ({
          days: row.days,
          recent: row.recent === 1,
          daily: { mark: row.daily_mark, reach: row.daily_reach === 1 },
          load_curve: { mark: row.load_curve_mark, reach: row.load_curve_reach === 1 },
          max_power: { mark: row.max_power_mark, reach: row.max_power_reach === 1 },
        })),
        source.status,
      ),
    },
  }
}
