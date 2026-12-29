/**
 * Identifies a meter without storing its number in clear. It is not anonymous: whoever
 * reads it can try every PRM. Used by the Worker and by the command line.
 */
export async function meterFingerprint(prm: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`linkwatt:${prm}`))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Carries the fingerprint of the meter that pushed data comes from. */
export const METER_HEADER = 'X-Linkwatt-Meter'
