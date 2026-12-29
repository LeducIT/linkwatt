import * as z from 'zod'
import { addDays, parisToday } from '../../domain/dates'
import type { TempoColor } from '../../domain/tariff'
import type { Enrichment } from './enrich'

/** Days asked for in one call. An older history is completed over the next runs. */
const DAYS_PER_CALL = 60
const HISTORY_DAYS = 3 * 366

// `codeJour` is 0 while the colour of a day is not known.
const colors: Record<number, TempoColor | undefined> = { 1: 'blue', 2: 'white', 3: 'red' }
const answer = z.array(z.object({ dateJour: z.iso.date(), codeJour: z.int() }))

/**
 * Tempo colours from api-couleur-tempo.fr, a free community API without a key. Only for
 * instances with a Tempo tariff: the days with consumption that have no colour, and tomorrow.
 *
 * TODO: RTE publishes the official calendar, but its API needs an account and OAuth2
 * credentials. Offer it as an alternative if this source stops.
 */
export function tempo(db: D1Database, now: Date): Enrichment {
  return {
    dataset: 'tempo',
    service: 'tempo',
    plan: async () => {
      const today = parisToday(now)
      // The first night of a day has the colour of the day before.
      const { results } = await db
        .prepare(
          `WITH RECURSIVE bounds AS (
             SELECT max(first, ?2, COALESCE((SELECT date(min(date), '-1 day') FROM day), ?1)) AS first
             FROM (SELECT date(min(valid_from), '-1 day') AS first FROM tariff WHERE kind = 'tempo')
             WHERE first IS NOT NULL
           ), dates (date) AS (
             SELECT ?1 FROM bounds
             UNION ALL
             SELECT date(dates.date, '-1 day') FROM dates, bounds WHERE dates.date > bounds.first
           )
           SELECT date FROM dates WHERE date NOT IN (SELECT date FROM tempo)
           ORDER BY date DESC LIMIT ?3`,
        )
        .bind(addDays(today, 1), addDays(today, -HISTORY_DAYS), DAYS_PER_CALL)
        .all<{ date: string }>()
      if (results.length === 0) return null
      const url = new URL('https://www.api-couleur-tempo.fr/api/joursTempo')
      for (const { date } of results) url.searchParams.append('dateJour[]', date)
      return url
    },
    store: (body) => {
      const rows = answer.parse(body).flatMap(({ dateJour, codeJour }) => {
        const color = colors[codeJour]
        return color ? [[dateJour, color]] : []
      })
      // Without this, an ignored filter would answer with every day since 2019.
      if (rows.length > DAYS_PER_CALL) throw new Error('Réponse Tempo trop longue')
      return [
        db
          .prepare(
            `INSERT INTO tempo (date, color)
             SELECT value ->> 0, value ->> 1 FROM json_each(?1) WHERE true
             ON CONFLICT (date) DO UPDATE SET color = excluded.color`,
          )
          .bind(JSON.stringify(rows)),
      ]
    },
  }
}
