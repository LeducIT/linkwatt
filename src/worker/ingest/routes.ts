import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { meterFingerprint, METER_HEADER } from '../../domain/meter'
import { TooManyPointsError } from '../../domain/readings'
import type { AppEnv } from '../auth/middleware'
import { isJsonContentType } from '../auth/routes'
import { claimMeter, OTHER_METER } from '../sync/meter'
import { describe, ingest } from './index'
import { bundleSource, MAX_BUNDLE_POINTS, type IngestSource } from './source'

/** About six times the size of a full bundle. Stops a huge body before it is parsed. */
export const MAX_PUSH_BYTES = 64 * 1024

const tooLarge = {
  error: `Lot trop volumineux (maximum ${MAX_BUNDLE_POINTS} points et ${MAX_PUSH_BYTES / 1024} Kio)`,
}

/** The meters named by a push: its header, and the `idPrm` that Conso API puts in each response. */
async function metersOf(header: string | undefined, body: unknown): Promise<Set<string>> {
  const meters = new Set<string>()
  if (header?.trim()) meters.add(header.trim().toLowerCase())
  for (const payload of Object.values(body as Record<string, { idPrm?: unknown }>)) {
    if (payload.idPrm !== undefined) meters.add(await meterFingerprint(String(payload.idPrm)))
  }
  return meters
}

/** `authMiddleware` requires Access or a `push` token for `POST /api/ingest/*`. */
export function registerIngestRoutes(app: Hono<AppEnv>): void {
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

      const meters = [...(await metersOf(c.req.header(METER_HEADER), body))]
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
