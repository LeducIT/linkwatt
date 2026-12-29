import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addDays, compareDates, isValidIsoDate, parisToday } from '../src/domain/dates'
import { meterFingerprint, METER_HEADER } from '../src/domain/meter'
import { datasetGrandeurSpecs } from '../src/domain/parse'
import { meterDatasets, type MeasurePayload, type MeterDataset } from '../src/domain/readings'
import { BACK_OFF_DAYS, CONSO_MAX_DAILY_CALLS } from '../src/worker/sync/budget'
import { assertConsoRequest, ConsoError, fetchConso } from '../src/worker/ingest/conso'
import { chunkBundle, type Bundle } from '../src/worker/ingest/source'

type Io = {
  fetcher?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/* Reading files */

type CsvRow = { end: string; ms: number; minutes: number | null; kw: string }

const STAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
const paris = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Paris',
  dateStyle: 'short',
  timeStyle: 'medium',
})

/** A CSV stamp as Enedis writes it, in Paris time, with its instant (exact only with an offset). */
function readStamp(value: string, line: number): { local: string; ms: number; exact: boolean } {
  const unreadable = () => new Error(`Date illisible à la ligne ${line} : ${value}`)
  const match = STAMP.exec(value)
  if (!match) throw unreadable()
  const [, date, time, seconds = '00', offset = 'Z'] = match
  const zone =
    offset === 'Z' || offset.includes(':') ? offset : `${offset.slice(0, 3)}:${offset.slice(3)}`
  const ms = Date.parse(`${date}T${time}:${seconds}${zone}`)
  // `Date.parse` rolls 31 February over to March.
  if (!isValidIsoDate(date) || Number.isNaN(ms)) throw unreadable()
  const exact = match[4] !== undefined
  return { local: exact ? paris.format(ms) : `${date} ${time}:${seconds}`, ms, exact }
}

/**
 * The load curve exported by the Conso Downloader extension: `debut;fin;kW`, with a decimal
 * comma. Becomes the Conso API response for the same period, stamped at the end of intervals.
 */
export function csvToMeasure(text: string): MeasurePayload {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0].replace(/["\s]/g, '').toLowerCase() !== 'debut;fin;kw') {
    throw new Error('CSV non reconnu : colonnes attendues debut;fin;kW')
  }
  const rows: CsvRow[] = []
  let exact = true
  const steps = new Map<number, number>()
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue
    const cells = lines[i].split(';').map((cell) => cell.replace(/"/g, '').trim())
    if (cells.length !== 3) throw new Error(`Ligne ${i + 1} incomplète`)
    const start = readStamp(cells[0], i + 1)
    const end = readStamp(cells[1], i + 1)
    // Without offsets, an interval across a clock change has a wrong length.
    const length = start.exact === end.exact ? (end.ms - start.ms) / 60_000 : 0
    const minutes = length > 0 && length <= 60 && 60 % length === 0 ? length : null
    if (minutes) steps.set(minutes, (steps.get(minutes) ?? 0) + 1)
    exact &&= end.exact
    rows.push({ end: end.local, ms: end.ms, minutes, kw: cells[2] })
  }
  if (rows.length === 0) throw new Error('CSV vide')
  // Without offsets, `ms` puts 02:00 winter time before 02:30 summer time, and `toIntervals()`
  // needs the order of the file to tell them apart: only whole days are reordered. Stable sort.
  const day = (row: CsvRow) => row.end.slice(0, 10)
  rows.sort(exact ? (a, b) => a.ms - b.ms : (a, b) => compareDates(day(a), day(b)))
  const usual = [...steps].sort((a, b) => b[1] - a[1])[0]?.[0]
  if (!usual) throw new Error('Pas de temps du CSV non reconnu')
  const points = rows.map(({ end, minutes, kw }, i) => {
    const watts = kw === '' || kw === 'null' ? null : Number(kw.replace(',', '.')) * 1000
    if (watts !== null && !Number.isFinite(watts))
      throw new Error(`Puissance illisible (mesure ${i + 1}) : ${kw}`)
    return { v: watts, d: end, p: `PT${minutes ?? usual}M` }
  })
  return { grandeur: [{ grandeurMetier: 'CONS', grandeurPhysique: 'PA', unite: 'W', points }] }
}

/** The dataset of a bare Conso API response, from the physical quantity it holds. */
function datasetOf(payload: MeasurePayload): MeterDataset {
  const codes = payload.grandeur.map((entry) => entry.grandeurPhysique ?? '')
  const found = meterDatasets.find((dataset) =>
    (datasetGrandeurSpecs[dataset].physical as readonly string[]).some((code) => codes.includes(code)),
  )
  if (!found) throw new Error('Réponse Conso API sans grandeur de consommation connue')
  return found
}

/**
 * Reads a Conso Downloader CSV, a Conso API response, or a bundle of responses by dataset.
 * Refuses a file that names another meter: its data would replace this one's.
 */
export function readHistoryFile(name: string, text: string, prm: string): Bundle {
  const refuse = () => {
    throw new Error(`${name} concerne un autre compteur que CONSO_PRM`)
  }
  if (/\.csv$/i.test(name)) {
    const [, kind, meter] = /historique_(conso|prod)_(\d{14})/.exec(name) ?? []
    if (kind === 'prod') throw new Error(`${name} contient une production, pas une consommation`)
    if (meter && meter !== prm) refuse()
    return { load_curve: csvToMeasure(text) }
  }
  const body = JSON.parse(text.replace(/^\uFEFF/, '')) as Bundle | MeasurePayload
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${name} ne contient pas de réponse Conso API`)
  }
  const bundle: Bundle =
    'grandeur' in body && Array.isArray(body.grandeur)
      ? { [datasetOf(body as MeasurePayload)]: body }
      : (body as Bundle)
  for (const payload of Object.values(bundle) as { idPrm?: unknown }[]) {
    if (payload?.idPrm !== undefined && String(payload.idPrm) !== prm) refuse()
  }
  return bundle
}

/* Pushing to an instance */

export type PushTarget = { url: string; token: string; prm: string }

const RETRY_DELAYS_MS = [2_000, 10_000, 30_000]
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Throws on an address that a token must not be sent to. */
export function pushUrl(base: string): URL {
  const url = new URL('/api/ingest/push', base)
  if (url.protocol !== 'https:' && !LOOPBACK.has(url.hostname)) {
    throw new Error('L’adresse de l’instance doit commencer par https://')
  }
  return url
}

/**
 * Splits a history with `chunkBundle()` and sends it one request at a time. Sending the same
 * data twice changes nothing, so a push that stops half-way is simply run again.
 */
export async function pushBundle(bundle: Bundle, target: PushTarget, io: Io = {}): Promise<number> {
  const { fetcher = fetch, sleep = wait, log = console.log } = io
  const url = pushUrl(target.url)
  const headers = {
    Authorization: `Bearer ${target.token}`,
    'Content-Type': 'application/json',
    [METER_HEADER]: await meterFingerprint(target.prm),
  }
  const chunks = chunkBundle(bundle)
  for (const [index, chunk] of chunks.entries()) {
    const body = JSON.stringify(chunk)
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(url, { method: 'POST', headers, body, redirect: 'manual' }).catch(
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
      if (response instanceof Response && response.ok) break
      const delay = RETRY_DELAYS_MS[attempt]
      const transient = response instanceof Error || response.status === 429 || response.status >= 500
      if (!transient || delay === undefined) {
        throw new Error(`Lot ${index + 1}/${chunks.length} refusé : ${await explain(response)}`)
      }
      await sleep(delay)
    }
    if ((index + 1) % 25 === 0 || index + 1 === chunks.length) {
      log(`${index + 1}/${chunks.length} lots envoyés`)
    }
  }
  return chunks.length
}

async function explain(response: Response | Error): Promise<string> {
  if (response instanceof Error) return response.message
  if (response.status >= 300 && response.status < 400) {
    return 'Cloudflare Access intercepte la requête. Voir « Letting Bearer clients through Access » dans le README'
  }
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null
  return typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`
}

/* Calling Conso API from the user's machine */

/** Days per call. HA Linky, by the author of Conso API, asks for daily data by 179 days. */
const SPAN: Record<MeterDataset, number> = { daily: 179, max_power: 179, load_curve: 7 }
const PAUSE_MS = 60_000

type State = {
  /** Conso API calls per Paris day, counted before each request. */
  calls: Record<string, number>
  blockedUntil?: string
  /** Ranges that Conso API refused, with its reason. Not asked for again. */
  refused: Record<string, string>
}

export type FetchOptions = {
  dir: string
  start: string
  /** Exclusive. Today in Paris by default. */
  end?: string
  datasets: MeterDataset[]
  maxCalls: number
  base: string
  token: string
  prm: string
}

/** Ranges are counted from the start date, so that they stay the same from one day to the next. */
export function planRanges(dataset: MeterDataset, start: string, end: string) {
  const ranges: { dataset: MeterDataset; start: string; end: string }[] = []
  for (let from = start; from < end; from = addDays(from, SPAN[dataset])) {
    const to = addDays(from, SPAN[dataset])
    ranges.push({ dataset, start: from, end: to < end ? to : end })
  }
  return ranges
}

/** Written aside then renamed: a crash must not lose the count of today's calls. */
function save(path: string, content: string): void {
  writeFileSync(`${path}.tmp`, content, { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

/**
 * Downloads a history over several days, one file per call, within the same daily limit as the
 * Worker. Run it again the next day: it resumes after the files that are already there.
 * Returns the files it wrote, and how many ranges are left.
 */
export async function fetchHistory(
  options: FetchOptions,
  io: Io & { now?: () => Date } = {},
): Promise<{ files: string[]; left: number }> {
  const { dir, start, datasets, base, token, prm } = options
  const { fetcher = fetch, sleep = wait, log = console.log, now = () => new Date() } = io
  const limit = Math.min(options.maxCalls, CONSO_MAX_DAILY_CALLS)
  const end = options.end ?? parisToday(now())
  if (start >= end) throw new Error('La date de début doit précéder la date de fin')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const statePath = join(dir, 'state.json')
  const state: State = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, 'utf8')) as State)
    : { calls: {}, refused: {} }
  const saveState = () => save(statePath, JSON.stringify(state, null, 2))

  const existing = readdirSync(dir)
  const keyOf = (range: { dataset: string; start: string }) => `${range.dataset}_${range.start}`
  // A dataset named twice would spend two calls on each of its ranges.
  const todo = [...new Set(datasets)]
    .flatMap((dataset) => planRanges(dataset, start, end))
    .filter(
      (range) =>
        !existing.some((file) => file.startsWith(`${keyOf(range)}_`) && file.endsWith('.json')) &&
        !(keyOf(range) in state.refused),
    )
    // Recent ranges last for every dataset, so that the end of the history is up to date.
    .sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : 0))
  for (const range of todo) assertConsoRequest({ ...range, base, token, prm })

  const files: string[] = []
  let called = false
  let left = todo.length
  const stop = (reason: string) => {
    log(reason)
    return { files, left }
  }
  if (left === 0) return stop('Historique complet : rien à télécharger.')

  for (const range of todo) {
    if (state.blockedUntil && state.blockedUntil > now().toISOString()) {
      return stop(`Conso API a bloqué cette adresse IP. Aucun appel avant le ${state.blockedUntil}.`)
    }
    const today = parisToday(now())
    const used = state.calls[today] ?? 0
    if (used >= limit) {
      return stop(`${used} appels faits aujourd’hui, ${left} restants. Relancez la commande demain.`)
    }
    if (called) await sleep(PAUSE_MS)
    called = true
    state.calls[today] = used + 1
    saveState()
    try {
      const body = await fetchConso({ ...range, base, token, prm }, fetcher)
      const file = join(dir, `${keyOf(range)}_${range.end}.json`)
      save(file, JSON.stringify({ [range.dataset]: body }))
      files.push(file)
      left--
      log(`${range.dataset} du ${range.start} au ${range.end} (exclu) : ${file}`)
    } catch (error) {
      const message = error instanceof Error ? error.message.replaceAll(prm, '[PRM]') : String(error)
      if (error instanceof ConsoError && error.blocked) {
        state.blockedUntil = new Date(now().getTime() + BACK_OFF_DAYS[0] * 86_400_000).toISOString()
        saveState()
        return stop(
          `Conso API refuse les appels (${message}). Aucun appel pendant ${BACK_OFF_DAYS[0]} jours.`,
        )
      }
      const refused = error instanceof ConsoError && error.status >= 400 && error.status < 500
      if (!refused || error.status === 401) {
        return stop(`Échec : ${message}. Relancez la commande demain, pas avant.`)
      }
      state.refused[keyOf(range)] = message
      saveState()
      left--
      log(`${range.dataset} du ${range.start} au ${range.end} refusé : ${message}`)
    }
  }
  return stop('Historique complet.')
}
