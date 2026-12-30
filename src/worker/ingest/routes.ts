import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import * as z from 'zod'
import { callResults, CONSO_SPAN_DAYS, historyStart, lanes } from '../../domain/collection'
import { daysBetween, isValidIsoDate, parisToday } from '../../domain/dates'
import { meterFingerprint, METER_HEADER } from '../../domain/meter'
import { meterDatasets, TooManyPointsError } from '../../domain/readings'
import type { AppEnv } from '../auth/middleware'
import { isJsonContentType } from '../auth/routes'
import { closeForCollector, collectorCoverage, reserveForCollector } from '../sync/collector'
import { claimMeter, matchesMeter, OTHER_METER } from '../sync/meter'
import { loadSyncSettings } from '../sync/settings'
import { describe, ingest } from './index'
import { bundleSource, MAX_BUNDLE_POINTS, type IngestSource } from './source'

/** About six times the size of a full bundle. Stops a huge body before it is parsed. */
export const MAX_PUSH_BYTES = 64 * 1024

const tooLarge = {
  error: `Lot trop volumineux (maximum ${MAX_BUNDLE_POINTS} points et ${MAX_PUSH_BYTES / 1024} Kio)`,
}

const FINGERPRINT = /^[0-9a-f]{64}$/

const day = z.string().refine(isValidIsoDate)
const reservation = z
  .strictObject({ dataset: z.enum(meterDatasets), start: day, end: day, lane: z.enum(lanes) })
  .refine(({ dataset, start, end }) => {
    const length = daysBetween(start, end)
    return length >= 1 && length <= CONSO_SPAN_DAYS[dataset]
  })
const outcome = z.strictObject({
  id: z.uuid(),
  result: z.enum(callResults),
  /** HTTP status of Conso API, 0 without an answer. */
  status: z.int().min(0).max(599),
})

/**
 * The meter of a collector, or the refusal to send. These endpoints answer with fixed codes:
 * the collector writes to logs that can be public.
 */
async function collectorMeter(c: Context<AppEnv>, accepts: typeof claimMeter): Promise<Response | null> {
  const fingerprint = c.req.header(METER_HEADER)?.trim().toLowerCase() ?? ''
  if (!FINGERPRINT.test(fingerprint)) return c.json({ error: 'invalid_meter' }, 400)
  const matches = await accepts(c.env.DB, fingerprint, c.env.CONSO_PRM?.trim())
  return matches ? null : c.json({ error: 'other_meter' }, 409)
}

/**
 * The meters named by a push: its header, and the `idPrm` that Conso API puts in each response.
 * Returns the reason when one is malformed: the first meter is stored and owns the instance, so
 * it must never be an arbitrary string, or a PRM in clear.
 */
async function metersOf(
  header: string | undefined,
  body: unknown,
): Promise<{ meters: string[] } | { error: string }> {
  const meters = new Set<string>()
  const fingerprint = header?.trim().toLowerCase()
  if (fingerprint) {
    if (!FINGERPRINT.test(fingerprint)) {
      return { error: `En-tête ${METER_HEADER} invalide : empreinte SHA-256 attendue` }
    }
    meters.add(fingerprint)
  }
  for (const payload of Object.values(body as Record<string, { idPrm?: unknown }>)) {
    const { idPrm } = payload
    if (idPrm === undefined || idPrm === null || idPrm === '') continue
    if (!/^\d{14}$/.test(String(idPrm))) return { error: 'idPrm invalide : 14 chiffres attendus' }
    meters.add(await meterFingerprint(String(idPrm)))
  }
  return { meters: [...meters] }
}

/** `authMiddleware` requires Access or a `push` token for each of them. */
export function registerIngestRoutes(app: Hono<AppEnv>): void {
  app.get('/api/ingest/coverage', async (c) => {
    const refused = await collectorMeter(c, matchesMeter)
    return refused ?? c.json(await collectorCoverage(c.env.DB))
  })

  const smallBody = bodyLimit({
    maxSize: 1024,
    onError: (c) => c.json({ error: 'invalid_request' }, 413),
  })

  app.post('/api/ingest/reserve', smallBody, async (c) => {
    const parsed = reservation.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
    const call = parsed.data
    const today = parisToday()
    if (call.end > today || call.start < historyStart(call.dataset, today)) {
      return c.json({ error: 'invalid_range' }, 400)
    }
    const refused = await collectorMeter(c, claimMeter)
    if (refused) return refused
    const { datasets } = await loadSyncSettings(c.env.DB)
    if (!datasets.includes(call.dataset)) return c.json({ error: 'dataset_disabled' }, 409)
    const reserved = await reserveForCollector(c.env.DB, call)
    return 'id' in reserved ? c.json(reserved, 201) : c.json({ error: reserved.refused }, 409)
  })

  app.post('/api/ingest/outcome', smallBody, async (c) => {
    const parsed = outcome.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
    const refused = await collectorMeter(c, matchesMeter)
    if (refused) return refused
    const closed = await closeForCollector(c.env.DB, parsed.data)
    return closed ? c.json({ ok: true }) : c.json({ error: 'unknown_call' }, 409)
  })

  app.post(
    '/api/ingest/push',
    bodyLimit({ maxSize: MAX_PUSH_BYTES, onError: (c) => c.json(tooLarge, 413) }),
    async (c) => {
      if (!isJsonContentType(c.req.header('content-type'))) {
        return c.json({ error: 'Type de contenu application/json requis' }, 415)
      }
      let body: unknown
      try {
        body = await c.req.json()
      } catch {
        return c.json({ error: 'Corps JSON invalide' }, 400)
      }

      // Decoded before `ingest`, so that a malformed push does not mark the sync as failed.
      let source: IngestSource
      try {
        const bundle = bundleSource('push', body)
        const readings = await bundle.read()
        source = { ...bundle, read: async () => readings }
      } catch (error) {
        if (error instanceof TooManyPointsError) return c.json(tooLarge, 413)
        return c.json({ error: describe(error) }, 400)
      }

      const named = await metersOf(c.req.header(METER_HEADER), body)
      if ('error' in named) return c.json({ error: named.error }, 400)
      const { meters } = named
      if (meters.length === 0) {
        return c.json({ error: `Compteur non précisé : en-tête ${METER_HEADER} requis` }, 400)
      }
      const prm = c.env.CONSO_PRM?.trim()
      if (meters.length > 1 || !(await claimMeter(c.env.DB, meters[0], prm))) {
        return c.json({ error: OTHER_METER }, 409)
      }

      try {
        return c.json({ stored: await ingest(c.env.DB, source) })
      } catch (error) {
        const message = describe(error)
        // The schema refuses values such as a negative power.
        if (/constraint failed/i.test(message)) return c.json({ error: 'Mesures invalides' }, 400)
        console.error('Import en échec', message)
        return c.json({ error: 'Enregistrement impossible' }, 500)
      }
    },
  )
}
