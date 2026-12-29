import type { Hono } from 'hono'
import * as z from 'zod'
import { priceBands, type DashboardSettings } from '../domain/dashboard'
import { isValidIsoDate } from '../domain/dates'
import { offPeakOf, tariffKinds } from '../domain/tariff'
import type { AppEnv } from './auth/middleware'
import { loadTariffs, refreshDays } from './consumption/store'

const minute = z.int().min(0).max(1439)
const ranges = z
  .array(z.strictObject({ start: minute, end: minute }).refine(({ start, end }) => start !== end))
  .min(1)
  .refine((rows) => new Set(rows.map((row) => row.start)).size === rows.length)
const prices = z.partialRecord(
  z.enum([...priceBands.base, ...priceBands.hphc, ...priceBands.tempo]),
  z.number().nonnegative(),
)
const tariff = z.strictObject({
  validFrom: z.string().refine((value) => isValidIsoDate(value) && value >= '2000-01-01'),
  kind: z.enum(tariffKinds),
  subscribedKva: z.number().positive(),
  subscriptionEurMonth: z.number().nonnegative(),
  prices,
  offPeak: ranges.optional(),
})
const patch = z.strictObject({
  weather: z
    .strictObject({
      latitude: z.number().min(-90).max(90).nullable().optional(),
      longitude: z.number().min(-180).max(180).nullable().optional(),
    })
    .optional(),
  tariff: tariff.partial().required({ validFrom: true }).optional(),
})

type Change = NonNullable<z.output<typeof patch>['tariff']>

async function tariffWrites(db: D1Database, change: Change) {
  const previous = (await loadTariffs(db)).find((t) => t.validFrom === change.validFrom)
  const merged = tariff.safeParse({
    ...previous,
    ...change,
    offPeak: change.offPeak ?? (previous?.offPeak.length ? previous.offPeak : undefined),
    prices: { ...previous?.prices, ...change.prices },
  })
  if (!merged.success) return null
  const t = merged.data
  if (priceBands[t.kind].some((b) => t.prices[b] === undefined)) return null
  if (t.kind === 'hphc') {
    if (!t.offPeak) return null
    const minutes = t.offPeak.reduce((n, r) => n + ((1440 + r.end - r.start) % 1440), 0)
    if (minutes >= 1440 || minutes !== offPeakOf({ ...t, offPeak: t.offPeak })!.usualMinutes) return null
  }

  // Validate the merged version, but only write fields actually supplied. A concurrent
  // change to a different price or to the contract power must survive this patch.
  const statements = [
    db
      .prepare(
        `INSERT INTO tariff
    (valid_from, kind, subscribed_kva, subscription_eur_month) VALUES (?, ?, ?, ?)
    ON CONFLICT(valid_from) DO UPDATE SET kind = COALESCE(?, kind),
      subscribed_kva = COALESCE(?, subscribed_kva),
      subscription_eur_month = COALESCE(?, subscription_eur_month)`,
      )
      .bind(
        t.validFrom,
        t.kind,
        t.subscribedKva,
        t.subscriptionEurMonth,
        change.kind ?? null,
        change.subscribedKva ?? null,
        change.subscriptionEurMonth ?? null,
      ),
  ]
  if (change.prices)
    statements.push(
      db
        .prepare(
          `INSERT INTO tariff_price
      SELECT tariff.id, p.key, p.value FROM tariff, json_each(?1) p WHERE valid_from = ?2
      ON CONFLICT(tariff_id,bucket) DO UPDATE SET eur_per_kwh = excluded.eur_per_kwh`,
        )
        .bind(JSON.stringify(change.prices), t.validFrom),
    )
  if (change.offPeak)
    statements.push(
      db
        .prepare(
          'DELETE FROM tariff_off_peak WHERE tariff_id = (SELECT id FROM tariff WHERE valid_from = ?)',
        )
        .bind(t.validFrom),
      db
        .prepare(
          `INSERT INTO tariff_off_peak SELECT tariff.id, r.value ->> 'start', r.value ->> 'end'
      FROM tariff, json_each(?1) r WHERE valid_from = ?2`,
        )
        .bind(JSON.stringify(change.offPeak), t.validFrom),
    )
  return statements
}

export function registerSettingsRoutes(app: Hono<AppEnv>) {
  app.get('/api/settings/dashboard', async (c) => {
    const db = c.env.DB
    const { results } = await db
      .prepare("SELECT key,value FROM settings WHERE key IN ('latitude','longitude')")
      .all<{ key: string; value: string }>()
    const coordinate = (key: string) => {
      const row = results.find((r) => r.key === key)
      return row ? Number(row.value) : null
    }
    const jobs = await db
      .prepare('SELECT dataset,status,last_success_at AS lastSuccess FROM sync_job ORDER BY dataset')
      .all<DashboardSettings['jobs'][number]>()
    return c.json({
      weather: { latitude: coordinate('latitude'), longitude: coordinate('longitude') },
      tariffs: await loadTariffs(db),
      jobs: jobs.results,
    } satisfies DashboardSettings)
  })

  app.patch('/api/settings/dashboard', async (c) => {
    if (!c.req.header('content-type')?.match(/^application\/json\s*(;|$)/i))
      return c.json({ error: 'JSON attendu' }, 415)
    const result = patch.safeParse(await c.req.json().catch(() => null))
    if (!result.success) return c.json({ error: 'Paramètres invalides' }, 400)
    const { tariff, weather } = result.data
    const db = c.env.DB
    const writes = tariff ? await tariffWrites(db, tariff) : []
    if (!writes) return c.json({ error: 'Tarif incomplet ou plages invalides' }, 400)
    for (const [key, value] of Object.entries(weather ?? {})) {
      writes.push(
        value === null
          ? db.prepare('DELETE FROM settings WHERE key = ?').bind(key)
          : db
              .prepare(
                'INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
              )
              .bind(key, String(value)),
      )
    }
    if (!writes.length) return c.json({ error: 'Modification attendue' }, 400)
    await db.batch(writes)
    return c.json({ ok: true })
  })

  app.post('/api/settings/dashboard/refresh', async (c) =>
    c.json({ refreshed: await refreshDays(c.env.DB) }),
  )
}
