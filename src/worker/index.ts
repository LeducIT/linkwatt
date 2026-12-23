import { Hono } from 'hono'

export type Bindings = {
  DB: D1Database
  CONSO_API_BASE: string
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  await next()
})

app.get('/api/health', (c) => c.json({ ok: true, name: 'linkwatt' }))

// Nothing reads or writes personal data until Cloudflare Access sign-in exists.
// `ingest` has no route on purpose.
app.all('*', (c) => c.json({ error: 'Linkwatt est en cours de réécriture' }, 503))

export default app
