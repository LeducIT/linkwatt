import { z } from 'zod'
import {
  decode,
  measurePayload,
  meterDatasets,
  type MeterDataset,
  type Readings,
} from '../../domain/readings'
import { fetchConso, type ConsoRequest } from './conso'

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
export const bundleSchema = z
  .strictObject({
    daily: measurePayload.optional(),
    load_curve: measurePayload.optional(),
    max_power: measurePayload.optional(),
  })
  .refine((bundle) => Object.values(bundle).some(Boolean), 'Aucune donnée à importer')

/** The user imports a file, or a home collector pushes to the Worker. Same body for both. */
export function bundleSource(id: 'file' | 'push', body: unknown): IngestSource {
  const bundle = bundleSchema.parse(body)
  const datasets = meterDatasets.filter((dataset) => bundle[dataset])
  return {
    id,
    datasets,
    read: async () => Object.assign({}, ...datasets.map((dataset) => decode(dataset, bundle[dataset]))),
  }
}
