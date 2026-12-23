import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_readConfig, unstable_splitSqlQuery } from 'wrangler'

const migrations = readdirSync('migrations').sort()

/** Applies migration files in order, optionally only the first `count` or from `start` on. */
export async function migrate(db: D1Database, start = 0, end = migrations.length) {
  for (const file of migrations.slice(start, end)) {
    const sql = readFileSync('migrations/' + file, 'utf8')
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)))
  }
}

/** The real Worker on workerd with a real, empty D1. Outbound requests fail the test. */
export async function startWorker() {
  // As in Keyline: memory-backed storage avoids slow SQLite journals on CI.
  let storage: string | undefined
  try {
    storage = mkdtempSync('/dev/shm/linkwatt-')
  } catch {
    // Elsewhere use Miniflare's default temporary storage.
  }
  const config = unstable_readConfig({ config: 'wrangler.jsonc' })
  const bundle = await build({
    entryPoints: [config.main!],
    bundle: true,
    format: 'esm',
    external: ['node:*'],
    conditions: ['workerd', 'worker', 'browser'],
    write: false,
  })
  const outbound: string[] = []
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      bindings: config.vars as Record<string, string>,
      d1Databases: ['DB'],
      outboundService: (request: { url: string }) => {
        outbound.push(request.url)
        throw new Error('Tests must not reach the network')
      },
    }),
    ...(storage ? { resourcePersistencePath: storage } : {}),
  })
  return {
    mf,
    outbound,
    db: (await mf.getD1Database('DB')) as unknown as D1Database,
    stop: async () => {
      await mf.dispose()
      if (storage) rmSync(storage, { recursive: true, force: true })
    },
  }
}
