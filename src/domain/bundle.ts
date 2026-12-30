import { stepMinutes } from './dates.ts'
import { inferLoadStep, pickGrandeur } from './parse.ts'
import {
  meterDatasets,
  validateMeasurePayload,
  type MeasureGrandeur,
  type MeasurePayload,
  type MeterDataset,
} from './readings.ts'

// Plain Node runs this file for `scripts/collector.ts`, without node_modules: no package may be
// imported here, and relative imports keep their `.ts` extension.

/**
 * Maximum points, all datasets and null readings included, in one bundle request.
 *
 * The constraint is the 10 ms of CPU of a Workers Free invocation. On local workerd with
 * a stubbed D1, the first `ingest()` of an isolate took a median of 7 to 8 ms of process
 * CPU at 200 half-hourly points (about 4 ms of it to read the body alone), 9.5 ms at 336
 * and 11 ms at 500. The day rollup that follows adds 2 to 3 ms for 5 days (Node, cold), so
 * the limit is 150: three half-hourly days, even of 25 hours. That is not Cloudflare's
 * billed CPU: check it on a real deployment before a route uses this, since sign-in will
 * add work to the same invocation.
 *
 * A longer history is split by `chunkBundle()` outside the Worker.
 */
export const MAX_BUNDLE_POINTS = 150

export type Bundle = Partial<Record<MeterDataset, MeasurePayload>>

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

export function validateBundle(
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

/** Writes the inferred step on points without one: a chunk may be too short to infer it. */
function withSteps(grandeur: MeasureGrandeur): MeasureGrandeur {
  const step = inferLoadStep(grandeur.points)
  return {
    ...grandeur,
    points: grandeur.points.map((point) =>
      stepMinutes(point.p, 0) > 0 ? point : { ...point, p: step },
    ),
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
        // Cutting inside a day could separate the two halves of the repeated hour.
        if (cut === start) {
          throw new Error(`La journée ${boundaryDate} dépasse ${maxPoints} points`)
        }
        end = cut
      }
    }
    slices.push({ ...grandeur, points: points.slice(start, end) })
    start = end
  }
  return slices
}

/**
 * Splits a raw bundle into chunks of one dataset and at most `maxPoints` points, to be
 * sent and ingested one request at a time. Load-curve days stay whole, so that each
 * chunk reads the same as it did inside the full history.
 *
 * Run this where the history is (command line, browser or home collector), never in the
 * Worker: it validates the whole history in one go, far beyond the Worker's CPU limit.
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
    const complete = dataset === 'load_curve' ? withSteps(selected) : selected
    for (const sliced of sliceGrandeurPoints(dataset, complete, maxPoints)) {
      chunks.push({ [dataset]: { ...payload, grandeur: [sliced] } })
    }
  }

  return chunks
}
