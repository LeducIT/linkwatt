import type { MeterDataset } from './readings'
import type { DateRange, PeriodKind } from './periods'

/** What a day lacks, and whether something will bring it. Stored data never appears here. */
export type MissingDays = {
  /** Within the last days, which Enedis may still publish. */
  recent: number
  /** Not asked for yet. */
  pending: number
  /** Asked for already, and still missing or incomplete. It will be asked for again. */
  retrying: number
  /** Would be fetched, but the collection is paused, blocked or silent. */
  stopped: number
  /** Enedis answered that it no longer keeps these days, or that it has nothing for them. */
  tooOld: number
  noData: number
  /** Nothing is known about why, and nothing will fetch them. */
  unknown: number
}

/**
 * `active`: something fetches data every day. `paused`: the owner set its budget to 0.
 * `blocked`: Conso API refused a call, so none is made for days. `silent`: the external collector
 * stopped coming. `off`: nothing was ever set up, as when all data is imported.
 */
export type CollectionStatus = 'active' | 'paused' | 'blocked' | 'silent' | 'off'

/** First and last stored day of a dataset, and how many of its days are in the period. */
export type Stored = { first: string | null; last: string | null; days: number }

/** `GET /api/availability`: what is stored around a period, and why the rest is not. */
export type Availability = DateRange & {
  period: PeriodKind
  /** First and last day that hold anything the dashboard can show. Null on an empty instance. */
  first: string | null
  last: string | null
  stored: Record<'energy' | 'loadCurve' | 'maxPower' | 'weather', Stored>
  /** Nearest days with meter data on each side of the period. */
  previous: string | null
  next: string | null
  /** When the period has no energy, the longer ones around it that have some, shortest first. */
  wider: { period: PeriodKind; date: string; days: number }[]
  /** Date from which a tariff applies. */
  tariffFrom: string | null
  collection: {
    status: CollectionStatus
    /** The last call failed. The days are asked for again on the next run. */
    failing: boolean
    missing: Record<'energy' | 'loadCurve' | 'maxPower', MissingDays>
  }
}

/** The state of one dataset on a day, read from the database. */
export type DayMark = 'present' | 'out_of_history' | 'no_data' | 'never' | 'asked' | 'given_up'
/** Days of a period that share the same state. `reach`: the source goes back that far. */
export type MissingGroup = Record<MeterDataset, { mark: DayMark; reach: boolean }> & {
  days: number
  recent: boolean
}

export const noMissingDays = (): MissingDays => ({
  recent: 0,
  pending: 0,
  retrying: 0,
  stopped: 0,
  tooOld: 0,
  noData: 0,
  unknown: 0,
})

function explain(
  { mark, reach }: MissingGroup[MeterDataset],
  recent: boolean,
  status: CollectionStatus,
): keyof MissingDays | null {
  if (mark === 'present') return null
  if (mark === 'out_of_history') return 'tooOld'
  if (mark === 'no_data') return 'noData'
  if (!reach || mark === 'given_up' || status === 'off') return 'unknown'
  if (status !== 'active') return 'stopped'
  if (recent) return 'recent'
  return mark === 'asked' ? 'retrying' : 'pending'
}

const expected = ['recent', 'pending', 'retrying', 'stopped'] as (keyof MissingDays)[]

/** The energy of a day usually comes from its daily total, else from a whole load curve. */
function explainEnergy(daily: keyof MissingDays, curve: keyof MissingDays): keyof MissingDays {
  if (expected.includes(daily)) return daily
  return expected.includes(curve) || daily === 'unknown' ? curve : daily
}

export function countMissing(
  groups: MissingGroup[],
  status: CollectionStatus,
): Availability['collection']['missing'] {
  const energy = noMissingDays()
  const loadCurve = noMissingDays()
  const maxPower = noMissingDays()
  for (const group of groups) {
    const { days, recent } = group
    const daily = explain(group.daily, recent, status)
    const curve = explain(group.load_curve, recent, status)
    const power = explain(group.max_power, recent, status)
    if (daily && curve) energy[explainEnergy(daily, curve)] += days
    if (curve) loadCurve[curve] += days
    if (power) maxPower[power] += days
  }
  return { energy, loadCurve, maxPower }
}
