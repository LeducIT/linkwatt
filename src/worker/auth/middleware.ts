import type { Context, MiddlewareHandler } from 'hono'
import { extractAccessJwt, parseAccessConfig, verifyAccessJwt, type AccessPrincipal } from './access'
import { routePolicy } from './policy'
import { touchTokenLastUsed, verifyBearerToken, type ApiTokenRecord } from './tokens'

export type Bindings = {
  DB: D1Database
  CONSO_API_BASE: string
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  DEV_AUTH_BYPASS?: string
}

export type AuthPrincipal =
  | AccessPrincipal
  | {
      kind: 'token'
      token: ApiTokenRecord
    }

export type Variables = {
  auth?: AuthPrincipal
}

export type AppEnv = {
  Bindings: Bindings
  Variables: Variables
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const BEARER_HEADER_RE = /^Bearer\s+(\S+)$/i

/**
 * Local-only authentication bypass.
 * Requires `DEV_AUTH_BYPASS=1`, no Cloudflare Access bindings configured,
 * and a loopback request hostname so it can never activate on production bindings.
 */
export function isDevBypassAllowed(env: Bindings, requestUrl: string): boolean {
  if (env.DEV_AUTH_BYPASS !== '1') return false
  if (env.ACCESS_TEAM_DOMAIN?.trim() || env.ACCESS_AUD?.trim()) return false
  try {
    const { hostname } = new URL(requestUrl)
    return LOOPBACK_HOSTS.has(hostname.toLowerCase())
  } catch {
    return false
  }
}

function unauthorized(c: Context<AppEnv>) {
  c.header('WWW-Authenticate', 'Bearer realm="linkwatt"')
  return c.json({ error: 'Authentification requise' }, 401)
}

function forbidden(c: Context<AppEnv>, message = 'Accès refusé') {
  c.header('WWW-Authenticate', 'Bearer realm="linkwatt", error="insufficient_scope"')
  return c.json({ error: message }, 403)
}

function runInBackground(c: Context<AppEnv>, task: Promise<unknown>): void {
  const safe = task.catch(() => {})
  try {
    c.executionCtx.waitUntil(safe)
  } catch {
    // No ExecutionContext (e.g. direct app.fetch calls in unit tests).
  }
}

export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const policy = routePolicy(c.req.method, c.req.path)
  if (policy.kind === 'public') {
    await next()
    return
  }

  const authHeader = c.req.header('authorization')
  if (authHeader !== undefined) {
    const match = BEARER_HEADER_RE.exec(authHeader.trim())
    if (!match) return unauthorized(c)

    const verified = await verifyBearerToken(c.env.DB, match[1])
    if (!verified) return unauthorized(c)

    if (policy.kind === 'access') {
      return forbidden(c, 'Authentification Cloudflare Access requise')
    }
    if (verified.record.scope !== policy.scope) {
      return forbidden(c, `Portée '${policy.scope}' requise`)
    }

    if (verified.shouldTouchLastUsed) {
      runInBackground(c, touchTokenLastUsed(c.env.DB, verified.record.id))
    }

    c.set('auth', { kind: 'token', token: verified.record })
    await next()
    return
  }

  const accessConfig = parseAccessConfig(c.env)
  if (accessConfig) {
    const jwt = extractAccessJwt(c.req.raw.headers)
    if (!jwt) return unauthorized(c)

    const result = await verifyAccessJwt(jwt, accessConfig)
    if (!result.ok) return unauthorized(c)

    c.set('auth', result.principal)
    await next()
    return
  }

  if (isDevBypassAllowed(c.env, c.req.url)) {
    c.set('auth', {
      kind: 'access',
      email: 'dev@localhost',
      sub: 'dev-bypass',
      devBypass: true,
    })
    await next()
    return
  }

  return unauthorized(c)
}
