import { Hono } from 'hono'
import { authMiddleware, type AppEnv, type Bindings, type Variables } from './auth/middleware'
import { registerTokenRoutes } from './auth/routes'
import { registerBillingRoutes } from './billing'
import { registerConsumptionRoutes } from './consumption/routes'
import { registerIngestRoutes } from './ingest/routes'
import { registerMcpRoutes } from './mcp/routes'
import { registerSettingsRoutes } from './settings'
import { runDailySync } from './sync'
import { registerSyncRoutes } from './sync/routes'

export type { Bindings, Variables }

const app = new Hono<AppEnv>()

// Registered before the middlewares below, so that the static page keeps its own cache headers.
app.get('/', (c) => {
  if (c.env.ROOT_REDIRECT_TO_APP?.trim() !== '1') return c.env.ASSETS.fetch(c.req.raw)
  c.header('Cache-Control', 'no-store')
  return c.redirect('/app', 302)
})

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  await next()
})

app.use('*', authMiddleware)

app.get('/api/health', (c) => c.json({ ok: true, name: 'linkwatt' }))

registerTokenRoutes(app)
registerConsumptionRoutes(app)
registerIngestRoutes(app)
registerSyncRoutes(app)
registerMcpRoutes(app)
registerSettingsRoutes(app)
registerBillingRoutes(app)

app.on('GET', ['/app', '/app/', '/app/settings', '/app/settings/', '/app.html'], async (c) => {
  const page = await c.env.ASSETS.fetch(new URL('/app', c.req.url))
  return c.html(await page.text())
})

// Placeholder for unbuilt demo, API, and MCP routes.
// Protected routes are gated by `authMiddleware` above (401/403).
app.all('*', (c) => c.json({ error: 'Linkwatt est en cours de réécriture' }, 503))

export default {
  fetch: app.fetch,
  // Awaited, so that Cloudflare keeps the run alive and reports how it ended.
  scheduled: (_, env) => runDailySync(env),
} satisfies ExportedHandler<Bindings>
