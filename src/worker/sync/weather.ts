import * as z from 'zod'
import { eachDate, parisToday } from '../../domain/dates'
import type { Bindings } from '../auth/middleware'
import { gapWindow } from './days'
import type { Enrichment } from './enrich'

function coordinate(value: string | undefined, max: number): number | null {
  if (!value?.trim()) return null
  const number = Number(value)
  return Number.isFinite(number) && Math.abs(number) <= max ? number : null
}

/** Two decimals, about 1 km: enough for a temperature, without giving away an address. */
function rounded(latitude: string | undefined, longitude: string | undefined) {
  const lat = coordinate(latitude, 90)
  const lon = coordinate(longitude, 180)
  return lat === null || lon === null ? null : { lat: lat.toFixed(2), lon: lon.toFixed(2) }
}

/** Coordinates saved on the settings page win over the `WEATHER_LAT` and `WEATHER_LON` secrets. */
async function readLocation(db: D1Database, env: Bindings) {
  const { results } = await db
    .prepare("SELECT key, value FROM settings WHERE key IN ('latitude', 'longitude')")
    .all<{ key: string; value: string }>()
  const saved = new Map(results.map((row) => [row.key, row.value]))
  return (
    rounded(saved.get('latitude'), saved.get('longitude')) ?? rounded(env.WEATHER_LAT, env.WEATHER_LON)
  )
}

const temperatures = z.array(z.number().nullable())
const answer = z.object({
  daily: z.object({
    time: z.array(z.iso.date()),
    temperature_2m_mean: temperatures,
    temperature_2m_min: temperatures,
    temperature_2m_max: temperatures,
  }),
})

/** Daily temperatures from Open-Meteo, for the days that lack them in the last two weeks. */
export function weather(db: D1Database, env: Bindings, now: Date): Enrichment {
  return {
    dataset: 'weather',
    service: 'open_meteo',
    plan: async () => {
      const location = await readLocation(db, env)
      if (!location) return null
      const { start, endExclusive } = gapWindow(parisToday(now))
      const { results } = await db
        .prepare(
          `SELECT value AS date FROM json_each(?1)
           WHERE value NOT IN (SELECT date FROM weather WHERE tmean IS NOT NULL) ORDER BY value`,
        )
        .bind(JSON.stringify(eachDate(start, endExclusive)))
        .all<{ date: string }>()
      if (results.length === 0) return null
      const url = new URL('https://api.open-meteo.com/v1/forecast')
      url.searchParams.set('latitude', location.lat)
      url.searchParams.set('longitude', location.lon)
      url.searchParams.set('daily', 'temperature_2m_mean,temperature_2m_min,temperature_2m_max')
      url.searchParams.set('timezone', 'Europe/Paris')
      url.searchParams.set('start_date', results[0].date)
      url.searchParams.set('end_date', results[results.length - 1].date)
      return url
    },
    store: (body) => {
      const { daily } = answer.parse(body)
      const rows = daily.time
        .map((date, i) => [
          date,
          daily.temperature_2m_mean[i] ?? null,
          daily.temperature_2m_min[i] ?? null,
          daily.temperature_2m_max[i] ?? null,
        ])
        .filter(([, tmean]) => tmean !== null)
      return [
        db
          .prepare(
            `INSERT INTO weather (date, tmean, tmin, tmax)
             SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?1) WHERE true
             ON CONFLICT (date) DO UPDATE SET
               tmean = excluded.tmean, tmin = excluded.tmin, tmax = excluded.tmax`,
          )
          .bind(JSON.stringify(rows)),
      ]
    },
  }
}
