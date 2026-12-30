import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare, Response as MiniflareResponse } from 'miniflare'
import { unstable_readConfig, unstable_splitSqlQuery } from 'wrangler'

const migrations = readdirSync('migrations').sort()

let cachedBundle: Promise<string> | undefined

function buildWorkerBundle(entryPoint: string): Promise<string> {
  if (!cachedBundle) {
    cachedBundle = build({
      entryPoints: [entryPoint],
      bundle: true,
      format: 'esm',
      external: ['node:*'],
      conditions: ['workerd', 'worker', 'browser'],
      write: false,
    }).then((result) => result.outputFiles[0].text)
  }
  return cachedBundle
}

/** Applies migration files in order, optionally only the first `count` or from `start` on. */
export async function migrate(db: D1Database, start = 0, end = migrations.length) {
  for (const file of migrations.slice(start, end)) {
    const sql = readFileSync('migrations/' + file, 'utf8')
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)))
  }
}

export type OutboundHandler = (request: {
  url: string
  method: string
  headers: Headers
}) => Response | Promise<Response>

export type StartWorkerOptions = {
  bindings?: Record<string, string>
  outboundHandler?: OutboundHandler
  /** Stops the clock of the Worker at this instant. */
  now?: string
}

/** Runs before the Worker. Only a date asked without argument is the current one. */
const fixedClock = (now: string) => `{
  const Real = Date, at = Real.parse(${JSON.stringify(now)})
  globalThis.Date = class extends Real {
    constructor(...args) { super(...(args.length ? args : [at])) }
    static now() { return at }
  }
}
`

/** The real Worker on workerd with a real, empty D1 and static-asset routing from wrangler.jsonc. */
export async function startWorker(options?: StartWorkerOptions) {
  // As in Keyline: memory-backed storage avoids slow SQLite journals on CI.
  let storage: string | undefined
  try {
    storage = mkdtempSync('/dev/shm/linkwatt-')
  } catch {
    // Elsewhere use Miniflare's default temporary storage.
  }
  const assetsDir = mkdtempSync(join(tmpdir(), 'linkwatt-assets-'))
  writeFileSync(join(assetsDir, 'index.html'), readFileSync('index.html'))

  writeFileSync(join(assetsDir, 'app.html'), readFileSync('app.html'))
  const config = unstable_readConfig({ config: 'wrangler.jsonc' })
  const bundle = await buildWorkerBundle(config.main!)
  const script = options?.now ? fixedClock(options.now) + bundle : bundle
  const outbound: string[] = []
  const runWorkerFirst = Array.isArray(config.assets?.run_worker_first)
    ? config.assets.run_worker_first
    : undefined
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      bindings: {
        ...(config.vars as Record<string, string>),
        ...options?.bindings,
      },
      d1Databases: ['DB'],
      ...(config.assets
        ? {
            assets: {
              directory: assetsDir,
              binding: config.assets.binding,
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
      outboundService: async (request: { url: string; method: string; headers: Headers }) => {
        outbound.push(request.url)
        if (!options?.outboundHandler) {
          throw new Error('Tests must not reach the network')
        }
        const res = await options.outboundHandler(request)
        return new MiniflareResponse(await res.arrayBuffer(), {
          status: res.status,
          statusText: res.statusText,
          headers: Object.fromEntries(res.headers.entries()),
        })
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
