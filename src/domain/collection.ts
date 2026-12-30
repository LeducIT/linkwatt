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
  /** 1 for each of these days that was in an old range without data, even if due for a recheck. */
  empty: Uint8Array
  /** 1 for each of these days that has some stored data, even if incomplete. */
  partial?: Uint8Array
}

/** Paris dates on which each kind of call was made recently. */
export type LastCalls = {
  recent: Partial<Record<MeterDataset, readonly string[]>>
  history: readonly string[]
  retry: string | null
}

const RECENT_DAYS = 7
/** While history is left to fetch, days that keep coming back empty get one call in as many days. */
const RETRY_EVERY_DAYS = 3
/** The limit of Enedis moves every day, and a run can be missed: a floor is known only roughly. */
const FLOOR_MARGIN_DAYS = 31
/** Older days are fetched in this order: a call brings 6 months of daily totals, which matter most. */
const HISTORY_ORDER: readonly MeterDataset[] = ['daily', 'max_power', 'load_curve']
/** After as many days of load curve without data, older weeks are only probed. */
const SILENT_DAYS = 3 * CONSO_SPAN_DAYS.load_curve
/** Days skipped between two probes: with the week of the probe, one call for 3 months. */
const PROBE_SKIP_DAYS = 12 * 7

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

function newestDay(
  { marks }: DatasetDays,
  first: number,
  accepts: (state: number) => boolean,
  last = marks.length - 1,
): number {
  for (let day = last; day >= Math.max(0, first); day--) {
    if (accepts(marks[day])) return day
  }
  return -1
}

/**
 * The day with which the next backfill call of a dataset ends, or -1. Usually the newest wanted day.
 *
 * A load curve often starts long after the meter, and asking for every week before that would cost
 * about 100 calls. After 3 weeks without data, one week is tried every 3 months further back. When
 * such a probe brings data, the weeks above it are asked for until one is empty, and the backfill
 * goes on below it. Data that lasted less than 3 months between two probes can be missed.
 */
function backfillDay(days: DatasetDays): number {
  const { dataset, marks, empty, partial } = days
  const wanted = (state: number) => state === mark.wanted
  if (dataset !== 'load_curve') return newestDay(days, 0, wanted)

  /** Days without data since the last day with some, and the oldest day looked at among them. */
  let silent = 0
  let reached = 0
  for (let day = marks.length - 1; day >= 0; day--) {
    const state = marks[day]
    if (state === mark.present || partial?.[day]) {
      // Stored, completely or in part. After a silence, this is what a probe found.
      if (silent >= SILENT_DAYS) {
        const climb = climbAbove(days, day)
        if (climb >= 0) return climb
      }
      silent = 0
      if (state === mark.wanted) return day
    } else if (empty[day]) {
      silent++
      reached = day
    } else if (state === mark.wanted) {
      if (silent < SILENT_DAYS) return day
    } else if (state !== mark.unavailable) {
      // A probe of this run, or an unreported/failed probe without stored data: keep probing below.
      reached = day
    }
  }
  // The oldest month is about to leave what Enedis keeps. Trying it would start over each time the
  // window moves past an earlier try.
  if (silent < SILENT_DAYS) return -1
  return newestDay(days, FLOOR_MARGIN_DAYS, wanted, reached - 1 - PROBE_SKIP_DAYS)
}

/**
 * The newest wanted day of the week right above a probe that found data on `hit`, or -1.
 *
 * A probe can return data on its earlier days while leaving its trailing day(s) empty (`waiting`,
 * `retry`, or `no_data`), so look across up to the remaining days of the probe week. A full empty
 * or failed week above (`CONSO_SPAN_DAYS`) still stops the climb.
 */
function climbAbove(days: DatasetDays, hit: number): number {
  const { dataset, marks, empty } = days
  const span = CONSO_SPAN_DAYS[dataset]
  let up = hit + 1
  while (
    up < marks.length &&
    up - hit < span &&
    (marks[up] === mark.waiting ||
      marks[up] === mark.retry ||
      (marks[up] === mark.unavailable && Boolean(empty[up])))
  ) {
    up++
  }
  if (up >= marks.length || marks[up] !== mark.wanted) return -1
  let last = up
  while (last - up + 1 < span && marks[last + 1] === mark.wanted) last++
  return last
}

/**
 * Shares the calls of a run. The recent days of each dataset and the history take turns, the one
 * that has waited longest first, so none can starve: with 3 datasets and 3 calls, each of these
 * four gets 3 days out of 4. A dataset that skips a day loses nothing, since its next call also
 * covers the days it missed. A turn that has nothing to fetch goes to the history.
 *
 * The history does not take turns: gaps first, then older days in the order of `HISTORY_ORDER`.
 * The recent days are listed first, so that a call for old days that fails cannot stop them.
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

  const ordered = [...datasets].sort(
    (a, b) => HISTORY_ORDER.indexOf(a.dataset) - HISTORY_ORDER.indexOf(b.dataset),
  )
  let retryTurn = last.retry === null || last.retry <= addDays(today, -RETRY_EVERY_DAYS)
  const pick = (lane: Lane, newest: (days: DatasetDays) => number): PlannedCall | null => {
    for (const days of ordered) {
      const day = newest(days)
      if (day >= 0) return take(days, day, lane)
    }
    return null
  }
  const nextHistory = (): PlannedCall | null => {
    const gap = pick('gap', (days) =>
      newestDay(days, daysBetween(days.from, days.since), (state) => state === mark.wanted),
    )
    if (gap) return gap
    const retry = () => pick('retry', (days) => newestDay(days, 0, (state) => state === mark.retry))
    const backfill = () => pick('backfill', backfillDay)
    const call = retryTurn ? (retry() ?? backfill()) : (backfill() ?? retry())
    if (call?.lane === 'retry') retryTurn = false
    return call
  }

  const activeDays = [
    ...new Set([...Object.values(last.recent).flatMap((dates) => dates ?? []), ...last.history]),
  ].sort()
  const turns = [
    ...recent.map((call) => ({
      ...turnRank(last.recent[call.dataset] ?? [], activeDays),
      next: () => call,
    })),
    { ...turnRank(last.history, activeDays), next: nextHistory },
  ].sort((a, b) => compare(a.last, b.last) || a.streak - b.streak)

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
  return plan.sort((a, b) => Number(b.lane === 'recent') - Number(a.lane === 'recent'))
}

/**
 * Ranks a turn by its latest Paris date, breaking same-day ties by how many consecutive active
 * collector days it ran up to that date. Independent of the order calls ran within a day.
 */
function turnRank(
  dates: readonly string[],
  activeDays: readonly string[],
): { last: string; streak: number } {
  if (dates.length === 0) return { last: '', streak: 0 }
  const seen = new Set(dates)
  let last = ''
  for (const date of seen) if (date > last) last = date
  let streak = 0
  for (let i = activeDays.indexOf(last); i >= 0 && seen.has(activeDays[i]); i--) streak++
  return { last, streak }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
