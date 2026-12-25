import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

/** The real Worker on workerd with a real, empty D1 and static-asset routing from wrangler.jsonc. */
export async function startWorker() {
  // As in Keyline: memory-backed storage avoids slow SQLite journals on CI.
  let storage: string | undefined
  try {
    storage = mkdtempSync('/dev/shm/linkwatt-')
  } catch {
    // Elsewhere use Miniflare's default temporary storage.
  }
  const assetsDir = mkdtempSync(join(tmpdir(), 'linkwatt-assets-'))
  writeFileSync(
    join(assetsDir, 'index.html'),
    '<!doctype html><html lang="fr"><title>Linkwatt</title></html>',
  )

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
  const runWorkerFirst = Array.isArray(config.assets?.run_worker_first)
    ? config.assets.run_worker_first
    : undefined
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      bindings: config.vars as Record<string, string>,
      d1Databases: ['DB'],
      ...(config.assets
        ? {
            assets: {
              directory: assetsDir,
              run_worker_first: config.assets.run_worker_first,
              routerConfig: {
                has_user_worker: true,
                ...(runWorkerFirst ? { static_routing: { user_worker: runWorkerFirst } } : {}),
              },
              assetConfig: {
                not_found_handling: config.assets.not_found_handling,
              },
            },
          }
        : {}),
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
      rmSync(assetsDir, { recursive: true, force: true })
    },
  }
}
