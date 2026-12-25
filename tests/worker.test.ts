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

it('serves the SPA placeholder on UI routes', async () => {
  for (const path of ['/', '/dashboard']) {
    const response = await call(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/text\/html/)
  }
})

it('answers the health check', async () => {
  const response = await call('/api/health')
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ ok: true, name: 'linkwatt' })
})

it.each([
  ['GET', '/api'],
  ['POST', '/api'],
  ['GET', '/api/dashboard'],
  ['GET', '/api/settings'],
  ['GET', '/api/export.csv'],
  ['GET', '/api/mcp'],
  ['POST', '/api/mcp'],
  ['POST', '/api/login'],
  ['POST', '/api/setup'],
  ['POST', '/api/sync'],
  ['POST', '/api/ingest'],
  ['GET', '/mcp'],
  ['POST', '/mcp'],
  ['GET', '/mcp/'],
  ['POST', '/mcp/'],
  ['GET', '/mcp/sse'],
  ['POST', '/mcp/messages'],
])('keeps %s %s inert', async (method, path) => {
  const settings = () => worker.db.prepare('SELECT count(*) AS n FROM settings').first('n')
  const before = await settings()
  const response = await call(path, method)
  expect(response.status).toBe(503)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toHaveProperty('error')
  expect(await settings()).toBe(before)
  expect(worker.outbound).toEqual([])
})

it('keeps what the Deploy to Cloudflare button and MCP routing rely on', () => {
  const config = unstable_readConfig({ config: 'wrangler.jsonc' })
  expect(config.workers_dev).toBe(true)
  expect(config.assets?.run_worker_first).toEqual(['/api', '/api/*', '/mcp', '/mcp/*'])
  expect(config.d1_databases).toEqual([
    expect.objectContaining({
      binding: 'DB',
      database_id: '00000000-0000-0000-0000-000000000001',
      migrations_dir: 'migrations',
    }),
  ])
  // An empty list removes the v1 cron on deploy. A missing one would leave it running.
  expect(config.triggers.crons).toEqual([])
})
