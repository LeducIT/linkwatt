import type { Hono } from 'hono'
import type { AppEnv } from './middleware'
import { createApiToken, listApiTokens, revokeApiToken, TOKEN_SCOPES, type TokenScope } from './tokens'

function parseCreateTokenBody(
  raw: unknown,
): { ok: true; data: { name: string; scope: TokenScope } } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Objet JSON attendu' }
  }
  const { name, scope } = raw as { name?: unknown; scope?: unknown }
  if (typeof name !== 'string') {
    return { ok: false, error: 'Le nom du jeton est requis' }
  }
  // SQLite's length() stops at NUL, so the table's CHECK would fail with a 500.
  if (/\p{Cc}/u.test(name)) {
    return { ok: false, error: 'Le nom du jeton contient des caractères non autorisés' }
  }
  const trimmedName = name.trim()
  if (trimmedName.length === 0) {
    return { ok: false, error: 'Le nom du jeton est requis' }
  }
  if (trimmedName.length > 100) {
    return { ok: false, error: 'Le nom du jeton ne doit pas dépasser 100 caractères' }
  }

  let resolvedScope: TokenScope = 'read'
  if (scope !== undefined) {
    if (typeof scope !== 'string' || !(TOKEN_SCOPES as readonly string[]).includes(scope)) {
      return { ok: false, error: `Portée invalide (attendu : ${TOKEN_SCOPES.join(' ou ')})` }
    }
    resolvedScope = scope as TokenScope
  }

  return { ok: true, data: { name: trimmedName, scope: resolvedScope } }
}

export function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
  return mediaType === 'application/json'
}

export function registerTokenRoutes(app: Hono<AppEnv>): void {
  app.use('/api/tokens', async (c, next) => {
    if (c.get('auth')?.kind !== 'access') {
      return c.json({ error: 'Authentification Cloudflare Access requise' }, 403)
    }
    await next()
  })

  app.use('/api/tokens/*', async (c, next) => {
    if (c.get('auth')?.kind !== 'access') {
      return c.json({ error: 'Authentification Cloudflare Access requise' }, 403)
    }
    await next()
  })

  app.get('/api/tokens', async (c) => {
    const tokens = await listApiTokens(c.env.DB)
    return c.json({ tokens })
  })

  app.post('/api/tokens', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: 'Type de contenu application/json requis' }, 415)
    }

    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: 'Corps JSON invalide' }, 400)
    }

    const parsed = parseCreateTokenBody(rawBody)
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400)
    }

    const { record, token } = await createApiToken(c.env.DB, parsed.data)
    return c.json({ ...record, token }, 201)
  })

  app.delete('/api/tokens/:id', async (c) => {
    const id = c.req.param('id').trim()
    if (!id) {
      return c.json({ error: 'Identifiant de jeton invalide' }, 400)
    }

    const revoked = await revokeApiToken(c.env.DB, id)
    if (!revoked) {
      return c.json({ error: 'Jeton introuvable' }, 404)
    }
    return c.json(revoked)
  })
}
