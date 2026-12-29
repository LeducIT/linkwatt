import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { isValidIsoDate } from '../src/domain/dates'
import { meterDatasets, type MeterDataset } from '../src/domain/readings'
import { fetchHistory, pushBundle, pushUrl, readHistoryFile, type PushTarget } from './history'

const HELP = `Importe un historique de consommation. Procédure complète : docs/sync.md

  npm run import -- push --url https://linkwatt.example.com FICHIER_OU_DOSSIER...
      Envoie un CSV de Conso Downloader ou des réponses JSON de Conso API à votre instance.

  npm run import -- fetch --start AAAA-MM-JJ [--end AAAA-MM-JJ] [--datasets daily,max_power]
                          [--dir linkwatt-history] [--max-calls 3] [--url https://...]
      Télécharge l’historique depuis Conso API, 3 appels par jour au plus. Écrit un fichier par
      appel, et l’envoie aussi à votre instance avec --url. À relancer chaque jour.

Variables d’environnement, ou lignes de .import.env :
  CONSO_PRM             numéro du compteur (14 chiffres), toujours requis
  LINKWATT_PUSH_TOKEN   jeton lw_... de portée push, pour envoyer
  CONSO_API_TOKEN       jeton Conso API, pour télécharger
`

function env(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Variable ${name} manquante`)
  return value
}

function target(url: string): PushTarget {
  pushUrl(url)
  return { url, token: env('LINKWATT_PUSH_TOKEN'), prm: env('CONSO_PRM') }
}

/** A folder stands for the history files it holds. */
function expand(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path)
    .filter((file) => /\.(csv|json)$/i.test(file) && file !== 'state.json')
    .sort()
    .map((file) => join(path, file))
}

async function pushFiles(files: string[], to: PushTarget): Promise<void> {
  // Read everything first, so that an unreadable file stops the import before it starts.
  const bundles = files.map((file) => ({
    file,
    bundle: readHistoryFile(basename(file), readFileSync(file, 'utf8'), to.prm),
  }))
  for (const { file, bundle } of bundles) {
    console.log(basename(file).replaceAll(to.prm, '[PRM]'))
    await pushBundle(bundle, to)
  }
}

function date(name: string, value: string | undefined): string {
  if (!value || !isValidIsoDate(value)) throw new Error(`--${name} AAAA-MM-JJ requis`)
  return value
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      datasets: { type: 'string', default: 'daily,max_power' },
      dir: { type: 'string', default: 'linkwatt-history' },
      'max-calls': { type: 'string', default: '3' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [command, ...paths] = positionals
  if (values.help || !command) {
    console.log(HELP)
    return
  }

  if (command === 'push') {
    if (!values.url || paths.length === 0) throw new Error('--url et au moins un fichier requis')
    const files = paths.flatMap(expand)
    if (files.length === 0) throw new Error('Aucun fichier .csv ou .json à envoyer')
    await pushFiles(files, target(values.url))
    return
  }

  if (command === 'fetch') {
    const datasets = values.datasets.split(',').map((name) => name.trim())
    const unknown = datasets.find((name) => !(meterDatasets as readonly string[]).includes(name))
    if (unknown !== undefined) {
      throw new Error(`Jeu de données inconnu : ${unknown} (${meterDatasets.join(', ')})`)
    }
    if (!/^[1-3]$/.test(values['max-calls'])) throw new Error('--max-calls de 1 à 3')
    // Checked before any call is spent.
    const to = values.url ? target(values.url) : null
    const { files } = await fetchHistory({
      dir: values.dir,
      start: date('start', values.start),
      end: values.end === undefined ? undefined : date('end', values.end),
      datasets: datasets as MeterDataset[],
      maxCalls: Number(values['max-calls']),
      base: 'https://conso.boris.sh',
      token: env('CONSO_API_TOKEN'),
      prm: env('CONSO_PRM'),
    })
    if (to && files.length > 0) await pushFiles(files, to)
    return
  }

  throw new Error(`Commande inconnue : ${command}. Voir npm run import -- --help`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
