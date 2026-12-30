import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { unstable_readConfig } from 'wrangler'

const config = unstable_readConfig({ config: 'wrangler.site.jsonc' })
let outDir: string
let mf: Miniflare
let files: string[]

// A fresh site build behind the asset router of a Worker without code, as configured.
beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'linkwatt-site-'))
  await build({ mode: 'site', logLevel: 'silent', build: { outDir, emptyOutDir: true } })
  files = readdirSync(outDir, { recursive: true, encoding: 'utf8' })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      // Miniflare wants a script. The router never calls it.
      script: 'export default { fetch: () => new Response(null, { status: 500 }) }',
      compatibilityDate: config.compatibility_date,
      assets: {
        directory: outDir,
        routerConfig: { has_user_worker: false },
        assetConfig: { not_found_handling: config.assets?.not_found_handling },
      },
    }),
  )
  await mf.ready
}, 60_000)

afterAll(async () => {
  await mf?.dispose()
  rmSync(outDir, { recursive: true, force: true })
}, 60_000)

const call = (path: string) => mf.dispatchFetch('http://localhost' + path, { redirect: 'manual' })

describe('public site Worker', () => {
  it('has static files only: no code, binding, secret or cron', () => {
    expect(config.name).toBe('linkwatt-site')
    expect(config.main).toBeUndefined()
    expect(config.assets?.directory).toMatch(/dist\/site$/)
    expect(config.assets?.binding).toBeUndefined()
    expect(config.d1_databases).toEqual([])
    expect(config.vars).toEqual({})
    expect(config.triggers.crons ?? []).toEqual([])
    expect(config.routes).toBeUndefined()
  })

  it('leaves the private dashboard out of the build', () => {
    expect(files).toContain('index.html')
    expect(files).not.toContain('app.html')
    const code = files
      .filter((file) => /\.(js|css|html)$/.test(file))
      .map((file) => readFileSync(join(outDir, file), 'utf8'))
      .join('')
    expect(code).not.toContain('/api/')
    expect(code).not.toContain('/app/settings')
  })

  it('serves the public page and its files', async () => {
    const page = await call('/')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<html lang="fr">')
    for (const path of ['/favicon.svg', '/linkwatt.png', '/robots.txt']) {
      expect((await call(path)).status, path).toBe(200)
    }
  })

  it.each([
    '/app',
    '/app/',
    '/app/settings',
    '/app.html',
    '/api',
    '/api/health',
    '/api/ingest',
    '/mcp',
    '/demo',
    '/unknown',
  ])('answers 404 on %s', async (path) => {
    expect((await call(path)).status).toBe(404)
  })
})

describe('deploy workflow', () => {
  it('deploys the public site only on opt-in, with a redacted log', () => {
    const steps = readFileSync('.github/workflows/deploy.yml', 'utf8').split(/\n(?= {6}- )/)
    const site = steps.filter((step) => /build:site|wrangler\.site\.jsonc/.test(step))
    expect(site).toHaveLength(2)
    for (const step of site) expect(step).toContain("if: vars.DEPLOY_PUBLIC_SITE == 'true'")
    expect(site[1]).toContain('2>&1 | node scripts/redact.mjs')
    expect(site[1]).toContain('shell: bash')
  })
})
