import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { unstable_readConfig } from 'wrangler'
import { migrate, startWorker } from './worker-env'

let worker: Awaited<ReturnType<typeof startWorker>>
beforeAll(async () => {
  worker = await startWorker()
  await migrate(worker.db)
}, 60_000)
afterAll(() => worker?.stop())

const call = (path: string, method = 'GET') =>
  worker.mf.dispatchFetch('http://localhost' + path, { method })

it('serves the French public site metadata without authentication or outbound requests', async () => {
  const response = await call('/')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/text\/html/)
  const html = await response.text()
  expect(html).toContain('<html lang="fr">')
  expect(html).toContain('name="description"')
  expect(html).toContain('property="og:image"')
  expect(worker.outbound).toEqual([])
})

it('serves / as a plain static page by default, and revalidates it', async () => {
  const response = await call('/')
  expect(response.headers.get('cache-control')).not.toContain('no-store')
  const etag = response.headers.get('etag')!
  expect(etag).toBeTruthy()
  const again = await worker.mf.dispatchFetch('http://localhost/', {
    headers: { 'If-None-Match': etag },
  })
  expect(again.status).toBe(304)
  expect((await call('/', 'HEAD')).status).toBe(200)
})

it.each(['', '0', 'true'])(
  'keeps the public page at / with ROOT_REDIRECT_TO_APP=%j',
  async (v) => {
    const other = await startWorker({ bindings: { ROOT_REDIRECT_TO_APP: v } })
    try {
      const response = await other.mf.dispatchFetch('http://localhost/', { redirect: 'manual' })
      expect(response.status).toBe(200)
    } finally {
      await other.stop()
    }
  },
  60_000,
)

it('redirects only / to the dashboard with ROOT_REDIRECT_TO_APP=1', async () => {
  const redirecting = await startWorker({ bindings: { ROOT_REDIRECT_TO_APP: '1' } })
  try {
    const visit = (path: string, method = 'GET') =>
      redirecting.mf.dispatchFetch('http://localhost' + path, { method, redirect: 'manual' })
    for (const method of ['GET', 'HEAD']) {
      const response = await visit('/', method)
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe('/app')
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
    // The dashboard stays protected, the rest is as before.
    expect((await visit('/app')).status).toBe(401)
    expect((await visit('/', 'POST')).status).toBe(401)
    expect((await visit('/dashboard')).status).toBe(200)
  } finally {
    await redirecting.stop()
  }
}, 60_000)

it('keeps serving the SPA shell on other UI routes', async () => {
  for (const path of ['/demo', '/demo/overview', '/dashboard']) {
    const response = await call(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/text\/html/)
  }
})

it('answers the public health check', async () => {
  const response = await call('/api/health')
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ ok: true, name: 'linkwatt' })
})

it.each([
  ['GET', '/api/demo'],
  ['GET', '/api/demo/'],
  ['GET', '/api/demo/dashboard'],
])('keeps public demo placeholder %s %s accessible without auth', async (method, path) => {
  const response = await call(path, method)
  expect(response.status).toBe(503)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toHaveProperty('error')
  expect(worker.outbound).toEqual([])
})

it.each([
  ['GET', '/app'],
  ['GET', '/app.html'],
  ['GET', '/app/settings'],
  ['GET', '/api'],
  ['POST', '/api'],
  ['GET', '/api/dashboard'],
  ['GET', '/api/settings'],
  ['PUT', '/api/settings'],
  ['GET', '/api/export.csv'],
  ['GET', '/api/tokens'],
  ['POST', '/api/tokens'],
  ['DELETE', '/api/tokens/some-id'],
  ['GET', '/api/mcp'],
  ['POST', '/api/mcp'],
  ['POST', '/api/login'],
  ['POST', '/api/setup'],
  ['GET', '/api/sync'],
  ['POST', '/api/sync'],
  ['PATCH', '/api/sync/settings'],
  ['POST', '/api/ingest'],
  ['POST', '/api/ingest/push'],
  ['POST', '/api/demo/dashboard'],
  ['GET', '/mcp'],
  ['POST', '/mcp'],
  ['GET', '/mcp/'],
  ['POST', '/mcp/'],
  ['GET', '/mcp/sse'],
  ['POST', '/mcp/messages'],
])('fails closed with 401 on unauthenticated %s %s', async (method, path) => {
  const settings = () => worker.db.prepare('SELECT count(*) AS n FROM settings').first('n')
  const before = await settings()
  const response = await call(path, method)
  expect(response.status).toBe(401)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('www-authenticate')).toContain('Bearer')
  expect(await response.json()).toHaveProperty('error')
  expect(await settings()).toBe(before)
  expect(worker.outbound).toEqual([])
})

it('keeps what the Deploy to Cloudflare button and MCP routing rely on', () => {
  const config = unstable_readConfig({ config: 'wrangler.jsonc' })
  expect(config.workers_dev).toBe(true)
  expect(config.assets?.run_worker_first).toEqual([
    '/',
    '/api',
    '/api/*',
    '/mcp',
    '/mcp/*',
    '/app',
    '/app/*',
    '/app.html',
  ])
  expect(config.d1_databases).toEqual([
    expect.objectContaining({
      binding: 'DB',
      database_id: '00000000-0000-0000-0000-000000000001',
      migrations_dir: 'migrations',
    }),
  ])
  // Once a day only: each run may spend the whole Conso API budget.
  expect(config.triggers.crons).toEqual(['5 8 * * *'])

  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
    cloudflare?: { bindings?: Record<string, unknown> }
  }
  expect(pkg.cloudflare?.bindings).not.toHaveProperty('ACCESS_PASSWORD')
  expect(pkg.cloudflare?.bindings).toHaveProperty('ACCESS_TEAM_DOMAIN')
  expect(pkg.cloudflare?.bindings).toHaveProperty('ACCESS_AUD')

  const devVarsExample = readFileSync('.dev.vars.example', 'utf8')
  expect(devVarsExample).not.toContain('ACCESS_PASSWORD')
  expect(devVarsExample).toContain('ACCESS_TEAM_DOMAIN=')
  expect(devVarsExample).toContain('ACCESS_AUD=')

  for (const name of ['CONSO_API_TOKEN', 'CONSO_PRM', 'WEATHER_LAT', 'WEATHER_LON']) {
    expect(pkg.cloudflare?.bindings).toHaveProperty(name)
    // Listed, and empty: no real value may be committed.
    expect(devVarsExample).toMatch(new RegExp(`^${name}=$`, 'm'))
    expect(config.vars).not.toHaveProperty(name)
  }
})
