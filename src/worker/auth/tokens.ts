export const TOKEN_SCOPES = ['read', 'push', 'billing'] as const
export type TokenScope = (typeof TOKEN_SCOPES)[number]

export const TOKEN_PREFIX_TAG = 'lw_'
export const TOKEN_DISPLAY_PREFIX_LENGTH = 12
export const TOKEN_FORMAT_RE = /^lw_[A-Za-z0-9_-]{43}$/
export const LAST_USED_UPDATE_INTERVAL_MS = 60_000

export type ApiTokenRecord = {
  id: string
  name: string
  tokenPrefix: string
  scope: TokenScope
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

type ApiTokenRow = {
  id: string
  name: string
  token_prefix: string
  scope: TokenScope
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/** `billing` tokens are stored as `push` with a flag. See migration 0007. */
const SCOPE = "CASE WHEN billing = 1 THEN 'billing' ELSE scope END AS scope"

type ApiTokenRowWithHash = ApiTokenRow & {
  token_hash: string
}

function toRecord(row: ApiTokenRow): ApiTokenRecord {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scope: row.scope,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i]
  }
  return diff === 0
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return new Uint8Array(digest)
}

export async function hashApiToken(token: string): Promise<string> {
  return bytesToHex(await sha256Bytes(token))
}

export function generateApiToken(): string {
  const random = new Uint8Array(32)
  crypto.getRandomValues(random)
  return `${TOKEN_PREFIX_TAG}${encodeBase64Url(random)}`
}

export async function listApiTokens(db: D1Database): Promise<ApiTokenRecord[]> {
  const result = await db
    .prepare(
      `SELECT id, name, token_prefix, ${SCOPE}, created_at, last_used_at, revoked_at
       FROM api_token
       ORDER BY created_at DESC, id ASC`,
    )
    .all<ApiTokenRow>()
  return result.results.map(toRecord)
}

export async function createApiToken(
  db: D1Database,
  input: { name: string; scope: TokenScope },
  now = new Date(),
): Promise<{ record: ApiTokenRecord; token: string }> {
  const id = crypto.randomUUID()
  const token = generateApiToken()
  const tokenPrefix = token.slice(0, TOKEN_DISPLAY_PREFIX_LENGTH)
  const tokenHash = await hashApiToken(token)
  const createdAt = now.toISOString()

  await db
    .prepare(
      `INSERT INTO api_token (id, name, token_prefix, token_hash, scope, billing, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    )
    .bind(
      id,
      input.name,
      tokenPrefix,
      tokenHash,
      input.scope === 'billing' ? 'push' : input.scope,
      Number(input.scope === 'billing'),
      createdAt,
    )
    .run()

  return {
    token,
    record: {
      id,
      name: input.name,
      tokenPrefix,
      scope: input.scope,
      createdAt,
      lastUsedAt: null,
      revokedAt: null,
    },
  }
}

export async function revokeApiToken(
  db: D1Database,
  id: string,
  now = new Date(),
): Promise<{ id: string; revokedAt: string } | null> {
  const row = await db
    .prepare(
      `UPDATE api_token
       SET revoked_at = COALESCE(revoked_at, ?1)
       WHERE id = ?2
       RETURNING id, revoked_at`,
    )
    .bind(now.toISOString(), id)
    .first<{ id: string; revoked_at: string }>()
  if (!row) return null
  return { id: row.id, revokedAt: row.revoked_at }
}

export async function verifyBearerToken(
  db: D1Database,
  rawToken: string,
  now = new Date(),
): Promise<{ record: ApiTokenRecord; shouldTouchLastUsed: boolean } | null> {
  if (!TOKEN_FORMAT_RE.test(rawToken)) return null

  const prefix = rawToken.slice(0, TOKEN_DISPLAY_PREFIX_LENGTH)
  const presentedDigest = await sha256Bytes(rawToken)
  const candidates = await db
    .prepare(
      `SELECT id, name, token_prefix, token_hash, ${SCOPE}, created_at, last_used_at, revoked_at
       FROM api_token
       WHERE token_prefix = ?1 AND revoked_at IS NULL`,
    )
    .bind(prefix)
    .all<ApiTokenRowWithHash>()

  let matched: ApiTokenRowWithHash | null = null
  for (const row of candidates.results) {
    const storedDigest = hexToBytes(row.token_hash)
    if (storedDigest && constantTimeEqual(presentedDigest, storedDigest)) {
      matched = row
    }
  }
  if (!matched) return null

  const lastUsedMs = matched.last_used_at ? Date.parse(matched.last_used_at) : Number.NaN
  const shouldTouchLastUsed =
    matched.last_used_at === null ||
    Number.isNaN(lastUsedMs) ||
    now.getTime() - lastUsedMs >= LAST_USED_UPDATE_INTERVAL_MS

  return { record: toRecord(matched), shouldTouchLastUsed }
}

export async function touchTokenLastUsed(
  db: D1Database,
  id: string,
  now = new Date(),
): Promise<boolean> {
  const nowIso = now.toISOString()
  const cutoffIso = new Date(now.getTime() - LAST_USED_UPDATE_INTERVAL_MS).toISOString()
  // Atomic throttle + monotonicity guard: since cutoffIso < nowIso, a concurrent or
  // delayed update can neither bypass the 60 s window nor regress last_used_at.
  const result = await db
    .prepare(
      `UPDATE api_token
       SET last_used_at = ?1
       WHERE id = ?2
         AND revoked_at IS NULL
         AND (last_used_at IS NULL OR last_used_at <= ?3)`,
    )
    .bind(nowIso, id, cutoffIso)
    .run()
  return (result.meta.changes ?? 0) > 0
}
