import { z } from 'zod'
import { MAX_BUNDLE_POINTS, validateBundle, type Bundle } from '../../domain/bundle'
import { decode, type MeterDataset, type Readings } from '../../domain/readings'
import { fetchConso, type ConsoRequest } from './conso'

export { chunkBundle, MAX_BUNDLE_POINTS, type Bundle } from '../../domain/bundle'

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
