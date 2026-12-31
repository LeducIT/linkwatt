import type { TokenScope } from './tokens'

export type AuthPolicy =
  { kind: 'public' } | { kind: 'access' } | { kind: 'access-or-token'; scope: TokenScope }

function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`)
}

const ACCESS_ONLY_PREFIXES = [
  '/api/tokens',
  '/api/settings',
  '/api/sync',
  '/api/setup',
  '/api/login',
  '/api/billing',
] as const

/**
 * Fail-closed route authorization policy:
 * - Public: `/`, `/demo/*`, `/api/health`, `/api/demo/*` (GET/HEAD only)
 * - Access-only: tokens, settings, sync, setup, login, billing, and write routes. Billing data is
 *   financial: a `read` token does not see it
 * - Access or `push` Bearer token: `POST /api/ingest`, `POST /api/ingest/*` and exactly
 *   `GET /api/ingest/coverage`, which holds no measure
 * - Access or `billing` Bearer token: exactly `PUT /api/ingest/billing`, which reads nothing back
 * - Access or `read` Bearer token: `/mcp`, `/mcp/*`, `/api/mcp`, `/api/mcp/*`, and read-only `/api/*`
 * - Default: Access-only
 */
export function routePolicy(method: string, path: string): AuthPolicy {
  const normalized = normalizePath(path)
  const upperMethod = method.toUpperCase()
  const isRead = upperMethod === 'GET' || upperMethod === 'HEAD'

  if (isRead) {
    if (
      normalized === '/' ||
      normalized === '/api/health' ||
      matchesPrefix(normalized, '/demo') ||
      matchesPrefix(normalized, '/api/demo')
    ) {
      return { kind: 'public' }
    }
  }

  for (const prefix of ACCESS_ONLY_PREFIXES) {
    if (matchesPrefix(normalized, prefix)) {
      return { kind: 'access' }
    }
  }

  if (matchesPrefix(normalized, '/api/ingest')) {
    if (upperMethod === 'PUT' && path === '/api/ingest/billing') {
      return { kind: 'access-or-token', scope: 'billing' }
    }
    const forCollector =
      upperMethod === 'POST' || (upperMethod === 'GET' && path === '/api/ingest/coverage')
    return forCollector ? { kind: 'access-or-token', scope: 'push' } : { kind: 'access' }
  }

  if (matchesPrefix(normalized, '/mcp') || matchesPrefix(normalized, '/api/mcp')) {
    return { kind: 'access-or-token', scope: 'read' }
  }

  if (isRead && matchesPrefix(normalized, '/api')) {
    return { kind: 'access-or-token', scope: 'read' }
  }

  return { kind: 'access' }
}
