import { Hono } from 'hono'
import { authMiddleware, type AppEnv, type Bindings, type Variables } from './auth/middleware'
import { registerTokenRoutes } from './auth/routes'
import { registerConsumptionRoutes } from './consumption/routes'
import { registerIngestRoutes } from './ingest/routes'
import { registerMcpRoutes } from './mcp/routes'
import { runDailySync } from './sync'
import { registerSyncRoutes } from './sync/routes'

export type { Bindings, Variables }

const app = new Hono<AppEnv>()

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

// Placeholder for unbuilt demo, API, and MCP routes.
// Protected routes are gated by `authMiddleware` above (401/403).
app.all('*', (c) => c.json({ error: 'Linkwatt est en cours de réécriture' }, 503))

export default {
  fetch: app.fetch,
  // Awaited, so that Cloudflare keeps the run alive and reports how it ended.
  scheduled: (_, env) => runDailySync(env),
} satisfies ExportedHandler<Bindings>
