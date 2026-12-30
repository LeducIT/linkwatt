import { meterFingerprint } from '../../domain/meter'

const KEY = 'meter_fingerprint'

export const OTHER_METER = 'Cette instance contient déjà les données d’un autre compteur'

/**
 * No table has a meter key, so another meter's rows would silently replace these. The first
 * meter to provide data owns the instance: returns false for any other one, and for one
 * that is not the configured `CONSO_PRM`.
 */
export async function claimMeter(
  db: D1Database,
  fingerprint: string,
  configuredPrm?: string,
): Promise<boolean> {
  if (configuredPrm && (await meterFingerprint(configuredPrm)) !== fingerprint) return false
  const [, stored] = await db.batch<{ value: string }>([
    db
      .prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO NOTHING')
      .bind(KEY, fingerprint),
    db.prepare('SELECT value FROM settings WHERE key = ?1').bind(KEY),
  ])
  return stored.results[0]?.value === fingerprint
}

/** Like `claimMeter()`, but only reads: an instance without data matches any meter. */
export async function matchesMeter(
  db: D1Database,
  fingerprint: string,
  configuredPrm?: string,
): Promise<boolean> {
  if (configuredPrm && (await meterFingerprint(configuredPrm)) !== fingerprint) return false
  const stored = await db
    .prepare('SELECT value FROM settings WHERE key = ?1')
    .bind(KEY)
    .first<string>('value')
  return stored === null || stored === fingerprint
}
