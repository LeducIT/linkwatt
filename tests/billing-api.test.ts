import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { generateInstalments, type BillingPlan } from '../src/domain/billing'
import type { BillingForecast } from '../src/domain/billing-forecast'
import { addDays, eachDate } from '../src/domain/dates'
import { routePolicy } from '../src/worker/auth/policy'
import { createApiToken, listApiTokens, revokeApiToken } from '../src/worker/auth/tokens'
import { migrate, startWorker } from './worker-env'

// Invented plan and readings.
const TODAY = '2026-03-01'
const plan = {
  supplier: 'Fournisseur Exemple',
  periodStart: '2025-09-01',
  trueUpDate: '2026-09-01',
  estimatedKwh: 3650,
  warningMultiple: 2.5,
  usageSince: '2025-10-01',
  instalments: generateInstalments('2025-09-05', 11, 60.5).map((row, i) => ({
    ...row,
    paid: [true, false][i] ?? null,
  })),
} satisfies BillingPlan

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
beforeAll(async () => {
  worker = await startWorker({ bindings: { DEV_AUTH_BYPASS: '1' }, now: TODAY + 'T10:00:00Z' })
  db = worker.db
  await migrate(db)
}, 60_000)
beforeEach(() =>
  db.batch(['billing_plan', 'day', 'tariff', 'api_token'].map((t) => db.prepare('DELETE FROM ' + t))),
)
afterAll(() => worker?.stop())

const settings = '/api/settings/billing'
const push = '/api/ingest/billing'
const call = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  worker.mf.dispatchFetch('http://localhost' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const stored = async () => ((await (await call(settings)).json()) as { plan: BillingPlan | null }).plan

describe('plan storage', () => {
  it('replaces the whole plan, as many times as asked', async () => {
    expect(await stored()).toBeNull()
    for (let i = 0; i < 2; i++) {
      const res = await call(settings, 'PUT', plan)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, instalments: 11 })
      expect(await stored()).toEqual(plan)
    }
    // Optional fields left out go back to their defaults. Order does not matter.
    const { supplier, warningMultiple, usageSince, instalments, ...required } = plan
    const short = [instalments[3], instalments[1]].map(({ date, amountEur }) => ({ date, amountEur }))
    expect((await call(settings, 'PUT', { ...required, instalments: short })).status).toBe(200)
    expect(await stored()).toEqual({
      ...required,
      supplier: null,
      warningMultiple: 2,
      usageSince: null,
      instalments: [short[1], short[0]].map((row) => ({ ...row, paid: null })),
    })
  })

  it('removes the plan and its instalments', async () => {
    await call(settings, 'PUT', plan)
    expect((await call(settings, 'DELETE')).status).toBe(200)
    expect(await stored()).toBeNull()
    expect(await db.prepare('SELECT count(*) AS n FROM billing_instalment').first('n')).toBe(0)
    expect((await call(settings, 'DELETE')).status).toBe(200)
  })

  const [first] = plan.instalments
  it.each<[string, unknown]>([
    ['no body', undefined],
    ['an array', []],
    ['an unknown field', { ...plan, iban: 'x' }],
    ['a missing field', { ...plan, estimatedKwh: undefined }],
    ['an impossible date', { ...plan, periodStart: '2025-02-30' }],
    ['a reversed period', { ...plan, trueUpDate: '2025-08-01' }],
    ['a period that is too long', { ...plan, trueUpDate: '2027-09-01' }],
    ['no consumption', { ...plan, estimatedKwh: 0 }],
    ['a zero threshold', { ...plan, warningMultiple: 0 }],
    ['a future usage date', { ...plan, usageSince: '2026-03-02' }],
    ['a control character', { ...plan, supplier: 'a\u0000b' }],
    ['a long supplier', { ...plan, supplier: 'a'.repeat(81) }],
    ['no instalment', { ...plan, instalments: [] }],
    ['too many instalments', { ...plan, instalments: generateDays(61) }],
    ['twice the same date', { ...plan, instalments: [first, first] }],
    ['an instalment on the true-up', { ...plan, instalments: [{ ...first, date: '2026-09-01' }] }],
    ['a negative amount', { ...plan, instalments: [{ ...first, amountEur: -1 }] }],
    ['a fraction of a cent', { ...plan, instalments: [{ ...first, amountEur: 1.005 }] }],
    ['an amount as text', { ...plan, instalments: [{ ...first, amountEur: '60' }] }],
    ['a paid flag as a number', { ...plan, instalments: [{ ...first, paid: 1 }] }],
  ])('refuses %s and keeps the plan', async (_, body) => {
    await call(settings, 'PUT', plan)
    const res = await call(settings, 'PUT', body)
    expect(res.status).toBe(400)
    // The answer names what is wrong, without repeating private values.
    expect(await res.text()).not.toMatch(/iban|60\.5|Fournisseur|2026-09|1\.005/)
    expect(await stored()).toEqual(plan)
  })

  it('refuses another content type, a huge body and a cross-site write', async () => {
    expect((await call(settings, 'PUT', plan, { 'Content-Type': 'text/plain' })).status).toBe(415)
    expect((await call(settings, 'PUT', { ...plan, supplier: 'a'.repeat(20_000) })).status).toBe(413)
    const origin = { Origin: 'https://example.org' }
    expect((await call(settings, 'PUT', plan, origin)).status).toBe(403)
    expect((await call(settings, 'DELETE', undefined, origin)).status).toBe(403)
    expect(await stored()).toBeNull()
  })

  it('keeps the previous plan when a write fails half way', async () => {
    await call(settings, 'PUT', plan)
    await db.prepare('ALTER TABLE billing_instalment RENAME TO away').run()
    try {
      expect((await call(settings, 'PUT', { ...plan, estimatedKwh: 1 })).status).toBe(500)
    } finally {
      await db.prepare('ALTER TABLE away RENAME TO billing_instalment').run()
    }
    expect(await stored()).toEqual(plan)
  })
})

function generateDays(count: number) {
  return eachDate('2025-09-01', addDays('2025-09-01', count)).map((date) => ({ date, amountEur: 1 }))
}

describe('authentication', () => {
  const bearer = async (scope: 'read' | 'push' | 'billing') => {
    const { token, record } = await createApiToken(db, { name: scope, scope })
    return { id: record.id, headers: { Authorization: 'Bearer ' + token } }
  }

  it('hides billing from everyone but Access, and lets a billing token replace the plan only', async () => {
    const { id, headers } = await bearer('billing')
    expect(await (await call(push, 'PUT', plan, headers)).json()).toEqual({ ok: true, instalments: 11 })
    expect(await stored()).toEqual(plan)
    for (const [path, method] of [
      ['/api/billing', 'GET'],
      [settings, 'GET'],
      [settings, 'PUT'],
      [settings, 'DELETE'],
      [push, 'GET'],
      [push, 'DELETE'],
      ['/api/summary', 'GET'],
      ['/api/ingest/push', 'POST'],
      ['/api/ingest/coverage', 'GET'],
      ['/api/tokens', 'POST'],
      ['/mcp', 'POST'],
    ])
      expect((await call(path, method, method === 'GET' ? undefined : {}, headers)).status, path).toBe(
        403,
      )
    expect((await listApiTokens(db)).map(({ scope }) => scope)).toEqual(['billing'])
    await revokeApiToken(db, id)
    expect((await call(push, 'PUT', plan, headers)).status).toBe(401)
  })

  it('gives existing tokens nothing new', async () => {
    for (const scope of ['read', 'push'] as const) {
      const { headers } = await bearer(scope)
      for (const [path, method] of [
        ['/api/billing', 'GET'],
        [settings, 'GET'],
        [settings, 'PUT'],
        [push, 'PUT'],
      ])
        expect((await call(path, method, method === 'PUT' ? plan : undefined, headers)).status).toBe(403)
    }
    expect(await stored()).toBeNull()
  })

  it('answers 401 without authentication, and has no public or demo copy', async () => {
    await call(settings, 'PUT', plan)
    const outside = (path: string, method = 'GET') =>
      worker.mf.dispatchFetch('https://linkwatt.example.com' + path, { method })
    for (const path of ['/api/billing', '/api/billing/', settings, push])
      expect((await outside(path)).status).toBe(401)
    for (const path of [settings, push]) expect((await outside(path, 'PUT')).status).toBe(401)
    for (const path of ['/api/demo/billing', '/demo/billing', '/api/health', '/'])
      expect(await (await outside(path)).text()).not.toContain('Fournisseur Exemple')
    expect(routePolicy('GET', '/api/billing')).toEqual({ kind: 'access' })
    expect(routePolicy('PUT', push)).toEqual({ kind: 'access-or-token', scope: 'billing' })
    expect(routePolicy('PUT', push + '/')).toEqual({ kind: 'access' })
    expect(routePolicy('PUT', '/api/ingest/push')).toEqual({ kind: 'access' })
  })

  it('creates a billing token through the API', async () => {
    const res = await call('/api/tokens', 'POST', { name: 'Script', scope: 'billing' })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ scope: 'billing' })
  })
})

describe('GET /api/billing', () => {
  const read = async () =>
    (await (await call('/api/billing')).json()) as { plan: BillingPlan; forecast: BillingForecast }

  it('says that there is no plan', async () => {
    expect(await read()).toEqual({ plan: null, forecast: null })
    expect((await call('/api/billing?date=2026-01-01')).status).toBe(400)
  })

  it('answers from the daily rows, without the intervals nor the highest powers', async () => {
    await call(settings, 'PUT', { ...plan, usageSince: null })
    await db.batch([
      db
        .prepare(
          `INSERT INTO day (date, official_wh, expected_minutes) SELECT value, 10000, 1440 FROM json_each(?1)`,
        )
        .bind(JSON.stringify(eachDate('2024-12-01', TODAY))),
      db.prepare("INSERT INTO tariff VALUES (1, '2024-01-01', 'base', 6, 0)"),
      db.prepare("INSERT INTO tariff_price VALUES (1, 'base', 0.2)"),
      db.prepare('ALTER TABLE interval RENAME TO away'),
    ])
    const outbound = worker.outbound.length
    try {
      const { plan: used, forecast } = await read()
      expect(used).toEqual({ ...plan, usageSince: null })
      expect(forecast).toMatchObject({
        phase: 'active',
        elapsedDays: 181,
        toDate: { cost: { totalEur: 362 } },
        usage: { basis: 'seasonal' },
        payments: { recordedEur: 60.5, assumedEur: 242, unpaidEur: 60.5, scheduledEur: 302.5 },
        projection: { eur: { value: 730 } },
        balance: { value: 125 },
        warning: { limitEur: 151.25, exceeded: false },
      })
    } finally {
      await db.prepare('ALTER TABLE away RENAME TO interval').run()
    }
    expect(worker.outbound).toHaveLength(outbound)
  })
})
