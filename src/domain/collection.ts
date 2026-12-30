import { addDays, addMonths, daysBetween } from './dates.ts'
import type { MeterDataset } from './readings.ts'

// What the external collector and the instance agree on, and how the instance plans the calls.
// Plain Node also runs this file: see `src/domain/bundle.ts`.

/** Days that one Conso API call may cover. HA Linky asks for daily data by 179 days. */
export const CONSO_SPAN_DAYS: Record<MeterDataset, number> = {
  daily: 179,
  load_curve: 7,
  max_power: 179,
}

/** What Enedis keeps, about. The refusals of Enedis give the exact limit. */
export const HISTORY_MONTHS: Record<MeterDataset, number> = { daily: 36, load_curve: 24, max_power: 36 }

export function historyStart(dataset: MeterDataset, today: string): string {
  return addMonths(today, -HISTORY_MONTHS[dataset])
}

/**
 * Why a range is asked for. `recent`: the last days, with every missing day that fits in the same
 * call. `gap`: older days missed since collection started. `backfill`: days before that.
 * `retry`: days that were asked for already and came back empty or partial.
 */
export const lanes = ['recent', 'gap', 'backfill', 'retry'] as const
export type Lane = (typeof lanes)[number]

/** How a reserved call ended, as the collector reports it. Never any upstream text. */
export const callResults = [
  'ok',
  'no_data',
  'out_of_history',
  'unauthorized',
  'blocked',
  'error',
  'push_failed',
] as const
export type CallResult = (typeof callResults)[number]

/** `end` is exclusive, as in Conso API. */
export type DayRange = { start: string; end: string }
export type PlannedCall = DayRange & { dataset: MeterDataset; lane: Lane }

/** `GET /api/ingest/coverage`. Dates, counts and states only. */
export type Coverage = {
  today: string
  budget: { limit: number; used: number; remaining: number }
  /** A reserved call has not been reported yet. Nobody may call before it is, or before tomorrow. */
  busy: boolean
  ban: { active: boolean; until: string | null; by: 'worker' | 'collector' | null; ignored: boolean }
  datasets: {
    dataset: MeterDataset
    /** First day looked for, and first day that counts as a gap rather than as history. */
    from: string
    since: string
    missing: DayRange[]
    missingDays: number
    /** Among them, those asked for recently: they wait before another try. */
    waitingDays: number
    unavailableDays: number
  }[]
  next: PlannedCall[]
}

/** The state of a day. `retry` was asked for before, `waiting` was asked for too recently. */
export const mark = { wanted: 0, present: 1, waiting: 2, unavailable: 3, retry: 4, planned: 5 } as const
type Mark = (typeof mark)[keyof typeof mark]

export type DatasetDays = {
  dataset: MeterDataset
  from: string
  since: string
  /** First day that Enedis has not refused as older than its history, once it refused one. */
  floor: string | null
  /** One mark per day from `from` to yesterday. */
  marks: Uint8Array
}

/** When each kind of call was last made: ISO instants for recent/history, Paris date for retry. */
export type LastCalls = {
  recent: Partial<Record<MeterDataset, string>>
  history: Partial<Record<MeterDataset, string>>
  retry: string | null
}

const RECENT_DAYS = 7
/** While history is left to fetch, days that keep coming back empty get one call in as many days. */
const RETRY_EVERY_DAYS = 3
/** The limit of Enedis moves every day, and a run can be missed: a floor is known only roughly. */
const FLOOR_MARGIN_DAYS = 31

const isDue = (state: number) => state === mark.wanted || state === mark.retry

/**
 * Takes the call that ends with day `newest`, and goes back to the oldest due day that still fits.
 *
 * Enedis refuses a whole range when only its first days are too old. Next to such a refusal, only
 * the newer half is asked for: the limit is found in a few calls and no available day is lost.
 */
function take(days: DatasetDays, newest: number, lane: Lane): PlannedCall {
  const { dataset, from, floor, marks } = days
  const due: number[] = []
  for (let day = newest; day >= 0 && day > newest - CONSO_SPAN_DAYS[dataset]; day--) {
    if (marks[day] === mark.planned) break
    if (isDue(marks[day])) due.push(day)
  }
  let oldest = due[due.length - 1]
  if (floor !== null && oldest - daysBetween(from, floor) <= FLOOR_MARGIN_DAYS) {
    oldest = due[Math.floor((due.length - 1) / 2)]
  }
  marks.fill(mark.planned, oldest, newest + 1)
  return { dataset, lane, start: addDays(from, oldest), end: addDays(from, newest + 1) }
}

function newestDay({ marks }: DatasetDays, first: number, accepts: (state: number) => boolean): number {
  for (let day = marks.length - 1; day >= Math.max(0, first); day--) {
    if (accepts(marks[day])) return day
  }
  return -1
}

/**
 * Shares the calls of a run. The recent days of each dataset and the history take turns, the one
 * that has waited longest first, so none can starve: with 3 datasets and 3 calls, each of these
 * four gets 3 days out of 4. A dataset that skips a day loses nothing, since its next call also
 * covers the days it missed. A turn that has nothing to fetch goes to the history.
 *
 * `marks` is used as working memory.
 */
export function planCalls(
  datasets: DatasetDays[],
  calls: number,
  last: LastCalls,
  today: string,
): PlannedCall[] {
  const recent = datasets.flatMap((days) => {
    const newest = newestDay(days, days.marks.length - RECENT_DAYS, isDue)
    return newest < 0 ? [] : [take(days, newest, 'recent')]
  })

  const history: LastCalls['history'] = { ...last.history }
  let retryTurn = last.retry === null || last.retry <= addDays(today, -RETRY_EVERY_DAYS)
  let taken = 0
  const pick = (lane: Lane, state: Mark, since: (days: DatasetDays) => number): PlannedCall | null => {
    const found = datasets
      .map((days) => ({ days, newest: newestDay(days, since(days), (value) => value === state) }))
      .filter(({ newest }) => newest >= 0)
      .sort((a, b) => compare(history[a.days.dataset] ?? '', history[b.days.dataset] ?? ''))[0]
    if (!found) return null
    // After every instant: this dataset now goes last.
    history[found.days.dataset] = `~${taken++}`
    return take(found.days, found.newest, lane)
  }
  const nextHistory = (): PlannedCall | null => {
    const gap = pick('gap', mark.wanted, (days) => daysBetween(days.from, days.since))
    if (gap) return gap
    const retry = () => pick('retry', mark.retry, () => 0)
    const backfill = () => pick('backfill', mark.wanted, () => 0)
    const call = retryTurn ? (retry() ?? backfill()) : (backfill() ?? retry())
    if (call?.lane === 'retry') retryTurn = false
    return call
  }

  const lastHistory = Object.values(last.history).sort().at(-1) ?? ''
  const turns = [
    ...recent.map((call) => ({ at: last.recent[call.dataset] ?? '', next: () => call })),
    { at: lastHistory, next: nextHistory },
  ].sort((a, b) => compare(a.at, b.at))

  const plan: PlannedCall[] = []
  for (const turn of turns) {
    const call = plan.length < calls ? turn.next() : null
    if (call) plan.push(call)
  }
  while (plan.length < calls) {
    const call = nextHistory()
    if (!call) break
    plan.push(call)
  }
  return plan
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
