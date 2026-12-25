import { z } from 'zod'
import { pickGrandeur } from '../../domain/parse'
import {
  decode,
  meterDatasets,
  validateMeasurePayload,
  type MeasureGrandeur,
  type MeasurePayload,
  type MeterDataset,
  type Readings,
} from '../../domain/readings'
import { fetchConso, type ConsoRequest } from './conso'

/**
 * Maximum points accepted in one bundle ingest call.
 * Keeps parsing, validation and D1 batching well within Cloudflare Workers Free's
 * 10 ms CPU and 50 D1-queries-per-invocation limits. Use `chunkBundle()` to split
 * multi-year histories across bounded, idempotent calls.
 */
export const MAX_BUNDLE_POINTS = 2_000

export type Bundle = Partial<Record<MeterDataset, MeasurePayload>>

/**
 * Where meter data comes from. Conso API may block the IP that Workers share, so
 * nothing after `read()` may depend on which source is in use.
 */
export interface IngestSource {
  id: 'conso' | 'file' | 'push'
  /** What this source is about to read, known up front so that a failure can be recorded. */
  datasets: MeterDataset[]
  read(): Promise<Readings>
}

/** The Worker calls Conso API. One source is exactly one API call. */
export function consoSource(request: ConsoRequest, fetcher?: typeof fetch): IngestSource {
  return {
    id: 'conso',
    datasets: [request.dataset],
    read: async () => decode(request.dataset, await fetchConso(request, fetcher)),
  }
}

function parseBundleEnvelope(body: unknown): {
  bundle: Record<string, unknown>
  datasets: MeterDataset[]
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Bundle invalide')
  }
  const record = body as Record<string, unknown>
  const known = new Set<string>(meterDatasets)
  for (const key of Object.keys(record)) {
    if (!known.has(key)) {
      throw new Error(`Jeu de données inconnu : ${key}`)
    }
  }
  const datasets = meterDatasets.filter((dataset) => record[dataset] !== undefined)
  if (datasets.length === 0) {
    throw new Error('Aucune donnée à importer')
  }
  return { bundle: record, datasets }
}

function countPoints(payload: MeasurePayload): number {
  let total = 0
  for (const entry of payload.grandeur) {
    total += entry.points.length
  }
  return total
}

function validateBundle(
  body: unknown,
  maxPoints: number | null = MAX_BUNDLE_POINTS,
): {
  bundle: Bundle
  datasets: MeterDataset[]
} {
  const { bundle: raw, datasets } = parseBundleEnvelope(body)
  const bundle: Bundle = {}
  let remaining = maxPoints
  for (const dataset of datasets) {
    const validated = validateMeasurePayload(raw[dataset], dataset, remaining ?? undefined)
    bundle[dataset] = validated
    if (remaining !== null) {
      remaining -= countPoints(validated)
    }
  }
  return { bundle, datasets }
}

/** Raw Conso API responses by dataset. A collector can forward them without parsing anything. */
export const bundleSchema = z.custom<Bundle>((body) => {
  try {
    validateBundle(body)
    return true
  } catch {
    return false
  }
}, 'Bundle de mesures invalide')

/** The user imports a file, or a home collector pushes to the Worker. Same body for both. */
export function bundleSource(
  id: 'file' | 'push',
  body: unknown,
  options?: { maxPoints?: number },
): IngestSource {
  const maxPoints = options?.maxPoints ?? MAX_BUNDLE_POINTS
  if (!Number.isInteger(maxPoints) || maxPoints < 1 || maxPoints > MAX_BUNDLE_POINTS) {
    throw new Error(`Limite de points invalide (1 à ${MAX_BUNDLE_POINTS})`)
  }
  const { bundle, datasets } = validateBundle(body, maxPoints)
  return {
    id,
    datasets,
    read: async () =>
      Object.assign({}, ...datasets.map((dataset) => decode(dataset, bundle[dataset], true))),
  }
}

function sliceGrandeurPoints(
  dataset: MeterDataset,
  grandeur: MeasureGrandeur,
  maxPoints: number,
): MeasureGrandeur[] {
  const { points } = grandeur
  if (points.length <= maxPoints) return [grandeur]

  const slices: MeasureGrandeur[] = []
  let start = 0
  while (start < points.length) {
    let end = Math.min(start + maxPoints, points.length)
    // Never split a Paris calendar day of load-curve points across two chunks so
    // repeated autumn DST timestamps always stay together in the same chunk.
    if (dataset === 'load_curve' && end < points.length) {
      const boundaryDate = points[end - 1].d?.slice(0, 10)
      if (boundaryDate && points[end].d?.slice(0, 10) === boundaryDate) {
        let cut = end - 1
        while (cut > start && points[cut - 1].d?.slice(0, 10) === boundaryDate) {
          cut--
        }
        if (cut > start) end = cut
      }
    }
    slices.push({ ...grandeur, points: points.slice(start, end) })
    start = end
  }
  return slices
}

/**
 * Splits a large multi-year raw bundle into bounded chunks (at most `maxPoints` points
 * each) that can be sent and ingested one invocation at a time while preserving DST
 * day boundaries.
 */
export function chunkBundle(body: unknown, maxPoints = MAX_BUNDLE_POINTS): Bundle[] {
  if (!Number.isInteger(maxPoints) || maxPoints < 1 || maxPoints > MAX_BUNDLE_POINTS) {
    throw new Error(`Limite de points invalide (1 à ${MAX_BUNDLE_POINTS})`)
  }
  const { bundle, datasets } = validateBundle(body, null)
  const chunks: Bundle[] = []

  for (const dataset of datasets) {
    const payload = bundle[dataset]!
    const selected = pickGrandeur(payload, dataset) as MeasureGrandeur | null
    if (!selected) {
      chunks.push({ [dataset]: payload })
      continue
    }
    for (const sliced of sliceGrandeurPoints(dataset, selected, maxPoints)) {
      chunks.push({ [dataset]: { ...payload, grandeur: [sliced] } })
    }
  }

  return chunks
}
