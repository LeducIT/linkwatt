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
    /** The answer looks like a ban. Calling again would make it worse. */
    readonly blocked = false,
  ) {
    super(message)
  }
}

export const USER_AGENT = 'Linkwatt/2.0 (https://github.com/LeducIT/linkwatt)'
const TIMEOUT_MS = 30_000

/** Throws on a request that Conso API would refuse, so that it costs no call. */
export function assertConsoRequest({ prm, dataset, start, end }: ConsoRequest): void {
  if (!/^\d{14}$/.test(prm)) {
    throw new ConsoError('Le PRM doit contenir 14 chiffres', 400)
  }
  if (start >= end) {
    throw new ConsoError('La date de début doit précéder la date de fin', 400)
  }
  if (dataset === 'load_curve' && daysBetween(start, end) > 7) {
    throw new ConsoError('La courbe de charge est limitée à 7 jours par appel', 400)
  }
}

/**
 * A blocked IP address gets a 403 with an HTML page. Any other page in place of JSON is
 * treated the same way, except for server errors, which are outages.
 */
function isBlocked(status: number, text: string, json: boolean): boolean {
  if (status === 403 || status === 429) return true
  return !json && (status < 500 || /you have been blocked|error code: 10\d\d/i.test(text))
}

/** `message`, then the reason given by Enedis when Conso API relays one. */
function errorMessage(body: unknown, status: number): string {
  if (typeof body !== 'object' || !body || !('message' in body)) {
    return `Réponse Conso API inattendue (HTTP ${status})`
  }
  const { message, error } = body as { message: unknown; error?: unknown }
  const detail =
    typeof error === 'object' && error && 'error_description' in error ? error.error_description : error
  return typeof detail === 'string' ? `${message} (${detail})` : String(message)
}

/** Makes one call and never retries: Conso API allows 2 to 3 calls per day, retries included. */
export async function fetchConso(
  request: ConsoRequest,
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  assertConsoRequest(request)
  const { base, token, prm, dataset, start, end } = request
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
    // Following a redirect would be a second call, and would not be counted.
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    // A blocked IP gets an HTML page.
  }
  if (!response.ok || body === undefined) {
    throw new ConsoError(
      errorMessage(body, response.status),
      response.status,
      isBlocked(response.status, text, body !== undefined),
    )
  }
  const { idPrm } = (body ?? {}) as { idPrm?: unknown }
  if (idPrm !== undefined && String(idPrm) !== prm) {
    throw new ConsoError('La réponse concerne un autre compteur', response.status)
  }
  return body
}
