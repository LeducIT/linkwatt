import { compareDates, parseEnedisStamp, stepMinutes } from './dates.ts'

export type DailyPoint = { date: string; wh: number }
export type LoadPoint = {
  ts: string
  watts: number
  step: string
  stepMinutes: number
  nature: string | null
}
/** A stamped slot of the load curve. `watts` is null when Enedis published no reading. */
export type LoadSlot = Omit<LoadPoint, 'watts'> & { watts: number | null }
export type MaxPowerPoint = { date: string; va: number; at: string }

type RawPoint = {
  v?: string | number | null
  d?: string
  p?: string
  n?: string
}

type RawGrandeur = {
  grandeurMetier?: string
  grandeurPhysique?: string
  unite?: string
  points?: RawPoint[]
}

type RawPayload = {
  grandeur?: RawGrandeur[]
  error?: unknown
  message?: string
}

export const datasetGrandeurSpecs = {
  daily: { physical: ['EA', 'CONS'], units: ['wh', 'kwh', 'mwh'] },
  load_curve: { physical: ['PA'], units: ['w', 'kw'] },
  max_power: { physical: ['PMA'], units: ['va', 'kva'] },
} as const

function asPayload(input: unknown): RawPayload {
  if (!input || typeof input !== 'object') {
    throw new Error('Réponse Conso API illisible')
  }
  return input as RawPayload
}

function numeric(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

export function pickGrandeur(
  payload: RawPayload,
  dataset: keyof typeof datasetGrandeurSpecs,
): RawGrandeur | null {
  const list = payload.grandeur ?? []
  if (list.length === 0) return null

  const spec = datasetGrandeurSpecs[dataset]
  const consumption = list.filter((g) => g.grandeurMetier !== 'PROD')
  if (consumption.length === 0) {
    throw new Error(`Grandeur de production refusée pour ${dataset}`)
  }

  let found: RawGrandeur | undefined
  for (const code of spec.physical) {
    found = consumption.find((g) => g.grandeurPhysique === code)
    if (found) break
  }
  if (!found) {
    const seen = consumption.map((g) => g.grandeurPhysique ?? '(absente)').join(', ')
    throw new Error(
      `Jeu de données incompatible pour ${dataset} : grandeur physique attendue ${spec.physical.join('/')} (reçu : ${seen})`,
    )
  }

  if (found.unite !== undefined) {
    const unit = found.unite.toLowerCase()
    if (!(spec.units as readonly string[]).includes(unit)) {
      throw new Error(
        `Unité incompatible pour ${dataset} : attendu ${spec.units.join('/')} (reçu : ${found.unite})`,
      )
    }
  }

  return found
}

function toWh(value: number, unite: string | undefined): number {
  const unit = (unite ?? 'Wh').toLowerCase()
  if (unit === 'kwh') return Math.round(value * 1000)
  if (unit === 'mwh') return Math.round(value * 1_000_000)
  return Math.round(value)
}

function toWatts(value: number, unite: string | undefined): number {
  const unit = (unite ?? 'W').toLowerCase()
  if (unit === 'kw') return Math.round(value * 1000)
  return Math.round(value)
}

function toVa(value: number, unite: string | undefined): number {
  const unit = (unite ?? 'VA').toLowerCase()
  if (unit === 'kva') return Math.round(value * 1000)
  return Math.round(value)
}

export function parseDailyConsumption(input: unknown): DailyPoint[] {
  const payload = asPayload(input)
  const grandeur = pickGrandeur(payload, 'daily')
  const points = grandeur?.points ?? []
  const out: DailyPoint[] = []
  for (const point of points) {
    if (!point.d) continue
    if (point.d.length > 10 && point.d.slice(11) !== '00:00' && point.d.slice(11) !== '00:00:00') {
      throw new Error(`Horodatage quotidien invalide : ${point.d}`)
    }
    const value = numeric(point.v)
    if (value === null) continue
    out.push({ date: point.d.slice(0, 10), wh: toWh(value, grandeur?.unite) })
  }
  return out.sort((a, b) => compareDates(a.date, b.date))
}

export function inferStepFromSpacing(points: { ts: string }[]): string {
  for (let i = 0; i + 1 < points.length; i++) {
    const a = parseEnedisStamp(points[i].ts)
    const b = parseEnedisStamp(points[i + 1].ts)
    const minutesA = a.hour * 60 + a.minute
    const minutesB = b.hour * 60 + b.minute
    let delta = minutesB - minutesA
    if (a.date !== b.date) delta += 24 * 60
    if (delta <= 0) continue
    if (delta === 60) return 'PT60M'
    if (delta === 30) return 'PT30M'
    if (delta === 15) return 'PT15M'
    if (delta === 10) return 'PT10M'
    return delta >= 45 ? 'PT60M' : 'PT30M'
  }
  return 'PT60M'
}

/** The step of a load curve whose points carry no `p`, from the spacing of its first stamps. */
export function inferLoadStep(points: { d?: string }[]): string {
  const sample: { ts: string }[] = []
  for (let i = 0; i < points.length && sample.length < 4; i++) {
    const d = points[i].d
    if (d) sample.push({ ts: normalizeStamp(d) })
  }
  return inferStepFromSpacing(sample)
}

/**
 * Keeps one slot per stamped point, null readings included: in the repeated autumn
 * hour, only the position of a point tells which of the two instants its stamp names.
 * `toIntervals()` drops the null readings once every instant is resolved.
 */
export function parseLoadCurve(input: unknown): LoadSlot[] {
  const payload = asPayload(input)
  const grandeur = pickGrandeur(payload, 'load_curve')
  const raw = grandeur?.points ?? []
  const unite = grandeur?.unite

  let inferred: string | undefined
  let inferredMinutes = 60
  const getInferred = () => {
    if (inferred === undefined) {
      inferred = inferLoadStep(raw)
      inferredMinutes = stepMinutes(inferred)
    }
    return inferred
  }

  const out: LoadSlot[] = []
  for (let i = 0; i < raw.length; i++) {
    const point = raw[i]
    if (!point.d) continue
    if (point.d.length < 16) {
      throw new Error(`Horodatage de courbe de charge sans heure : ${point.d}`)
    }
    const watts = numeric(point.v)
    const explicitMinutes = point.p ? stepMinutes(point.p, 0) : 0
    const step = explicitMinutes > 0 ? (point.p as string) : getInferred()
    const minutes = explicitMinutes > 0 ? explicitMinutes : inferredMinutes
    out.push({
      ts: normalizeStamp(point.d),
      watts: watts === null ? null : toWatts(watts, unite),
      step,
      stepMinutes: minutes,
      nature: point.n ?? null,
    })
  }
  return out
}

export function parseMaxPower(input: unknown): MaxPowerPoint[] {
  const payload = asPayload(input)
  const grandeur = pickGrandeur(payload, 'max_power')
  const points = grandeur?.points ?? []
  const out: MaxPowerPoint[] = []
  for (const point of points) {
    if (!point.d) continue
    const value = numeric(point.v)
    if (value === null) continue
    const at = normalizeStamp(point.d)
    out.push({ date: at.slice(0, 10), va: toVa(value, grandeur?.unite), at })
  }
  return out.sort((a, b) => compareDates(a.date, b.date))
}

export function detectGranularity(points: LoadSlot[]): 'hourly' | 'half-hour' | 'other' | 'none' {
  if (points.length === 0) return 'none'
  const counts = new Map<number, number>()
  for (const point of points) {
    counts.set(point.stepMinutes, (counts.get(point.stepMinutes) ?? 0) + 1)
  }
  let best = 0
  let bestCount = 0
  for (const [step, count] of counts) {
    if (count > bestCount) {
      best = step
      bestCount = count
    }
  }
  if (best === 60) return 'hourly'
  if (best === 30) return 'half-hour'
  return 'other'
}

function normalizeStamp(stamp: string): string {
  if (stamp.length === 10) return `${stamp} 00:00:00`
  if (stamp.length === 16) return `${stamp}:00`
  return stamp.replace('T', ' ').slice(0, 19)
}

export function energyWh(point: LoadPoint): number {
  return point.watts * (point.stepMinutes / 60)
}
