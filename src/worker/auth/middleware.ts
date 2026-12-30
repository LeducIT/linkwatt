import type { Context, MiddlewareHandler } from 'hono'
import { extractAccessJwt, parseAccessConfig, verifyAccessJwt, type AccessPrincipal } from './access'
import { routePolicy } from './policy'
import { touchTokenLastUsed, verifyBearerToken, type ApiTokenRecord } from './tokens'

export type Bindings = {
  ASSETS: Fetcher
  DB: D1Database
  CONSO_API_BASE: string
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  DEV_AUTH_BYPASS?: string
  CONSO_API_TOKEN?: string
  CONSO_PRM?: string
  WEATHER_LAT?: string
  WEATHER_LON?: string
  ROOT_REDIRECT_TO_APP?: string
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
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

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

/**
 * CSRF guard for state-changing requests authenticated via Cloudflare Access (or dev bypass).
 * Rejects cross-origin/cross-site Fetch Metadata, Origin, or Referer headers, and requires
 * cookie-bearing browser writes to carry an explicit same-origin signal.
 */
function hasAllowedBrowserWriteOrigin(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin') {
    return false
  }

  let expectedOrigin: string
  try {
    expectedOrigin = new URL(request.url).origin
  } catch {
    return false
  }

  const origin = request.headers.get('origin')?.trim()
  if (origin !== undefined && origin !== expectedOrigin) {
    return false
  }

  const referer = request.headers.get('referer')?.trim()
  if (referer !== undefined && referer !== '') {
    try {
      if (new URL(referer).origin !== expectedOrigin) return false
    } catch {
      return false
    }
  }

  if (request.headers.has('cookie') && secFetchSite === undefined && origin === undefined) {
    return false
  }

  return true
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

  const accessConfig = parseAccessConfig(c.env)
  const devBypass = !accessConfig && isDevBypassAllowed(c.env, c.req.url)
  if (!accessConfig && !devBypass) {
    return unauthorized(c)
  }

  const authHeader = c.req.header('authorization')
  if (authHeader !== undefined) {
    const match = BEARER_HEADER_RE.exec(authHeader.trim())
    if (!match) return unauthorized(c)

    const now = new Date()
    const verified = await verifyBearerToken(c.env.DB, match[1], now)
    if (!verified) return unauthorized(c)

    if (policy.kind === 'access') {
      return forbidden(c, 'Authentification Cloudflare Access requise')
    }
    if (verified.record.scope !== policy.scope) {
      return forbidden(c, `Portée '${policy.scope}' requise`)
    }

    if (verified.shouldTouchLastUsed) {
      runInBackground(c, touchTokenLastUsed(c.env.DB, verified.record.id, now))
    }

    c.set('auth', { kind: 'token', token: verified.record })
    await next()
    return
  }

  let principal: AccessPrincipal
  if (accessConfig) {
    const jwt = extractAccessJwt(c.req.raw.headers)
    if (!jwt) return unauthorized(c)

    const result = await verifyAccessJwt(jwt, accessConfig)
    if (!result.ok) return unauthorized(c)

    principal = result.principal
  } else {
    principal = {
      kind: 'access',
      email: 'dev@localhost',
      sub: 'dev-bypass',
      devBypass: true,
    }
  }

  if (!SAFE_METHODS.has(c.req.method.toUpperCase()) && !hasAllowedBrowserWriteOrigin(c.req.raw)) {
    return c.json({ error: 'Requête cross-origin refusée' }, 403)
  }

  c.set('auth', principal)
  await next()
}
