import type { DayRecord, Pricing } from '../../domain/cost'
import { addDays, dayBounds } from '../../domain/dates'
import type { Interval } from '../../domain/intervals'
import type { DateRange, History, PowerRecord } from '../../domain/periods'
import { rollupDay } from '../../domain/rollup'
import { offPeakOf, tariffAt, type Bucket, type Tariff, type TempoColor } from '../../domain/tariff'
import type { DayWeather } from '../../domain/weather'

/** Enough for one bundle of hourly points, or one 7-day Conso API call. About 480 intervals. */
export const MAX_DAYS_PER_REFRESH = 10

export async function loadTariffs(db: D1Database): Promise<Tariff[]> {
  const { results } = await db
    .prepare(
      `SELECT valid_from, kind, subscribed_kva, subscription_eur_month,
         (SELECT json_group_object(bucket, eur_per_kwh) FROM tariff_price WHERE tariff_id = id) AS prices,
         (SELECT json_group_array(json_object('start', start_minute, 'end', end_minute))
            FROM tariff_off_peak WHERE tariff_id = id) AS off_peak
       FROM tariff ORDER BY valid_from`,
    )
    .all<{
      valid_from: string
      kind: Tariff['kind']
      subscribed_kva: number
      subscription_eur_month: number
      prices: string
      off_peak: string
    }>()
  return results.map((row) => ({
    validFrom: row.valid_from,
    kind: row.kind,
    subscribedKva: row.subscribed_kva,
    subscriptionEurMonth: row.subscription_eur_month,
    prices: JSON.parse(row.prices) as Partial<Record<Bucket, number>>,
    offPeak: JSON.parse(row.off_peak) as Tariff['offPeak'],
  }))
}

type DayRow = {
  date: string
  official_wh: number | null
  curve_wh: number | null
  hp_wh: number | null
  hc_wh: number | null
  early_hc_wh: number | null
  baseload_w: number | null
  covered_minutes: number
  expected_minutes: number
  off_peak: string | null
  stale: 0 | 1
}

function toRecord(row: DayRow): DayRecord {
  return {
    date: row.date,
    officialWh: row.official_wh,
    curveWh: row.curve_wh,
    hpWh: row.hp_wh,
    hcWh: row.hc_wh,
    earlyHcWh: row.early_hc_wh,
    baseloadW: row.baseload_w,
    coveredMinutes: row.covered_minutes,
    expectedMinutes: row.expected_minutes,
    offPeakKey: row.off_peak,
    stale: row.stale === 1,
  }
}

/**
 * Reads what the aggregates of a range need: one row per day and per table, no interval. Highest
 * powers can be left out when only energy and cost matter.
 */
export async function loadHistory(
  db: D1Database,
  range: DateRange,
  { withPower = true } = {},
): Promise<History> {
  const tariffs = await loadTariffs(db)
  const select = (sql: string, start = range.start) => db.prepare(sql).bind(start, range.endExclusive)
  const statements = [
    select(
      `SELECT date, official_wh, curve_wh, hp_wh, hc_wh, early_hc_wh, baseload_w, covered_minutes,
         expected_minutes, off_peak, curve_rev <> rollup_rev AS stale
       FROM day WHERE date >= ?1 AND date < ?2 ORDER BY date`,
    ),
    // LIMIT 0 keeps the place of the result without reading a row.
    select(
      `SELECT date, va, measured_at AS at FROM max_power WHERE date >= ?1 AND date < ?2
       ORDER BY date ${withPower ? '' : 'LIMIT 0'}`,
    ),
  ]
  if (tariffs.some((tariff) => tariff.kind === 'tempo')) {
    // The first night belongs to the Tempo day before.
    statements.push(
      select('SELECT date, color FROM tempo WHERE date >= ?1 AND date < ?2', addDays(range.start, -1)),
    )
  }
  const [days, power, tempo] = await db.batch(statements)
  return {
    days: new Map((days.results as DayRow[]).map((row) => [row.date, toRecord(row)])),
    power: new Map((power.results as PowerRecord[]).map((row) => [row.date, row])),
    pricing: { tariffs, colors: tempoColors(tempo?.results) },
  }
}

/** `tempo.color` has no constraint: an unexpected value counts as an unknown colour. */
function tempoColors(rows: unknown[] = []): Pricing['colors'] {
  const colors = new Map<string, TempoColor>()
  for (const { date, color } of rows as { date: string; color: string }[]) {
    if (color === 'blue' || color === 'white' || color === 'red') colors.set(date, color)
  }
  return colors
}

export async function loadWeather(db: D1Database, range: DateRange): Promise<DayWeather[]> {
  const { results } = await db
    .prepare('SELECT date, tmean, tmin, tmax FROM weather WHERE date >= ?1 AND date < ?2 ORDER BY date')
    .bind(range.start, range.endExclusive)
    .all<DayWeather>()
  return results
}

type IntervalRow = { date: string; start_utc: number; minutes: number; wh: number }

/** The load curve of some Paris days. Only for a few days at a time. */
export async function loadIntervals(db: D1Database, dates: string[]): Promise<Map<string, Interval[]>> {
  const bounds = dates.map((date) => {
    const { start, end } = dayBounds(date)
    return [date, start, end]
  })
  const { results } = await db
    .prepare(
      `SELECT d.value ->> 0 AS date, start_utc, minutes, wh
       FROM json_each(?1) AS d CROSS JOIN interval
       WHERE start_utc >= (d.value ->> 1) AND start_utc < (d.value ->> 2)
       ORDER BY start_utc`,
    )
    .bind(JSON.stringify(bounds))
    .all<IntervalRow>()
  const byDate = new Map<string, Interval[]>(dates.map((date) => [date, []]))
  for (const row of results) {
    byDate.get(row.date)!.push({ startUtc: row.start_utc, minutes: row.minutes, wh: row.wh })
  }
  return byDate
}

/**
 * Rolls up the most recent out-of-date days, and returns how many it read. A day is out of
 * date when its intervals changed, or when the off-peak ranges of its tariff did. Call
 * again until it returns 0 after a change that reaches far back, one invocation at a time.
 */
export async function refreshDays(db: D1Database, limit = MAX_DAYS_PER_REFRESH): Promise<number> {
  const tariffs = await loadTariffs(db)
  const versions = [null, ...tariffs].map((tariff, i) => [
    tariff?.validFrom ?? '0000-01-01',
    tariffs[i]?.validFrom ?? '9999-12-31',
    offPeakOf(tariff)?.key ?? null,
  ])
  const { results: outdated } = await db
    .prepare(
      `SELECT date, curve_rev FROM json_each(?1) AS v CROSS JOIN day
       WHERE date >= (v.value ->> 0) AND date < (v.value ->> 1) AND curve_rev > 0
         AND (curve_rev <> rollup_rev OR off_peak IS NOT (v.value ->> 2))
       ORDER BY date DESC LIMIT ?2`,
    )
    .bind(JSON.stringify(versions), limit)
    .all<{ date: string; curve_rev: number }>()
  if (outdated.length === 0) return 0

  const intervals = await loadIntervals(
    db,
    outdated.map((row) => row.date),
  )
  const rows = outdated.map(({ date, curve_rev }) => {
    const day = rollupDay(intervals.get(date)!, tariffAt(tariffs, date))
    return [
      date,
      curve_rev,
      day.curveWh,
      day.hpWh,
      day.hcWh,
      day.earlyHcWh,
      day.baseloadW,
      day.coveredMinutes,
      day.offPeakKey,
    ]
  })
  // An ingest may have written newer intervals since: its day then stays out of date.
  await db
    .prepare(
      `UPDATE day SET
         curve_wh = r.value ->> 2, hp_wh = r.value ->> 3, hc_wh = r.value ->> 4,
         early_hc_wh = r.value ->> 5, baseload_w = r.value ->> 6,
         covered_minutes = r.value ->> 7, off_peak = r.value ->> 8, rollup_rev = curve_rev
       FROM json_each(?1) AS r
       WHERE date = (r.value ->> 0) AND curve_rev = (r.value ->> 1)`,
    )
    .bind(JSON.stringify(rows))
    .run()
  return outdated.length
}
