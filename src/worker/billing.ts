import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import * as z from 'zod'
import {
  DEFAULT_WARNING_MULTIPLE,
  isAmount,
  planProblem,
  type BillingPlan,
  type Paid,
  type PlanProblem,
} from '../domain/billing'
import { billingRanges, forecastBilling } from '../domain/billing-forecast'
import { isValidIsoDate, parisToday } from '../domain/dates'
import type { History } from '../domain/periods'
import type { AppEnv } from './auth/middleware'
import { isJsonContentType } from './auth/routes'
import { rounded } from './consumption/routes'
import { loadHistory } from './consumption/store'

/** A plan with the most instalments takes about 5 KiB. */
const MAX_PLAN_BYTES = 16 * 1024

const day = z
  .string()
  .refine((value) => isValidIsoDate(value) && value >= '2000-01-01', 'date AAAA-MM-JJ attendue')
const planBody = z.strictObject({
  supplier: z
    .string()
    .trim()
    .max(80)
    // SQLite's length() stops at NUL, so the table's CHECK would fail with a 500.
    .refine((value) => !/\p{Cc}/u.test(value), 'caractères non autorisés')
    .nullish()
    .transform((value) => value || null),
  periodStart: day,
  trueUpDate: day,
  estimatedKwh: z.number().positive().max(1_000_000),
  warningMultiple: z.number().min(0.1).max(100).default(DEFAULT_WARNING_MULTIPLE),
  usageSince: day.nullish().transform((value) => value ?? null),
  instalments: z.array(
    z.strictObject({
      date: day,
      amountEur: z.number().refine(isAmount, 'montant positif en euros et centimes attendu'),
      paid: z
        .boolean()
        .nullish()
        .transform((value): Paid => value ?? null),
    }),
  ),
})

const problems: Record<PlanProblem, string> = {
  period: 'la régularisation doit suivre le début de période',
  periodLength: 'période de plus de 400 jours',
  noInstalment: 'au moins une échéance attendue',
  tooManyInstalments: 'trop d’échéances',
  duplicateInstalment: 'deux échéances à la même date',
  instalmentOutside: 'échéance hors de la période',
  usageSinceFuture: 'usageSince dans le futur',
}

async function loadPlan(db: D1Database): Promise<BillingPlan | null> {
  const [plans, instalments] = await db.batch([
    db.prepare(
      `SELECT supplier, period_start AS periodStart, true_up_date AS trueUpDate,
         estimated_kwh AS estimatedKwh, warning_multiple AS warningMultiple, usage_since AS usageSince
       FROM billing_plan WHERE id = 1`,
    ),
    db.prepare(
      `SELECT date, amount_eur AS amountEur, paid FROM billing_instalment WHERE plan_id = 1
       ORDER BY date`,
    ),
  ])
  const plan = plans.results[0] as Omit<BillingPlan, 'instalments'> | undefined
  if (!plan) return null
  const rows = instalments.results as { date: string; amountEur: number; paid: 0 | 1 | null }[]
  return {
    ...plan,
    instalments: rows.map((row) => ({ ...row, paid: row.paid === null ? null : row.paid === 1 })),
  }
}

/** Replaces the whole plan in one transaction: a reader never sees half of it. */
async function savePlan(db: D1Database, plan: BillingPlan): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO billing_plan
           (id, supplier, period_start, true_up_date, estimated_kwh, warning_multiple, usage_since)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (id) DO UPDATE SET supplier = excluded.supplier,
           period_start = excluded.period_start, true_up_date = excluded.true_up_date,
           estimated_kwh = excluded.estimated_kwh, warning_multiple = excluded.warning_multiple,
           usage_since = excluded.usage_since`,
      )
      .bind(
        plan.supplier,
        plan.periodStart,
        plan.trueUpDate,
        plan.estimatedKwh,
        plan.warningMultiple,
        plan.usageSince,
      ),
    db.prepare('DELETE FROM billing_instalment WHERE plan_id = 1'),
    db
      .prepare(
        `INSERT INTO billing_instalment (plan_id, date, amount_eur, paid)
         SELECT 1, value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1)`,
      )
      .bind(JSON.stringify(plan.instalments.map((row) => [row.date, row.amountEur, row.paid]))),
  ])
}

async function loadBillingHistory(db: D1Database, plan: BillingPlan, today: string): Promise<History> {
  const parts: History[] = []
  for (const range of billingRanges(plan, today)) {
    parts.push(await loadHistory(db, range, { withPower: false }))
  }
  if (parts.length === 1) return parts[0]
  return {
    ...parts[0],
    days: new Map(parts.flatMap(({ days }) => [...days])),
    pricing: {
      tariffs: parts[0].pricing.tariffs,
      colors: new Map(parts.flatMap(({ pricing }) => [...pricing.colors])),
    },
  }
}

/** Errors name the field and the rule, never the value. Nothing here is logged. */
async function replacePlan(c: Context<AppEnv>): Promise<Response> {
  if (!isJsonContentType(c.req.header('content-type')))
    return c.json({ error: 'Type de contenu application/json requis' }, 415)
  const parsed = planBody.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((issue) =>
        issue.code === 'unrecognized_keys'
          ? 'champ inconnu'
          : `${issue.path.join('.') || 'plan'} : ${issue.code === 'custom' ? issue.message : 'valeur invalide'}`,
      )
    return c.json({ error: `Plan de facturation invalide (${details.join(' ; ')})` }, 400)
  }
  const plan: BillingPlan = {
    ...parsed.data,
    instalments: parsed.data.instalments.toSorted((a, b) => (a.date < b.date ? -1 : 1)),
  }
  const problem = planProblem(plan, parisToday())
  if (problem)
    return c.json({ error: `Plan de facturation invalide (${problems[problem]})`, problem }, 400)
  await savePlan(c.env.DB, plan)
  return c.json({ ok: true, instalments: plan.instalments.length })
}

/**
 * Billing data is private. `authMiddleware` requires Access for all of it, except that a `billing`
 * token can replace the plan through `/api/ingest/billing`. No Bearer token can read it.
 */
export function registerBillingRoutes(app: Hono<AppEnv>): void {
  const smallBody = bodyLimit({
    maxSize: MAX_PLAN_BYTES,
    onError: (c) => c.json({ error: 'Plan de facturation trop volumineux' }, 413),
  })

  // The route policy already says so. Checked again, because this is financial data.
  for (const path of ['/api/billing', '/api/settings/billing']) {
    app.use(path, async (c, next) => {
      if (c.get('auth')?.kind !== 'access')
        return c.json({ error: 'Authentification Cloudflare Access requise' }, 403)
      await next()
    })
  }

  app.get('/api/settings/billing', async (c) => c.json({ plan: await loadPlan(c.env.DB) }))
  app.put('/api/settings/billing', smallBody, replacePlan)
  app.put('/api/ingest/billing', smallBody, replacePlan)
  app.delete('/api/settings/billing', async (c) => {
    // Instalments go with their plan.
    await c.env.DB.prepare('DELETE FROM billing_plan').run()
    return c.json({ ok: true })
  })

  app.get('/api/billing', async (c) => {
    if (Object.keys(c.req.query()).length > 0) return c.json({ error: 'Paramètre inconnu' }, 400)
    const plan = await loadPlan(c.env.DB)
    if (!plan) return c.json({ plan: null, forecast: null })
    const today = parisToday()
    const forecast = forecastBilling(plan, today, await loadBillingHistory(c.env.DB, plan, today))
    return rounded(c, { plan, forecast })
  })
}
