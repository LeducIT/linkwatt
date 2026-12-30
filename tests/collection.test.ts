import { describe, expect, it } from 'vitest'
import {
  CONSO_SPAN_DAYS,
  historyStart,
  mark,
  planCalls,
  type DatasetDays,
  type PlannedCall,
} from '../src/domain/collection'
import { addDays, daysBetween } from '../src/domain/dates'
import { meterDatasets, type MeterDataset } from '../src/domain/readings'

const START = '2026-05-10'

/** An instance reduced to what the planner reads, over many days. Every answer is complete. */
class Simulation {
  today = START
  readonly present = new Map<MeterDataset, Set<string>>()
  readonly calls: (PlannedCall & { day: string })[] = []
  private readonly last: {
    recent: Partial<Record<MeterDataset, string[]>>
    history: string[]
    retry: string | null
  } = { recent: {}, history: [], retry: null }
  private readonly since = addDays(START, -1)

  constructor(readonly datasets: readonly MeterDataset[]) {
    for (const dataset of datasets) this.present.set(dataset, new Set())
  }

  state(dataset: MeterDataset): DatasetDays {
    const from = historyStart(dataset, this.today)
    const marks = new Uint8Array(daysBetween(from, this.today))
    const present = this.present.get(dataset)!
    marks.forEach((_, day) => {
      if (present.has(addDays(from, day))) marks[day] = mark.present
    })
    return { dataset, from, since: this.since, floor: null, marks, empty: new Uint8Array(marks.length) }
  }

  run(calls: number): PlannedCall[] {
    const plan = planCalls(
      this.datasets.map((dataset) => this.state(dataset)),
      calls,
      this.last,
      this.today,
    )
    for (const call of plan) {
      if (call.lane === 'recent') (this.last.recent[call.dataset] ??= []).push(this.today)
      else this.last.history.push(this.today)
      for (let day = call.start; day < call.end; day = addDays(day, 1)) {
        this.present.get(call.dataset)!.add(day)
      }
      this.calls.push({ ...call, day: this.today })
    }
    this.today = addDays(this.today, 1)
    return plan
  }

  missing = (dataset: MeterDataset) =>
    this.state(dataset).marks.filter((state) => state !== mark.present).length
}

describe('planCalls', () => {
  it.each([1, 2, 3])('fills the whole history and stays up to date with %i call(s) a day', (budget) => {
    const simulation = new Simulation(meterDatasets)
    const lastAsked = new Map<MeterDataset, string>()
    let longest = 0
    let done = 0
    for (let day = 0; day < 700 && !done; day++) {
      const { today } = simulation
      const plan = simulation.run(budget)
      expect(plan.length).toBeLessThanOrEqual(budget)
      for (const call of plan) {
        const length = daysBetween(call.start, call.end)
        expect(length).toBeGreaterThan(0)
        expect(length).toBeLessThanOrEqual(CONSO_SPAN_DAYS[call.dataset])
        expect(call.end <= today).toBe(true)
        expect(call.start >= historyStart(call.dataset, today)).toBe(true)
        if (call.lane === 'recent') {
          const before = lastAsked.get(call.dataset)
          if (before) longest = Math.max(longest, daysBetween(before, today))
          lastAsked.set(call.dataset, today)
        }
      }
      if (meterDatasets.every((dataset) => simulation.missing(dataset) <= 4)) done = day
    }
    expect(done).toBeGreaterThan(0)
    // Four turns: three datasets and the history.
    expect(longest).toBeLessThanOrEqual(Math.ceil(4 / budget))
    // The load curve needs one call a week of history, at least (~127 days at 3/4 history turns).
    if (budget === 3) expect(done).toBeLessThan(140)
  })

  it.each([
    [meterDatasets, 3, 36],
    [['daily', 'load_curve'] as const, 2, 32],
  ])(
    'shares turns fairly across %s with %i calls/day while running recent first',
    (datasets, budget, expectedDays) => {
      const simulation = new Simulation(datasets)
      for (let day = 0; day < 48; day++) {
        const plan = simulation.run(budget)
        const firstHistory = plan.findIndex((call) => call.lane !== 'recent')
        const lastRecent = plan.findLastIndex((call) => call.lane === 'recent')
        if (firstHistory >= 0 && lastRecent >= 0) expect(lastRecent).toBeLessThan(firstHistory)
      }
      for (const dataset of datasets) {
        const recentDays = new Set(
          simulation.calls
            .filter((call) => call.dataset === dataset && call.lane === 'recent')
            .map((call) => call.day),
        )
        expect(recentDays.size).toBe(expectedDays)
      }
      const historyDays = new Set(
        simulation.calls.filter((call) => call.lane !== 'recent').map((call) => call.day),
      )
      expect(historyDays.size).toBe(expectedDays)
    },
  )

  it('fills the history of a dataset from the newest day to the oldest, without asking twice', () => {
    const simulation = new Simulation(meterDatasets)
    for (let day = 0; day < 150; day++) simulation.run(3)
    for (const dataset of meterDatasets) {
      const ends = simulation.calls
        .filter((call) => call.dataset === dataset && call.lane === 'backfill')
        .map((call) => call.end)
      expect(ends.length).toBeGreaterThan(3)
      expect(ends).toEqual([...ends].sort().reverse())
      expect(new Set(ends).size).toBe(ends.length)
    }
  })

  it('never lets a dataset that always fails take the turn of the others', () => {
    // `load_curve` never gets any data here: only its last call is remembered.
    const states = () =>
      meterDatasets.map((dataset): DatasetDays => ({
        dataset,
        from: addDays(START, -3),
        since: addDays(START, -3),
        floor: null,
        marks: new Uint8Array(3),
        empty: new Uint8Array(3),
      }))
    const recent: Partial<Record<MeterDataset, string[]>> = {}
    const first: string[] = []
    for (let day = 0; day < 6; day++) {
      const [call] = planCalls(states(), 1, { recent, history: ['9'], retry: null }, START)
      ;(recent[call.dataset] ??= []).push(`2026-05-1${day}`)
      first.push(call.dataset)
    }
    expect(first).toEqual([...meterDatasets, ...meterDatasets])
  })

  it('fills daily totals first, then max power, then load curve', () => {
    const simulation = new Simulation(meterDatasets)
    for (let day = 0; day < 40; day++) simulation.run(3)
    const order = simulation.calls.filter((call) => call.lane === 'backfill').map((call) => call.dataset)
    const rank = { daily: 0, max_power: 1, load_curve: 2 }
    expect(order).toEqual(order.toSorted((a, b) => rank[a] - rank[b]))
    expect(new Set(order).size).toBe(3)
    // At most the skipped day and the day that just started: no missing history remains.
    expect(simulation.missing('daily')).toBeLessThanOrEqual(2)
  })

  /** A load curve alone, where the days of `empty` had no data and the others were never asked for. */
  function silent(days: number, empty: [number, number][], present: [number, number][] = []) {
    const state: DatasetDays = {
      dataset: 'load_curve',
      from: addDays(START, -days),
      since: START,
      floor: null,
      marks: new Uint8Array(days),
      empty: new Uint8Array(days),
    }
    for (const [first, last] of empty) {
      state.empty.fill(1, first, last)
      state.marks.fill(mark.unavailable, first, last)
    }
    for (const [first, last] of present) state.marks.fill(mark.present, first, last)
    return state
  }
  const asked = (state: DatasetDays, calls: number) =>
    planCalls([state], calls, { recent: {}, history: [], retry: null }, START)
      .filter((call) => call.lane === 'backfill')
      .map(({ start, end }) => [daysBetween(state.from, start), daysBetween(state.from, end)])
  /** The newest days are stored, so no call is spent on them. */
  const stored: [number, number] = [370, 400]

  it('goes week by week after 2 weeks without data', () => {
    expect(asked(silent(400, [[356, 370]], [stored]), 1)).toEqual([[349, 356]])
  })

  it('tries one week every 3 months after 3 weeks without data', () => {
    expect(asked(silent(400, [[349, 370]], [stored]), 3)).toEqual([
      [258, 265],
      [167, 174],
      [76, 83],
    ])
  })

  it('asks for the weeks above the data that a probe found, then below it', () => {
    const found = silent(
      400,
      [[349, 370]],
      [
        [258, 265],
        [370, 400],
      ],
    )
    expect(asked(found, 2)).toEqual([
      [265, 272],
      [251, 258],
    ])
  })

  it('climbs above a probe that brought partial data, but not one that failed without data', () => {
    const failedProbe = silent(400, [[349, 370]], [stored])
    failedProbe.marks.fill(mark.waiting, 258, 265)
    expect(asked(failedProbe, 1)).toEqual([[167, 174]])

    const partialProbe = silent(400, [[349, 370]], [stored])
    partialProbe.marks.fill(mark.waiting, 258, 265)
    partialProbe.partial = new Uint8Array(400)
    partialProbe.partial[264] = 1
    expect(asked(partialProbe, 2)).toEqual([
      [265, 272],
      [251, 258],
    ])
  })

  it('keeps a wanted partial day eligible for backfill', () => {
    const state = silent(
      400,
      [],
      [
        [0, 200],
        [201, 400],
      ],
    )
    state.partial = new Uint8Array(400)
    state.partial[200] = 1
    expect(asked(state, 1)).toEqual([[200, 201]])
  })

  it('climbs above a probe whose trailing day(s) are empty, but stops at a full empty or failed week', () => {
    // Probe [258, 265) returned days 258-263 with 264 waiting.
    const trailingWaiting = silent(
      400,
      [[349, 370]],
      [
        [258, 264],
        [370, 400],
      ],
    )
    trailingWaiting.marks[264] = mark.waiting
    expect(asked(trailingWaiting, 2)).toEqual([
      [265, 272],
      [251, 258],
    ])

    // Probe [258, 265) returned only day 258 (partial) with 259-264 waiting.
    const firstDayOnly = silent(400, [[349, 370]], [stored])
    firstDayOnly.marks.fill(mark.waiting, 258, 265)
    firstDayOnly.partial = new Uint8Array(400)
    firstDayOnly.partial[258] = 1
    expect(asked(firstDayOnly, 2)).toEqual([
      [265, 272],
      [251, 258],
    ])

    // Probe [258, 265) returned days 258-263 with 264 marked empty (no_data).
    const trailingEmpty = silent(
      400,
      [
        [349, 370],
        [264, 265],
      ],
      [
        [258, 264],
        [370, 400],
      ],
    )
    expect(asked(trailingEmpty, 2)).toEqual([
      [265, 272],
      [251, 258],
    ])

    // Once [265, 272) comes back empty, climbing stops even with 264 waiting.
    const emptyClimb = silent(
      400,
      [
        [349, 370],
        [265, 272],
      ],
      [
        [258, 264],
        [370, 400],
      ],
    )
    emptyClimb.marks[264] = mark.waiting
    expect(asked(emptyClimb, 1)).toEqual([[251, 258]])

    // A failed full climb week [265, 272) (all 7 days waiting) is not skipped over to [272, 279).
    const failedClimb = silent(
      400,
      [[349, 370]],
      [
        [258, 265],
        [370, 400],
      ],
    )
    failedClimb.marks.fill(mark.waiting, 265, 272)
    expect(asked(failedClimb, 1)).toEqual([[251, 258]])
  })

  it('stops above the data once a week is empty', () => {
    const found = silent(
      400,
      [
        [349, 370],
        [265, 272],
      ],
      [
        [258, 265],
        [370, 400],
      ],
    )
    expect(asked(found, 1)).toEqual([[251, 258]])
  })

  it('keeps fetching the recent days of a load curve without any history', () => {
    const state = silent(400, [[0, 393]])
    const plan = planCalls([state], 3, { recent: {}, history: [], retry: null }, START)
    expect(plan).toEqual([
      { dataset: 'load_curve', lane: 'recent', start: addDays(START, -7), end: START },
    ])
  })
})
