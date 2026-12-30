import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  clearJwksCache,
  extractAccessJwt,
  JWKS_FAILURE_COOLDOWN_MS,
  JWKS_REFRESH_COOLDOWN_MS,
  parseAccessConfig,
  verifyAccessJwt,
} from '../src/worker/auth/access'
import {
  createApiToken,
  hashApiToken,
  LAST_USED_UPDATE_INTERVAL_MS,
  TOKEN_FORMAT_RE,
  touchTokenLastUsed,
} from '../src/worker/auth/tokens'
import { migrate, startWorker } from './worker-env'

const TEAM_DOMAIN = 'example-team.cloudflareaccess.com'
const AUD = 'aud-linkwatt-test-1234567890'
const ISSUER = `https://${TEAM_DOMAIN}`
const CERTS_URL = `${ISSUER}/cdn-cgi/access/certs`

type TestSigningKey = {
  kid: string
  privateKey: CryptoKey
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string }
}

function encodeBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function generateRsaKey(kid: string): Promise<TestSigningKey> {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: { ...jwk, kid, alg: 'RS256', use: 'sig' },
  }
}

async function signJwt(
  key: TestSigningKey,
  payloadOverrides: Record<string, unknown> = {},
  headerOverrides: Record<string, unknown> = {},
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid, ...headerOverrides }
  const payload = {
    aud: [AUD],
    iss: ISSUER,
    sub: 'user-123',
    email: 'owner@example.test',
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 300,
    ...payloadOverrides,
  }
  const encodedHeader = encodeBase64Url(JSON.stringify(header))
  const encodedPayload = encodeBase64Url(JSON.stringify(payload))
  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, signingInput)
  return `${encodedHeader}.${encodedPayload}.${encodeBase64Url(new Uint8Array(signature))}`
}

async function waitForBackground(response: unknown): Promise<void> {
  const maybeWaitUntil = (response as { waitUntil?: () => Promise<unknown[]> }).waitUntil
  if (typeof maybeWaitUntil === 'function') {
    await maybeWaitUntil.call(response)
  }
}

let primaryKey: TestSigningKey
let rotatedKey: TestSigningKey
let rogueKey: TestSigningKey

beforeAll(async () => {
  ;[primaryKey, rotatedKey, rogueKey] = await Promise.all([
    generateRsaKey('kid-primary'),
    generateRsaKey('kid-rotated'),
    generateRsaKey('kid-rogue'),
  ])
}, 60_000)

describe('Cloudflare Access JWT verification', () => {
  let activeJwks: JsonWebKey[]
  let worker: Awaited<ReturnType<typeof startWorker>>

  beforeAll(async () => {
    activeJwks = [primaryKey.publicJwk]
    worker = await startWorker({
      bindings: {
        ACCESS_TEAM_DOMAIN: `https://${TEAM_DOMAIN}/`,
        ACCESS_AUD: AUD,
      },
      outboundHandler: (request) => {
        if (request.url === CERTS_URL) {
          return Response.json({ keys: activeJwks })
        }
        return new Response('Unexpected outbound request', { status: 500 })
      },
    })
    await migrate(worker.db)
  }, 60_000)

  afterAll(() => worker?.stop())

  beforeEach(() => {
    activeJwks = [primaryKey.publicJwk]
    worker.outbound.length = 0
  })

  const call = (path: string, init?: Parameters<typeof worker.mf.dispatchFetch>[1]) =>
    worker.mf.dispatchFetch('http://localhost' + path, init)

  it('accepts a valid Access JWT via header and returns 503 for unbuilt protected routes', async () => {
    const jwt = await signJwt(primaryKey)
    for (const [method, path] of [
      ['GET', '/api/dashboard'],
      ['GET', '/api/settings'],
      ['POST', '/api/sync'],
      ['POST', '/api/ingest'],
      ['GET', '/mcp/sse'],
    ] as const) {
      const res = await call(path, {
        method,
        headers: { 'Cf-Access-Jwt-Assertion': jwt },
      })
      expect(res.status).toBe(503)
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })

  it('accepts a valid Access JWT via CF_Authorization cookie fallback and string aud', async () => {
    const jwt = await signJwt(primaryKey, { aud: AUD })
    const res = await call('/api/settings', {
      headers: { Cookie: `theme=dark; CF_Authorization=${jwt}; other=1` },
    })
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('does not fall back to a valid cookie when Cf-Access-Jwt-Assertion header is invalid or empty', async () => {
    const validJwt = await signJwt(primaryKey)

    expect(extractAccessJwt(new Headers({ Cookie: `CF_Authorization=${validJwt}` }))).toBe(validJwt)
    expect(
      extractAccessJwt(
        new Headers({ 'Cf-Access-Jwt-Assertion': '', Cookie: `CF_Authorization=${validJwt}` }),
      ),
    ).toBeNull()
    expect(
      extractAccessJwt(
        new Headers({ 'Cf-Access-Jwt-Assertion': '   ', Cookie: `CF_Authorization=${validJwt}` }),
      ),
    ).toBeNull()

    for (const headerValue of ['not.a.jwt', '', '   ']) {
      const res = await call('/api/settings', {
        headers: {
          'Cf-Access-Jwt-Assertion': headerValue,
          Cookie: `CF_Authorization=${validJwt}`,
        },
      })
      expect(res.status).toBe(401)
    }
  })

  it('rejects missing JWT with 401', async () => {
    const res = await call('/api/dashboard')
    expect(res.status).toBe(401)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects expired JWT with 401', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const jwt = await signJwt(primaryKey, { exp: nowSec - 1 })
    const res = await call('/api/dashboard', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
    })
    expect(res.status).toBe(401)
  })

  it('rejects not-yet-valid JWT (future nbf) with 401', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const jwt = await signJwt(primaryKey, { nbf: nowSec + 60 })
    const res = await call('/api/dashboard', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
    })
    expect(res.status).toBe(401)
  })

  it('rejects wrong aud with 401', async () => {
    const jwt = await signJwt(primaryKey, { aud: ['some-other-aud'] })
    const res = await call('/api/dashboard', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
    })
    expect(res.status).toBe(401)
  })

  it('rejects wrong iss with 401', async () => {
    const jwt = await signJwt(primaryKey, { iss: 'https://other-team.cloudflareaccess.com' })
    const res = await call('/api/dashboard', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
    })
    expect(res.status).toBe(401)
  })

  it('rejects tampered payload / invalid signature with 401', async () => {
    const jwt = await signJwt(primaryKey)
    const [header, payload, sig] = jwt.split('.')
    const tamperedPayload = encodeBase64Url(
      JSON.stringify({
        aud: [AUD],
        iss: ISSUER,
        email: 'attacker@example.test',
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    )
    const tampered = `${header}.${tamperedPayload}.${sig}`
    expect(
      (await call('/api/dashboard', { headers: { 'Cf-Access-Jwt-Assertion': tampered } })).status,
    ).toBe(401)

    const signedByRogue = await signJwt(rogueKey, {}, { kid: primaryKey.kid })
    expect(
      (await call('/api/dashboard', { headers: { 'Cf-Access-Jwt-Assertion': signedByRogue } })).status,
    ).toBe(401)
  })

  it('rejects alg=none and non-RS256 tokens with 401', async () => {
    const noneJwt = `${encodeBase64Url(JSON.stringify({ alg: 'none', kid: primaryKey.kid }))}.${encodeBase64Url(
      JSON.stringify({ aud: [AUD], iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 }),
    )}.sig`
    const res = await call('/api/dashboard', {
      headers: { 'Cf-Access-Jwt-Assertion': noneJwt },
    })
    expect(res.status).toBe(401)
  })

  it('caches JWKS and does not refetch for unknown kids within the cooldown', async () => {
    const freshWorker = await startWorker({
      bindings: { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
      outboundHandler: (request) => {
        if (request.url === CERTS_URL) return Response.json({ keys: activeJwks })
        return new Response('Unexpected', { status: 500 })
      },
    })
    try {
      await migrate(freshWorker.db)
      const fetchWithJwt = (jwt: string) =>
        freshWorker.mf.dispatchFetch('http://localhost/api/dashboard', {
          headers: { 'Cf-Access-Jwt-Assertion': jwt },
        })

      // First request populates cache.
      const jwt1 = await signJwt(primaryKey)
      expect((await fetchWithJwt(jwt1)).status).toBe(503)
      expect(freshWorker.outbound).toEqual([CERTS_URL])

      // Second request hits the cached key without fetching JWKS again.
      expect((await fetchWithJwt(jwt1)).status).toBe(503)
      expect(freshWorker.outbound).toEqual([CERTS_URL])

      // Forged kids fail closed without driving further fetches.
      for (let i = 0; i < 10; i++) {
        const forged = await signJwt(rogueKey, {}, { kid: `forged-${i}` })
        expect((await fetchWithJwt(forged)).status).toBe(401)
      }
      expect(freshWorker.outbound).toEqual([CERTS_URL])
    } finally {
      await freshWorker.stop()
    }
  })

  it('answers 401 instead of hanging when the certs endpoint stalls', async () => {
    const stalledWorker = await startWorker({
      bindings: { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
      outboundHandler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 8_000))
        return Response.json({ keys: activeJwks })
      },
    })
    try {
      await migrate(stalledWorker.db)
      const headers = { 'Cf-Access-Jwt-Assertion': await signJwt(primaryKey) }
      const responses = await Promise.all(
        [1, 2, 3].map(() =>
          stalledWorker.mf.dispatchFetch('http://localhost/api/dashboard', { headers }),
        ),
      )
      expect(responses.map((res) => res.status)).toEqual([401, 401, 401])
      expect(stalledWorker.outbound).toEqual([CERTS_URL])
    } finally {
      await stalledWorker.stop()
    }
  }, 30_000)
})

describe('JWKS fetch limits', () => {
  const config = parseAccessConfig({ ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD })!

  beforeEach(() => clearJwksCache())

  /** A fetcher whose behaviour can be swapped, counting its calls. */
  function fakeCerts(initial: () => Promise<Response>) {
    const certs = {
      calls: 0,
      respond: initial,
      fetcher: (async () => {
        certs.calls++
        return certs.respond()
      }) as unknown as typeof fetch,
    }
    return certs
  }

  const serve = (key: TestSigningKey) => async () => Response.json({ keys: [key.publicJwk] })

  it('picks up a rotated key once the refresh cooldown has passed', async () => {
    const certs = fakeCerts(serve(primaryKey))
    const nowMs = Date.now()
    const verify = async (key: TestSigningKey, atMs: number) =>
      (await verifyAccessJwt(await signJwt(key), config, { nowMs: atMs, fetcher: certs.fetcher })).ok

    expect(await verify(primaryKey, nowMs)).toBe(true)
    certs.respond = serve(rotatedKey)
    expect(await verify(rotatedKey, nowMs + JWKS_REFRESH_COOLDOWN_MS - 1)).toBe(false)
    expect(certs.calls).toBe(1)
    expect(await verify(rotatedKey, nowMs + JWKS_REFRESH_COOLDOWN_MS)).toBe(true)
    expect(certs.calls).toBe(2)
  })

  it('waits for the failure cooldown before retrying a failing endpoint', async () => {
    const certs = fakeCerts(async () => new Response('down', { status: 503 }))
    const nowMs = Date.now()
    const jwt = await signJwt(primaryKey)
    const verify = async (atMs: number) =>
      (await verifyAccessJwt(jwt, config, { nowMs: atMs, fetcher: certs.fetcher })).ok

    expect(await verify(nowMs)).toBe(false)
    certs.respond = serve(primaryKey)
    expect(await verify(nowMs + JWKS_FAILURE_COOLDOWN_MS - 1)).toBe(false)
    expect(certs.calls).toBe(1)
    expect(await verify(nowMs + JWKS_FAILURE_COOLDOWN_MS)).toBe(true)
    expect(certs.calls).toBe(2)
  })

  it('gives up on a fetch that never settles, even if it ignores the abort signal', async () => {
    const certs = fakeCerts(() => new Promise<Response>(() => {}))
    const nowMs = Date.now()
    const jwt = await signJwt(primaryKey)
    const verify = (atMs: number) =>
      verifyAccessJwt(jwt, config, { nowMs: atMs, jwksTimeoutMs: 50, fetcher: certs.fetcher })

    const results = await Promise.all([verify(nowMs), verify(nowMs)])
    expect(results.map((result) => result.ok)).toEqual([false, false])
    expect(certs.calls).toBe(1)

    // The dead fetch is replaced rather than awaited forever.
    certs.respond = serve(primaryKey)
    expect((await verify(nowMs + 50)).ok).toBe(true)
    expect(certs.calls).toBe(2)
  })

  it('treats an empty or all-malformed JWKS as a failure and retries after the failure cooldown', async () => {
    for (const badBody of [
      { keys: [] },
      {
        keys: [
          { kty: 'RSA', kid: 'bad-rsa', n: '!!!', e: 'AQAB' },
          { kty: 'RSA', kid: 'tiny-rsa', n: 'AAAA', e: 'AQAB' },
          { kty: 'EC', kid: 'ec-key' },
        ],
      },
    ]) {
      clearJwksCache()
      const certs = fakeCerts(async () => Response.json(badBody))
      const nowMs = Date.now()
      const jwt = await signJwt(primaryKey)
      const verify = async (atMs: number) =>
        (await verifyAccessJwt(jwt, config, { nowMs: atMs, fetcher: certs.fetcher })).ok

      expect(await verify(nowMs)).toBe(false)
      expect(certs.calls).toBe(1)

      certs.respond = serve(primaryKey)
      expect(await verify(nowMs + JWKS_FAILURE_COOLDOWN_MS - 1)).toBe(false)
      expect(certs.calls).toBe(1)
      expect(await verify(nowMs + JWKS_FAILURE_COOLDOWN_MS)).toBe(true)
      expect(certs.calls).toBe(2)
    }
  })

  it('keeps cached keys and uses the failure cooldown when a refresh returns an empty or all-malformed JWKS', async () => {
    const certs = fakeCerts(serve(primaryKey))
    const nowMs = Date.now()
    const verify = async (key: TestSigningKey, atMs: number) =>
      (await verifyAccessJwt(await signJwt(key), config, { nowMs: atMs, fetcher: certs.fetcher })).ok

    expect(await verify(primaryKey, nowMs)).toBe(true)
    expect(certs.calls).toBe(1)

    certs.respond = async () =>
      Response.json({ keys: [{ kty: 'RSA', kid: 'broken', n: '!!!', e: 'AQAB' }] })
    const refreshAt = nowMs + JWKS_REFRESH_COOLDOWN_MS
    expect(await verify(rotatedKey, refreshAt)).toBe(false)
    expect(certs.calls).toBe(2)

    // Previously cached keys remain usable.
    expect(await verify(primaryKey, refreshAt + 1)).toBe(true)
    expect(certs.calls).toBe(2)

    // Recovery happens after the 5 s failure cooldown, not the 30 s refresh cooldown.
    certs.respond = serve(rotatedKey)
    expect(await verify(rotatedKey, refreshAt + JWKS_FAILURE_COOLDOWN_MS - 1)).toBe(false)
    expect(certs.calls).toBe(2)
    expect(await verify(rotatedKey, refreshAt + JWKS_FAILURE_COOLDOWN_MS)).toBe(true)
    expect(certs.calls).toBe(3)
  })

  it('ignores individual malformed keys when the JWKS still contains a valid key', async () => {
    const certs = fakeCerts(async () =>
      Response.json({
        keys: [{ kty: 'RSA', kid: 'bad-rsa', n: '!!!', e: 'AQAB' }, primaryKey.publicJwk],
      }),
    )
    const result = await verifyAccessJwt(await signJwt(primaryKey), config, {
      fetcher: certs.fetcher,
    })
    expect(result.ok).toBe(true)
    expect(certs.calls).toBe(1)
  })
})

describe('Fail-closed config and gated local dev bypass', () => {
  it('fails closed when ACCESS_TEAM_DOMAIN is invalid without reaching the network', async () => {
    const worker = await startWorker({
      bindings: {
        ACCESS_TEAM_DOMAIN: 'http://evil.example/path',
        ACCESS_AUD: AUD,
      },
    })
    try {
      await migrate(worker.db)
      const { token: readToken } = await createApiToken(worker.db, {
        name: 'Pre-existing Reader',
        scope: 'read',
      })
      const res = await worker.mf.dispatchFetch('http://localhost/api/tokens', {
        headers: { 'Cf-Access-Jwt-Assertion': 'a.b.c' },
      })
      expect(res.status).toBe(401)

      const bearerRes = await worker.mf.dispatchFetch('http://localhost/api/dashboard', {
        headers: { Authorization: `Bearer ${readToken}` },
      })
      expect(bearerRes.status).toBe(401)
      expect(worker.outbound).toEqual([])
    } finally {
      await worker.stop()
    }
  })

  it('fails closed with 401 for existing Bearer tokens when Access config is missing', async () => {
    const worker = await startWorker()
    try {
      await migrate(worker.db)
      const { token: readToken } = await createApiToken(worker.db, {
        name: 'Existing Reader',
        scope: 'read',
      })
      const { token: pushToken } = await createApiToken(worker.db, {
        name: 'Existing Pusher',
        scope: 'push',
      })

      for (const [method, path, token] of [
        ['GET', '/api/dashboard', readToken],
        ['POST', '/mcp', readToken],
        ['POST', '/api/ingest', pushToken],
      ] as const) {
        const res = await worker.mf.dispatchFetch(`http://localhost${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}` },
        })
        expect(res.status).toBe(401)
        expect(res.headers.get('cache-control')).toBe('no-store')
      }
      expect(worker.outbound).toEqual([])
    } finally {
      await worker.stop()
    }
  })

  it('allows DEV_AUTH_BYPASS=1 only on loopback when Access bindings are unset', async () => {
    const devWorker = await startWorker({
      bindings: { DEV_AUTH_BYPASS: '1' },
    })
    try {
      await migrate(devWorker.db)
      const { token: readToken } = await createApiToken(devWorker.db, {
        name: 'Local Reader',
        scope: 'read',
      })

      // Loopback succeeds (including Bearer testing locally).
      const loopbackRes = await devWorker.mf.dispatchFetch('http://localhost/api/tokens')
      expect(loopbackRes.status).toBe(200)
      expect(loopbackRes.headers.get('cache-control')).toBe('no-store')

      const loopbackBearerRes = await devWorker.mf.dispatchFetch('http://localhost/api/dashboard', {
        headers: { Authorization: `Bearer ${readToken}` },
      })
      expect(loopbackBearerRes.status).toBe(503)
      await waitForBackground(loopbackBearerRes)

      // Cross-origin writes are still rejected under local dev bypass.
      const crossOriginDevWrite = await devWorker.mf.dispatchFetch('http://localhost/api/tokens', {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Evil Local' }),
      })
      expect(crossOriginDevWrite.status).toBe(403)

      // Non-loopback hostname is refused even with DEV_AUTH_BYPASS=1 or a Bearer token.
      const prodHostRes = await devWorker.mf.dispatchFetch('https://linkwatt.example/api/tokens')
      expect(prodHostRes.status).toBe(401)

      const prodHostBearerRes = await devWorker.mf.dispatchFetch(
        'https://linkwatt.example/api/dashboard',
        { headers: { Authorization: `Bearer ${readToken}` } },
      )
      expect(prodHostBearerRes.status).toBe(401)
    } finally {
      await devWorker.stop()
    }

    // Never bypasses when Access bindings are configured.
    const hybridWorker = await startWorker({
      bindings: {
        DEV_AUTH_BYPASS: '1',
        ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
        ACCESS_AUD: AUD,
      },
    })
    try {
      await migrate(hybridWorker.db)
      const res = await hybridWorker.mf.dispatchFetch('http://localhost/api/tokens')
      expect(res.status).toBe(401)
    } finally {
      await hybridWorker.stop()
    }
  })
})

describe('API / MCP Bearer tokens CRUD and scope enforcement', () => {
  let worker: Awaited<ReturnType<typeof startWorker>>

  beforeAll(async () => {
    worker = await startWorker({
      bindings: { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD },
      outboundHandler: (request) => {
        if (request.url === CERTS_URL) return Response.json({ keys: [primaryKey.publicJwk] })
        return new Response('Unexpected', { status: 500 })
      },
    })
    await migrate(worker.db)
  }, 60_000)

  afterAll(() => worker?.stop())

  beforeEach(async () => {
    await worker.db.prepare('DELETE FROM api_token').run()
  })

  const call = (path: string, init?: Parameters<typeof worker.mf.dispatchFetch>[1]) =>
    worker.mf.dispatchFetch('http://localhost' + path, init)

  const accessHeaders = async () => ({
    'Cf-Access-Jwt-Assertion': await signJwt(primaryKey),
  })

  it('creates, lists, and revokes tokens behind Access without ever storing plaintext', async () => {
    // Initially empty.
    const emptyRes = await call('/api/tokens', { headers: await accessHeaders() })
    expect(emptyRes.status).toBe(200)
    expect(emptyRes.headers.get('cache-control')).toBe('no-store')
    expect(await emptyRes.json()).toEqual({ tokens: [] })

    // Invalid payloads return 400.
    const badJson = await call('/api/tokens', {
      method: 'POST',
      headers: { ...(await accessHeaders()), 'Content-Type': 'application/json' },
      body: '{invalid',
    })
    expect(badJson.status).toBe(400)

    const badScope = await call('/api/tokens', {
      method: 'POST',
      headers: { ...(await accessHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', scope: 'admin' }),
    })
    expect(badScope.status).toBe(400)

    for (const name of ['\0hidden', 'two\nlines']) {
      const badName = await call('/api/tokens', {
        method: 'POST',
        headers: { ...(await accessHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      expect(badName.status).toBe(400)
    }

    // Create a read token (default scope).
    const createRes = await call('/api/tokens', {
      method: 'POST',
      headers: { ...(await accessHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Claude MCP' }),
    })
    expect(createRes.status).toBe(201)
    expect(createRes.headers.get('cache-control')).toBe('no-store')
    const created = (await createRes.json()) as {
      id: string
      name: string
      tokenPrefix: string
      scope: string
      createdAt: string
      lastUsedAt: string | null
      revokedAt: string | null
      token: string
    }
    expect(created.name).toBe('Claude MCP')
    expect(created.scope).toBe('read')
    expect(created.token).toMatch(TOKEN_FORMAT_RE)
    expect(created.tokenPrefix).toBe(created.token.slice(0, 12))
    expect(created.lastUsedAt).toBeNull()
    expect(created.revokedAt).toBeNull()
    expect(created).not.toHaveProperty('tokenHash')
    expect(created).not.toHaveProperty('token_hash')

    // Confirm plaintext is never stored in D1 and hash matches SHA-256 hex.
    const dbRows = (await worker.db.prepare('SELECT * FROM api_token').all()).results as Record<
      string,
      unknown
    >[]
    expect(dbRows).toHaveLength(1)
    expect(dbRows[0].token_hash).toBe(await hashApiToken(created.token))
    for (const value of Object.values(dbRows[0])) {
      if (typeof value === 'string') {
        expect(value).not.toContain(created.token)
      }
    }

    // List returns metadata only, never hash or plaintext.
    const listRes = await call('/api/tokens', { headers: await accessHeaders() })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { tokens: Record<string, unknown>[] }
    expect(listBody.tokens).toHaveLength(1)
    expect(listBody.tokens[0]).toEqual({
      id: created.id,
      name: 'Claude MCP',
      tokenPrefix: created.tokenPrefix,
      scope: 'read',
      createdAt: created.createdAt,
      lastUsedAt: null,
      revokedAt: null,
    })
    expect(JSON.stringify(listBody)).not.toContain(created.token)
    expect(JSON.stringify(listBody)).not.toContain(String(dbRows[0].token_hash))

    // Unknown delete returns 404.
    const missingDel = await call('/api/tokens/does-not-exist', {
      method: 'DELETE',
      headers: await accessHeaders(),
    })
    expect(missingDel.status).toBe(404)

    // Revoke token sets revoked_at and is idempotent.
    const delRes = await call(`/api/tokens/${created.id}`, {
      method: 'DELETE',
      headers: await accessHeaders(),
    })
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as { id: string; revokedAt: string }
    expect(delBody.id).toBe(created.id)
    expect(typeof delBody.revokedAt).toBe('string')

    const delAgain = await call(`/api/tokens/${created.id}`, {
      method: 'DELETE',
      headers: await accessHeaders(),
    })
    expect(delAgain.status).toBe(200)
    expect(await delAgain.json()).toEqual(delBody)
  })

  it('enforces Bearer token auth, scopes, revocation, and updates last_used_at', async () => {
    const createToken = async (name: string, scope: 'read' | 'push') => {
      const res = await call('/api/tokens', {
        method: 'POST',
        headers: { ...(await accessHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, scope }),
      })
      return (await res.json()) as { id: string; token: string }
    }

    const readTok = await createToken('Reader', 'read')
    const pushTok = await createToken('Home Collector', 'push')

    // Valid read token accesses read-only /api/* and /mcp routes: 503 placeholder, and the MCP
    // endpoint refuses a GET (405) and an empty POST (415).
    for (const [method, path, status] of [
      ['GET', '/api', 503],
      ['GET', '/api/dashboard', 503],
      ['GET', '/api/export.csv', 503],
      ['GET', '/mcp', 405],
      ['POST', '/mcp', 415],
      ['GET', '/mcp/sse', 503],
      ['POST', '/mcp/messages', 503],
      ['GET', '/api/mcp', 503],
      ['POST', '/api/mcp', 503],
    ] as const) {
      const res = await call(path, {
        method,
        headers: { Authorization: `Bearer ${readTok.token}` },
      })
      expect(res.status).toBe(status)
      expect(res.headers.get('cache-control')).toBe('no-store')
      await waitForBackground(res)
    }

    // last_used_at was populated for readTok without breaking reads.
    const afterReadList = (await (
      await call('/api/tokens', { headers: await accessHeaders() })
    ).json()) as { tokens: { id: string; lastUsedAt: string | null }[] }
    const readMeta = afterReadList.tokens.find((t) => t.id === readTok.id)!
    expect(readMeta.lastUsedAt).not.toBeNull()

    // Read token is forbidden (403) on push ingest, settings, sync, tokens, and writes.
    for (const [method, path] of [
      ['POST', '/api/ingest'],
      ['POST', '/api/ingest/push'],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings'],
      ['GET', '/api/sync'],
      ['POST', '/api/sync'],
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens'],
      ['DELETE', `/api/tokens/${readTok.id}`],
      ['POST', '/api'],
    ] as const) {
      const res = await call(path, {
        method,
        headers: { Authorization: `Bearer ${readTok.token}` },
      })
      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('no-store')
    }

    // Valid push token accesses POST /api/ingest/*: 503 placeholder, 415 for an empty push.
    for (const [path, status] of [
      ['/api/ingest', 503],
      ['/api/ingest/push', 415],
    ] as const) {
      const res = await call(path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${pushTok.token}` },
      })
      expect(res.status).toBe(status)
      expect(res.headers.get('cache-control')).toBe('no-store')
      await waitForBackground(res)
    }

    // Push token is forbidden (403) on read-only /api/*, /mcp, settings, sync, tokens.
    for (const [method, path] of [
      ['GET', '/api/dashboard'],
      ['GET', '/mcp'],
      ['POST', '/mcp'],
      ['GET', '/api/settings'],
      ['GET', '/api/tokens'],
      ['POST', '/api/sync'],
      ['GET', '/api/ingest'],
    ] as const) {
      const res = await call(path, {
        method,
        headers: { Authorization: `Bearer ${pushTok.token}` },
      })
      expect(res.status).toBe(403)
    }

    // Malformed / unknown Bearer headers return 401.
    for (const header of [
      '',
      'Bearer',
      'Bearer ',
      'Bearer not-a-valid-token',
      'Bearer lw_short',
      `Bearer lw_${'A'.repeat(43)}`,
      'Basic dXNlcjpwYXNz',
    ]) {
      const res = await call('/api/dashboard', {
        headers: { Authorization: header },
      })
      expect(res.status).toBe(401)
    }

    // Revoking readTok immediately makes it return 401 everywhere.
    await call(`/api/tokens/${readTok.id}`, {
      method: 'DELETE',
      headers: await accessHeaders(),
    })
    for (const [method, path] of [
      ['GET', '/api/dashboard'],
      ['POST', '/mcp'],
      ['GET', '/api/tokens'],
    ] as const) {
      const res = await call(path, {
        method,
        headers: { Authorization: `Bearer ${readTok.token}` },
      })
      expect(res.status).toBe(401)
    }
  })

  it('rejects a separate-AUD service JWT on its own while enforcing Bearer scopes alongside it', async () => {
    const createRes = await call('/api/tokens', {
      method: 'POST',
      headers: { ...(await accessHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Scoped Reader', scope: 'read' }),
    })
    const readTok = (await createRes.json()) as { id: string; token: string }

    const serviceJwt = await signJwt(primaryKey, {
      aud: ['aud-separate-service-auth-app'],
      email: undefined,
      nbf: undefined,
    })

    // Without a Bearer token, the separate-AUD service JWT cannot mint tokens or read data.
    const mintAttempt = await call('/api/tokens', {
      method: 'POST',
      headers: {
        'Cf-Access-Jwt-Assertion': serviceJwt,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Escalated', scope: 'push' }),
    })
    expect(mintAttempt.status).toBe(401)

    // Alongside a read Bearer token, Bearer scopes and revocation remain enforced.
    const allowedRead = await call('/api/dashboard', {
      headers: {
        'Cf-Access-Jwt-Assertion': serviceJwt,
        Authorization: `Bearer ${readTok.token}`,
      },
    })
    expect(allowedRead.status).toBe(503)
    await waitForBackground(allowedRead)

    const forbiddenPush = await call('/api/ingest', {
      method: 'POST',
      headers: {
        'Cf-Access-Jwt-Assertion': serviceJwt,
        Authorization: `Bearer ${readTok.token}`,
      },
    })
    expect(forbiddenPush.status).toBe(403)

    const forbiddenMint = await call('/api/tokens', {
      method: 'POST',
      headers: {
        'Cf-Access-Jwt-Assertion': serviceJwt,
        Authorization: `Bearer ${readTok.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Escalated', scope: 'push' }),
    })
    expect(forbiddenMint.status).toBe(403)

    await call(`/api/tokens/${readTok.id}`, {
      method: 'DELETE',
      headers: await accessHeaders(),
    })
    const revokedRead = await call('/api/dashboard', {
      headers: {
        'Cf-Access-Jwt-Assertion': serviceJwt,
        Authorization: `Bearer ${readTok.token}`,
      },
    })
    expect(revokedRead.status).toBe(401)
  })

  it('requires application/json for token creation and blocks cross-origin browser writes', async () => {
    const jwt = await signJwt(primaryKey)

    // Non-JSON Content-Type on POST /api/tokens returns 415 without creating a token.
    for (const contentType of [
      undefined,
      'text/plain',
      'text/plain; charset=utf-8',
      'application/x-www-form-urlencoded',
    ]) {
      const headers: Record<string, string> = { 'Cf-Access-Jwt-Assertion': jwt }
      if (contentType !== undefined) headers['Content-Type'] = contentType
      const res = await call('/api/tokens', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Text Plain CSRF', scope: 'push' }),
      })
      expect(res.status).toBe(415)
    }

    // Cross-origin / cross-site browser writes are rejected with 403 across write routes.
    const csrfHeaderSets: Record<string, string>[] = [
      {
        'Cf-Access-Jwt-Assertion': jwt,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      { 'Cf-Access-Jwt-Assertion': jwt, Origin: 'null', 'Content-Type': 'application/json' },
      {
        'Cf-Access-Jwt-Assertion': jwt,
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      {
        'Cf-Access-Jwt-Assertion': jwt,
        'Sec-Fetch-Site': 'same-site',
        'Content-Type': 'application/json',
      },
      {
        'Cf-Access-Jwt-Assertion': jwt,
        Referer: 'https://evil.example/form',
        'Content-Type': 'application/json',
      },
      { Cookie: `CF_Authorization=${jwt}`, 'Content-Type': 'application/json' },
      { Cookie: `CF_Authorization=${jwt}`, 'Content-Type': 'text/plain' },
    ]
    for (const headers of csrfHeaderSets) {
      const tokenRes = await call('/api/tokens', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Blocked CSRF', scope: 'push' }),
      })
      expect(tokenRes.status).toBe(403)

      const syncRes = await call('/api/sync', { method: 'POST', headers })
      expect(syncRes.status).toBe(403)
    }

    // Confirm zero tokens were minted by any of the rejected requests.
    const count = await worker.db.prepare('SELECT count(*) AS n FROM api_token').first<number>('n')
    expect(count).toBe(0)

    // Same-origin browser writes with Cookie + Origin + Sec-Fetch-Site + JSON charset succeed.
    const sameOriginCreate = await call('/api/tokens', {
      method: 'POST',
      headers: {
        Cookie: `CF_Authorization=${jwt}`,
        Origin: 'http://localhost',
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'http://localhost/settings',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ name: 'Browser UI Token', scope: 'read' }),
    })
    expect(sameOriginCreate.status).toBe(201)
    const created = (await sameOriginCreate.json()) as { id: string }

    // Cross-origin DELETE is rejected, while same-origin DELETE succeeds.
    const crossOriginDelete = await call(`/api/tokens/${created.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `CF_Authorization=${jwt}`,
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      },
    })
    expect(crossOriginDelete.status).toBe(403)

    const sameOriginDelete = await call(`/api/tokens/${created.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: `CF_Authorization=${jwt}`,
        Origin: 'http://localhost',
        'Sec-Fetch-Site': 'same-origin',
      },
    })
    expect(sameOriginDelete.status).toBe(200)

    // Safe GET requests remain allowed even with cross-site navigation metadata.
    const safeGet = await call('/api/tokens', {
      headers: {
        Cookie: `CF_Authorization=${jwt}`,
        'Sec-Fetch-Site': 'cross-site',
      },
    })
    expect(safeGet.status).toBe(200)
  })

  it('throttles concurrent last_used_at updates atomically and never regresses last_used_at', async () => {
    const baseMs = Date.parse('2026-12-26T20:00:00.000Z')
    const { record } = await createApiToken(
      worker.db,
      { name: 'Concurrent Reader', scope: 'read' },
      new Date(baseMs),
    )

    // Five concurrent updates within the 60 s window only write once.
    const concurrentResults = await Promise.all(
      [0, 1_000, 2_000, 5_000, 10_000].map((offset) =>
        touchTokenLastUsed(worker.db, record.id, new Date(baseMs + offset)),
      ),
    )
    expect(concurrentResults.filter(Boolean)).toHaveLength(1)

    const afterConcurrent = await worker.db
      .prepare('SELECT last_used_at FROM api_token WHERE id = ?1')
      .bind(record.id)
      .first<string>('last_used_at')
    expect(afterConcurrent).not.toBeNull()
    const firstTouchMs = Date.parse(afterConcurrent!)

    // A later timestamp beyond the 60 s window advances last_used_at.
    const t2 = new Date(firstTouchMs + LAST_USED_UPDATE_INTERVAL_MS)
    expect(await touchTokenLastUsed(worker.db, record.id, new Date(t2.getTime() - 1))).toBe(false)
    expect(await touchTokenLastUsed(worker.db, record.id, t2)).toBe(true)

    // Out-of-order delayed updates (both slightly earlier and >60 s earlier) never regress it.
    expect(await touchTokenLastUsed(worker.db, record.id, new Date(t2.getTime() - 5_000))).toBe(false)
    expect(
      await touchTokenLastUsed(
        worker.db,
        record.id,
        new Date(t2.getTime() - LAST_USED_UPDATE_INTERVAL_MS * 2),
      ),
    ).toBe(false)

    const finalLastUsed = await worker.db
      .prepare('SELECT last_used_at FROM api_token WHERE id = ?1')
      .bind(record.id)
      .first<string>('last_used_at')
    expect(finalLastUsed).toBe(t2.toISOString())
  })
})
