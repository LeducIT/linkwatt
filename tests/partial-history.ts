import { addDays, dayBounds, eachDate, parisClock } from '../src/domain/dates'
import type { Readings } from '../src/domain/readings'
import { refreshDays } from '../src/worker/consumption/store'
import { ingest } from '../src/worker/ingest'

/**
 * An invented home whose history is incomplete in every way the dashboard has to explain. Shared
 * by the API tests and the browser tests. `NOW` is the clock that goes with it.
 *
 * - No reading before 6 October 2025, and no tariff before 1 November 2025.
 * - No reading at all from 10 to 21 December 2025, nor from 8 to 10 April 2026.
 * - Load curve from 14 April 2026 only. Highest power from 12 April 2026 only.
 * - 2 April 2026 really used nothing.
 * - 22 April 2026 has 14 hours of curve and no daily total. 7 May has 18 hours and a total.
 * - 9 May 2026, the day before `NOW`, has not been published yet.
 */
export const TODAY = '2026-05-10'
export const NOW = TODAY + 'T10:00:00Z'
export const FIRST_DAY = '2025-10-06'
export const FIRST_CURVE = '2026-04-14'
export const TARIFF_FROM = '2025-11-01'
const LAST_DAY = '2026-05-08'

const between = (date: string, first: string, last: string) => date >= first && date <= last
const isGap = (date: string) =>
  between(date, '2025-12-10', '2025-12-21') || between(date, '2026-04-08', '2026-04-10')

/** A steady pattern, so that expected figures stay simple: heating in winter, a peak at night. */
const watts = (date: string, hour: number) => {
  const season = date < '2026-03-01' ? 260 : date < '2026-04-01' ? 160 : 60
  const day = 40 * (Number(date.slice(8)) % 5)
  const shape = hour < 6 ? 180 : hour < 9 ? 620 : hour < 18 ? 340 : hour < 22 ? 960 : 420
  return shape + season + day
}
const total = (date: string) =>
  date === '2026-04-02'
    ? 0
    : Array.from({ length: 24 }, (_, hour) => watts(date, hour)).reduce((sum, w) => sum + w, 0)

/** Hours that have a load curve on a day. */
function covered(date: string, hour: number) {
  if (date === '2026-04-22') return hour < 14
  if (date === '2026-05-07') return hour < 9 || hour >= 15
  return true
}

export async function storePartialHistory(db: D1Database): Promise<void> {
  const store = (readings: Readings) =>
    ingest(db, {
      id: 'file',
      datasets: Object.keys(readings) as (keyof Readings)[],
      read: async () => readings,
    })
  const days = eachDate(FIRST_DAY, addDays(LAST_DAY, 1)).filter((date) => !isGap(date))
  await store({
    daily: days.filter((date) => date !== '2026-04-22').map((date) => ({ date, wh: total(date) })),
    max_power: days
      .filter((date) => date >= '2026-04-12')
      .map((date) => ({ date, va: 3000 + 110 * Number(date.slice(8)), at: date + ' 19:30:00' })),
  })
  const curve = days
    .filter((date) => date >= FIRST_CURVE)
    .flatMap((date) => {
      const { start, end } = dayBounds(date)
      const hours = Array.from({ length: (end - start) / 1800 }, (_, i) => start + i * 1800)
      return hours
        .filter((at) => covered(date, Math.floor(parisClock(at).minute / 60)))
        .map((startUtc) => ({
          startUtc,
          minutes: 30,
          wh: watts(date, Math.floor(parisClock(startUtc).minute / 60)) / 2,
        }))
    })
  await store({ load_curve: curve })

  await db.batch(
    [
      `INSERT INTO tariff VALUES (1, '${TARIFF_FROM}', 'hphc', 6, 15)`,
      "INSERT INTO tariff_price VALUES (1, 'hp', 0.3), (1, 'hc', 0.2)",
      'INSERT INTO tariff_off_peak VALUES (1, 1320, 360)',
    ].map((sql) => db.prepare(sql)),
  )
  const weather = eachDate('2026-03-01', addDays(LAST_DAY, 1)).map((date) => [
    date,
    6 + Number(date.slice(5, 7)) + (Number(date.slice(8)) % 7),
  ])
  await db
    .prepare(
      'INSERT INTO weather (date, tmean) SELECT value ->> 0, value ->> 1 FROM json_each(?1) WHERE true',
    )
    .bind(JSON.stringify(weather))
    .run()
  while ((await refreshDays(db)) > 0);
}

/**
 * The external collector came this morning. It has already asked for the December gap, Enedis has
 * no highest power for that winter, and the rest of the history has not been asked for.
 */
export async function storeCollector(db: D1Database, lastSeen = NOW): Promise<void> {
  await db.batch([
    db.prepare("INSERT INTO settings (key, value) VALUES ('collector_last_seen', ?1)").bind(lastSeen),
    db.prepare(
      `INSERT INTO conso_unavailable (dataset, reason, start, end_exclusive, recheck_on)
       VALUES ('max_power', 'no_data', '2025-12-01', '2026-02-01', '2026-07-01')`,
    ),
    db
      .prepare(
        `INSERT INTO sync_job_day
           (dataset, date, status, last_attempt_at, collector_attempts, collector_next_on)
         SELECT 'daily', value, 'missing', '2026-05-01T08:43:00Z', 1, '2026-05-31' FROM json_each(?1)`,
      )
      .bind(JSON.stringify(eachDate('2025-12-10', '2025-12-22'))),
  ])
}
