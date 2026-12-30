// Fetches from Conso API outside Cloudflare, and pushes to a Linkwatt instance. See docs/sync.md.
// Runs with plain Node 24 and no installed package: `node scripts/collector.ts`. Node only strips
// the types, so everything imported here keeps its `.ts` extension and uses no npm package.
//
// This file makes sure that whatever goes wrong ends with a fixed message and a non-zero exit code:
// by default Node prints the error, whose text or source line can hold a URL, a token or a measure.
import { createLog, type Message } from './collector-log.ts'

const log = createLog()
let finished = false
let warned = false

/** Stops at once. A call in progress stays unreported, so the instance allows no other one today. */
function abort(message: Message, code: number): never {
  finished = true
  warned = false
  log(message)
  process.exit(code)
}

process.on('uncaughtException', () => abort('unexpected', 1))
process.on('unhandledRejection', () => abort('unexpected', 1))
process.on('SIGHUP', () => abort('interrupted', 129))
process.on('SIGINT', () => abort('interrupted', 130))
process.on('SIGTERM', () => abort('interrupted', 143))
// Node prints warnings from a listener of its own. The run goes on, to report its call, then fails.
process.removeAllListeners('warning')
process.on('warning', () => {
  warned = true
})
process.on('exit', () => {
  // Unfinished: nothing was left to wait for, but the run did not end.
  if (finished && !warned) return
  log(finished ? 'runtimeWarning' : 'unexpected')
  process.exitCode = 1
})

// Imported here and not above, so that a file that cannot be loaded is handled too.
import('./collector-run.ts')
  .then(({ runCollector }) => runCollector(process.env))
  .then(
    (code) => {
      finished = true
      process.exitCode = code
    },
    () => abort('unexpected', 1),
  )
