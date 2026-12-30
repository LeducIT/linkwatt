import { CONSO_SPAN_DAYS } from '../../domain/collection.ts'
import { daysBetween, isValidIsoDate } from '../../domain/dates.ts'
import type { MeterDataset } from '../../domain/readings.ts'

// Plain Node also runs this file, for `scripts/collector.ts`: see `src/domain/bundle.ts`.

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

/** Enedis answered, and said why it has nothing to give for the range. */
export type Unavailable = 'no_data' | 'out_of_history'

export class ConsoError extends Error {
  readonly status: number
  /** The answer looks like a ban. Calling again would make it worse. */
  readonly blocked: boolean
  readonly unavailable: Unavailable | null

  constructor(message: string, status: number, blocked = false, unavailable: Unavailable | null = null) {
    super(message)
    this.status = status
    this.blocked = blocked
    this.unavailable = unavailable
  }
}

export const USER_AGENT = 'Linkwatt/2.0 (https://github.com/LeducIT/linkwatt)'
const TIMEOUT_MS = 30_000

/** Throws on a request that Conso API would refuse, so that it costs no call. */
export function assertConsoRequest({ prm, dataset, start, end }: ConsoRequest): void {
  if (!/^\d{14}$/.test(prm)) {
    throw new ConsoError('Le PRM doit contenir 14 chiffres', 400)
  }
  if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
    throw new ConsoError('Dates AAAA-MM-JJ attendues', 400)
  }
  if (start >= end) {
    throw new ConsoError('La date de début doit précéder la date de fin', 400)
  }
  const span = CONSO_SPAN_DAYS[dataset]
  if (daysBetween(start, end) > span) {
    const name = dataset === 'load_curve' ? 'La courbe de charge' : `Le jeu de données ${dataset}`
    throw new ConsoError(`${name} est limité à ${span} jours par appel`, 400)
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

/**
 * Recognises the only answers that speak about the data itself. The wording is the one that
 * HA Linky, by the author of Conso API, relies on. Any other 400 or 404 stays an error.
 */
function unavailableReason(status: number, body: unknown): Unavailable | null {
  if ((status !== 400 && status !== 404) || typeof body !== 'object') return null
  const text = JSON.stringify(body)
  if (/anterior to the meter.s last activation date|greater than the history deadline/i.test(text)) {
    return 'out_of_history'
  }
  return /no_data_found|no measure found for this usage point/i.test(text) ? 'no_data' : null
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
      unavailableReason(response.status, body),
    )
  }
  const { idPrm } = (body ?? {}) as { idPrm?: unknown }
  if (idPrm !== undefined && String(idPrm) !== prm) {
    throw new ConsoError('La réponse concerne un autre compteur', response.status)
  }
  return body
}
