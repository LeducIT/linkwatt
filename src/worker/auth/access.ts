export type AccessConfig = {
  teamDomain: string
  aud: string
  issuer: string
  certsUrl: string
}

export type AccessPrincipal = {
  kind: 'access'
  email: string | null
  sub: string | null
  devBypass?: boolean
}

export type AccessVerifyResult = { ok: true; principal: AccessPrincipal } | { ok: false; reason: string }

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000

type CachedJwks = {
  keys: Map<string, CryptoKey>
  expiresAt: number
}

const jwksCache = new Map<string, CachedJwks>()
const inFlightJwks = new Map<string, Promise<Map<string, CryptoKey> | null>>()

export function clearJwksCache(): void {
  jwksCache.clear()
  inFlightJwks.clear()
}

/**
 * Normalizes and strictly validates ACCESS_TEAM_DOMAIN.
 * Accepts `<team>.cloudflareaccess.com` or `https://<team>.cloudflareaccess.com[/]`.
 * Rejects `http://`, paths, ports, credentials, query strings, or non-hostnames.
 */
export function normalizeTeamDomain(raw: string | undefined): string | null {
  if (!raw) return null
  let value = raw.trim()
  if (value.toLowerCase().startsWith('https://')) {
    value = value.slice(8)
  }
  if (value.endsWith('/')) {
    value = value.slice(0, -1)
  }
  if (!HOSTNAME_RE.test(value)) return null
  return value.toLowerCase()
}

export function parseAccessConfig(env: {
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
}): AccessConfig | null {
  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN)
  const aud = env.ACCESS_AUD?.trim() ?? ''
  if (!teamDomain || !aud) return null
  return {
    teamDomain,
    aud,
    issuer: `https://${teamDomain}`,
    certsUrl: `https://${teamDomain}/cdn-cgi/access/certs`,
  }
}

/**
 * Extracts the Cloudflare Access JWT from `Cf-Access-Jwt-Assertion` header,
 * falling back to the `CF_Authorization` cookie only when the header is absent/empty.
 */
export function extractAccessJwt(headers: Headers): string | null {
  const headerToken = headers.get('cf-access-jwt-assertion')?.trim()
  if (headerToken) return headerToken

  const cookieHeader = headers.get('cookie')
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    if (name !== 'CF_Authorization') continue
    const value = part.slice(eq + 1).trim()
    if (value) return value
  }
  return null
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !BASE64URL_RE.test(input) || input.length % 4 === 1) return null
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const buffer = new ArrayBuffer(binary.length)
    const bytes = new Uint8Array(buffer)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

async function fetchJwks(
  certsUrl: string,
  fetcher: typeof fetch,
): Promise<Map<string, CryptoKey> | null> {
  try {
    const response = await fetcher(certsUrl, {
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (!body || typeof body !== 'object' || !Array.isArray((body as { keys?: unknown }).keys)) {
      return null
    }
    const keys = new Map<string, CryptoKey>()
    for (const rawKey of (body as { keys: unknown[] }).keys) {
      if (!rawKey || typeof rawKey !== 'object' || Array.isArray(rawKey)) continue
      const jwk = rawKey as Record<string, unknown>
      if (jwk.kty !== 'RSA') continue
      if (typeof jwk.kid !== 'string' || jwk.kid.length === 0) continue
      if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue
      if (jwk.use !== undefined && jwk.use !== 'sig') continue
      if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue
      try {
        const key = await crypto.subtle.importKey(
          'jwk',
          { kty: 'RSA', n: jwk.n, e: jwk.e },
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify'],
        )
        keys.set(jwk.kid, key)
      } catch {
        // Ignore malformed individual key entries without discarding valid keys.
      }
    }
    return keys
  } catch {
    return null
  }
}

async function resolveSigningKey(
  certsUrl: string,
  kid: string,
  nowMs: number,
  ttlMs: number,
  fetcher: typeof fetch,
): Promise<CryptoKey | null> {
  const cached = jwksCache.get(certsUrl)
  if (cached && nowMs < cached.expiresAt) {
    const hit = cached.keys.get(kid)
    if (hit) return hit
  }

  let pending = inFlightJwks.get(certsUrl)
  if (!pending) {
    pending = fetchJwks(certsUrl, fetcher).finally(() => {
      inFlightJwks.delete(certsUrl)
    })
    inFlightJwks.set(certsUrl, pending)
  }
  const freshKeys = await pending
  if (!freshKeys) return null

  jwksCache.set(certsUrl, { keys: freshKeys, expiresAt: nowMs + ttlMs })
  return freshKeys.get(kid) ?? null
}

function matchesAudience(aud: unknown, expectedAud: string): boolean {
  if (typeof aud === 'string') return aud === expectedAud
  if (Array.isArray(aud)) {
    return aud.every((item) => typeof item === 'string') && aud.includes(expectedAud)
  }
  return false
}

export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  options?: { nowMs?: number; jwksTtlMs?: number; fetcher?: typeof fetch },
): Promise<AccessVerifyResult> {
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' }

  const [headerB64, payloadB64, signatureB64] = parts
  const headerBytes = decodeBase64Url(headerB64)
  const payloadBytes = decodeBase64Url(payloadB64)
  const signatureBytes = decodeBase64Url(signatureB64)
  if (!headerBytes || !payloadBytes || !signatureBytes) {
    return { ok: false, reason: 'invalid_encoding' }
  }

  const header = parseJsonObject(headerBytes)
  const payload = parseJsonObject(payloadBytes)
  if (!header || !payload) return { ok: false, reason: 'invalid_json' }

  if (header.alg !== 'RS256') return { ok: false, reason: 'unsupported_alg' }
  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    return { ok: false, reason: 'missing_kid' }
  }

  if (typeof payload.iss !== 'string' || payload.iss !== config.issuer) {
    return { ok: false, reason: 'invalid_iss' }
  }
  if (!matchesAudience(payload.aud, config.aud)) {
    return { ok: false, reason: 'invalid_aud' }
  }

  const nowMs = options?.nowMs ?? Date.now()
  const nowSec = nowMs / 1000
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return { ok: false, reason: 'missing_exp' }
  }
  if (nowSec >= payload.exp) {
    return { ok: false, reason: 'expired' }
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      return { ok: false, reason: 'invalid_nbf' }
    }
    if (nowSec < payload.nbf) {
      return { ok: false, reason: 'not_yet_valid' }
    }
  }
  if (payload.iat !== undefined && (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat))) {
    return { ok: false, reason: 'invalid_iat' }
  }
  if (payload.email !== undefined && typeof payload.email !== 'string') {
    return { ok: false, reason: 'invalid_email' }
  }
  if (payload.sub !== undefined && typeof payload.sub !== 'string') {
    return { ok: false, reason: 'invalid_sub' }
  }

  const key = await resolveSigningKey(
    config.certsUrl,
    header.kid,
    nowMs,
    options?.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS,
    options?.fetcher ?? fetch,
  )
  if (!key) return { ok: false, reason: 'unknown_kid' }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signatureBytes, signingInput)
  if (!valid) return { ok: false, reason: 'invalid_signature' }

  return {
    ok: true,
    principal: {
      kind: 'access',
      email: (payload.email as string | undefined) ?? null,
      sub: (payload.sub as string | undefined) ?? null,
    },
  }
}
