import type { Hono } from 'hono'
import type { AppEnv } from '../auth/middleware'
import { isJsonContentType } from '../auth/routes'
import { loadSyncSettings, saveSyncSettings, syncSettingsPatch } from './settings'
import { syncStatus } from './status'

/**
 * `authMiddleware` requires Cloudflare Access for each of them. None starts a sync: only the
 * cron calls Conso API, so that no user action can spend the budget.
 */
export function registerSyncRoutes(app: Hono<AppEnv>): void {
  app.get('/api/sync', async (c) => c.json(await syncStatus(c.env)))

  app.get('/api/sync/settings', async (c) => c.json(await loadSyncSettings(c.env.DB)))

  app.patch('/api/sync/settings', async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json({ error: 'Type de contenu application/json requis' }, 415)
    }
    const body: unknown = await c.req.json().catch(() => undefined)
    const parsed = syncSettingsPatch.safeParse(body)
    if (!parsed.success) {
      const details = parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.join('.')} : ${issue.message}` : issue.message,
      )
      return c.json({ error: `Réglages invalides (${details.join(' ; ')})` }, 400)
    }
    await saveSyncSettings(c.env.DB, parsed.data)
    return c.json(await loadSyncSettings(c.env.DB))
  })
}
