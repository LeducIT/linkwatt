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
  private readonly last: LastCalls = { recent: {}, history: {}, retry: null }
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
    return { dataset, from, since: this.since, floor: null, marks }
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
      const list = call.lane === 'recent' ? this.last.recent : this.last.history
      list[call.dataset] = at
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
      }))
    const recent: LastCalls['recent'] = {}
    const first: string[] = []
    for (let day = 0; day < 6; day++) {
      const [call] = planCalls(states(), 1, { recent, history: { daily: '9' }, retry: null }, START)
      recent[call.dataset] = `2026-05-1${day}`
      first.push(call.dataset)
    }
    expect(first).toEqual([...meterDatasets, ...meterDatasets])
  })
})
