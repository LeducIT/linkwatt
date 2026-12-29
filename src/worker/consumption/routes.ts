import type { Context, Hono } from 'hono'
import * as z from 'zod'
import { BASELINE_DAYS, findAnomalies } from '../../domain/anomalies'
import { costIntervals } from '../../domain/cost'
import { addDays, isValidIsoDate, parisToday } from '../../domain/dates'
import { forecastMonth, forecastRange } from '../../domain/forecast'
import { periodKinds, summarize, summaryRange } from '../../domain/periods'
import { heatingDegreeDays } from '../../domain/weather'
import type { AppEnv } from '../auth/middleware'
import { loadHistory, loadIntervals, loadWeather } from './store'

const MAX_RECENT_DAYS = 92

const date = z
  .string()
  .refine((value) => isValidIsoDate(value) && value >= '2000-01-01', 'date AAAA-MM-JJ attendue')
  .refine((value) => value <= parisToday(), 'date future')
  .optional()

const summaryQuery = z.strictObject({
  period: z.enum(periodKinds, `valeur attendue : ${periodKinds.join(', ')}`).default('month'),
  date,
})
const forecastQuery = z.strictObject({})
const days = `nombre de 1 à ${MAX_RECENT_DAYS} attendu`
const recentDaysQuery = z.strictObject({
  date,
  days: z
    .string()
    .regex(/^\d{1,3}$/, days)
    .transform(Number)
    .refine((value) => value >= 1 && value <= MAX_RECENT_DAYS, days)
    .default(30),
})

function parseQuery<T extends z.ZodType>(c: Context<AppEnv>, schema: T) {
  const parsed = schema.safeParse(c.req.query())
  if (parsed.success) return { data: parsed.data as z.output<T> }
  const details = parsed.error.issues.map((issue) =>
    issue.code === 'unrecognized_keys'
      ? `paramètre inconnu : ${issue.keys.join(', ')}`
      : `${issue.path.join('.')} : ${issue.message}`,
  )
  return { error: `Paramètres invalides (${details.join(' ; ')})` }
}

/** Drops the floating-point noise of sums. Amounts keep a hundredth of a cent. */
function rounded(c: Context<AppEnv>, value: object): Response {
  const body = JSON.stringify(value, (_, item) =>
    typeof item === 'number' ? Math.round(item * 10_000) / 10_000 : item,
  )
  return c.body(body, 200, { 'Content-Type': 'application/json' })
}

/** Read-only aggregates. `authMiddleware` requires Access or a `read` token for each of them. */
export function registerConsumptionRoutes(app: Hono<AppEnv>): void {
  app.get('/api/summary', async (c) => {
    const { data, error } = parseQuery(c, summaryQuery)
    if (!data) return c.json({ error }, 400)
    const today = parisToday()
    const anchor = data.date ?? today
    const history = await loadHistory(c.env.DB, summaryRange(data.period, anchor))
    const summary = summarize(data.period, anchor, today, history)
    if (data.period !== 'day') return rounded(c, summary)
    const intervals = (await loadIntervals(c.env.DB, [anchor])).get(anchor)!
    return rounded(c, { ...summary, intervals: costIntervals(intervals, history.pricing) })
  })

  app.get('/api/forecast', async (c) => {
    const { data, error } = parseQuery(c, forecastQuery)
    if (!data) return c.json({ error }, 400)
    const today = parisToday()
    return rounded(c, forecastMonth(today, await loadHistory(c.env.DB, forecastRange(today))))
  })

  app.get('/api/anomalies', async (c) => {
    const { data, error } = parseQuery(c, recentDaysQuery)
    if (!data) return c.json({ error }, 400)
    const endExclusive = addDays(data.date ?? parisToday(), 1)
    const range = { start: addDays(endExclusive, -data.days), endExclusive }
    const history = await loadHistory(c.env.DB, {
      start: addDays(range.start, -BASELINE_DAYS),
      endExclusive,
    })
    return rounded(c, findAnomalies(range, history))
  })

  app.get('/api/weather', async (c) => {
    const { data, error } = parseQuery(c, recentDaysQuery)
    if (!data) return c.json({ error }, 400)
    const endExclusive = addDays(data.date ?? parisToday(), 1)
    const rows = await loadWeather(c.env.DB, { start: addDays(endExclusive, -data.days), endExclusive })
    return rounded(c, { days: rows.map((day) => ({ ...day, hdd: heatingDegreeDays(day) })) })
  })
}
