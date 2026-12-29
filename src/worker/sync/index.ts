import type { Bindings } from '../auth/middleware'
import { refreshDays } from '../consumption/store'
import { describe } from '../ingest'
import { syncConso } from './conso'
import { enrich } from './enrich'
import { tempo } from './tempo'
import { weather } from './weather'

/**
 * The daily run. Its steps are independent: a failure is logged, then the next one runs.
 * Meter data comes first, in case the CPU limit of the plan cuts the run short.
 */
export async function runDailySync(
  env: Bindings,
  now = new Date(),
  fetcher?: typeof fetch,
): Promise<void> {
  const db = env.DB
  const steps: [string, () => Promise<unknown>][] = [
    ['conso', () => syncConso(db, env, now, fetcher)],
    ['weather', () => enrich(db, weather(db, env, now), now, fetcher)],
    ['tempo', () => enrich(db, tempo(db, now), now, fetcher)],
    // Catches up on days left out of date, for instance by a change of off-peak hours.
    ['rollup', () => refreshDays(db)],
  ]
  for (const [name, step] of steps) {
    try {
      await step()
    } catch (error) {
      console.error(`Synchronisation : étape ${name} en échec`, describe(error))
    }
  }
}
