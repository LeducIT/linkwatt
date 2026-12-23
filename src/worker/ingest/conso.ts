import { daysBetween } from '../../domain/dates'
import type { MeterDataset } from '../../domain/readings'

const endpoints: Record<MeterDataset, string> = {
  daily: 'consommation_quotidienne',
  load_curve: 'courbe_de_charge_consommation',
  max_power: 'puissance_conso_max_quotidienne',
}

export type ConsoRequest = {
  base: string
  token: string
  prm: string
  dataset: MeterDataset
  /** Inclusive Paris date. */
  start: string
  /** Exclusive Paris date. */
  end: string
}

export class ConsoError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const USER_AGENT = 'Linkwatt/2.0 (https://github.com/LeducIT/linkwatt)'

/** Makes one call and never retries: Conso API allows 2 to 3 calls per day, retries included. */
export async function fetchConso(
  request: ConsoRequest,
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  const { base, token, prm, dataset, start, end } = request
  if (!/^\d{14}$/.test(prm)) {
    throw new ConsoError('Le PRM doit contenir 14 chiffres', 400)
  }
  if (start >= end) {
    throw new ConsoError('La date de début doit précéder la date de fin', 400)
  }
  if (dataset === 'load_curve' && daysBetween(start, end) > 7) {
    throw new ConsoError('La courbe de charge est limitée à 7 jours par appel', 400)
  }

  const url = new URL(`/api/${endpoints[dataset]}`, base)
  url.searchParams.set('pointId', prm)
  url.searchParams.set('dateDebut', start)
  url.searchParams.set('dateFin', end)

  const response = await fetcher(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
  })

  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    // A blocked IP gets an HTML page.
  }
  if (!response.ok || body === undefined) {
    const message =
      typeof body === 'object' && body && 'message' in body
        ? String(body.message)
        : `Réponse Conso API inattendue (HTTP ${response.status})`
    throw new ConsoError(message, response.status)
  }
  return body
}
