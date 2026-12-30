import { describe, expect, it } from 'vitest'
import {
  CONSO_SPAN_DAYS,
  historyStart,
  mark,
  planCalls,
  type DatasetDays,
  type LastCalls,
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
  private readonly last: LastCalls = { recent: {}, history: null, retry: null }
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
    plan.forEach((call, index) => {
      const at = `${this.today}T09:0${index}:00.000Z`
      if (call.lane === 'recent') this.last.recent[call.dataset] = at
      else this.last.history = at
      for (let day = call.start; day < call.end; day = addDays(day, 1)) {
        this.present.get(call.dataset)!.add(day)
      }
      this.calls.push({ ...call, day: this.today })
    })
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
    // The load curve needs one call a week of history, at least.
    if (budget === 3) expect(done).toBeLessThan(200)
  })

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
    const recent: LastCalls['recent'] = {}
    const first: string[] = []
    for (let day = 0; day < 6; day++) {
      const [call] = planCalls(states(), 1, { recent, history: '9', retry: null }, START)
      recent[call.dataset] = `2026-05-1${day}`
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
    expect(simulation.missing('daily')).toBeLessThanOrEqual(1)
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
    planCalls([state], calls, { recent: {}, history: null, retry: null }, START)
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
    const plan = planCalls([state], 3, { recent: {}, history: null, retry: null }, START)
    expect(plan).toEqual([
      { dataset: 'load_curve', lane: 'recent', start: addDays(START, -7), end: START },
    ])
  })
})
