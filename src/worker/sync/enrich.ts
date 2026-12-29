import { describe } from '../ingest'
import { USER_AGENT } from '../ingest/conso'
import { reserveCall, type Service } from './budget'

/** Once a day is enough. The second call lets a run be repeated by hand. */
export const ENRICHMENT_DAILY_CALLS = 2

export type Enrichment = {
  dataset: 'weather' | 'tempo'
  service: Exclude<Service, 'conso'>
  /** The request for what is missing, or null when nothing is. */
  plan: () => Promise<URL | null>
  /** Turns the answer into the statements that store it. */
  store: (body: unknown) => D1PreparedStatement[]
}

async function fetchJson(url: URL, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Réponse inattendue de ${url.hostname} (HTTP ${response.status})`)
  return response.json()
}

/** Optional data. A failure is recorded on its own job and never reaches the caller. */
export async function enrich(
  db: D1Database,
  { dataset, service, plan, store }: Enrichment,
  now: Date,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const at = now.toISOString()
  try {
    const url = await plan()
    if (!url || !(await reserveCall(db, service, ENRICHMENT_DAILY_CALLS, now))) return
    const body = await fetchJson(url, fetcher)
    await db.batch([
      ...store(body),
      db
        .prepare(
          `UPDATE sync_job SET status = 'ok', source = ?1, last_attempt_at = ?2, last_success_at = ?2,
           last_error = NULL WHERE dataset = ?3`,
        )
        .bind(service, at, dataset),
    ])
  } catch (error) {
    console.error(`Données ${dataset} non mises à jour`, describe(error))
    await db
      .prepare(
        `UPDATE sync_job SET status = 'error', source = ?1, last_attempt_at = ?2, last_error = ?3
         WHERE dataset = ?4`,
      )
      .bind(service, at, describe(error), dataset)
      .run()
      .catch(() => {})
  }
}
