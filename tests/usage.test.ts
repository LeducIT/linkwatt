import { describe, expect, it } from 'vitest'
import { addDays, daysBetween } from '../src/domain/dates'
import { detectChange } from '../src/domain/usage'
import { history } from './fixtures'

const TODAY = '2026-03-01'
const detect = (wh: (date: string, age: number) => number | null, start = addDays(TODAY, -430)) =>
  detectChange(history(start, TODAY, (date) => wh(date, daysBetween(date, TODAY))).days, {
    start,
    endExclusive: TODAY,
  })
/** A repeatable wobble of plus or minus 20 %. */
const noisy = (wh: number, date: string) => wh * (0.8 + ((Number(date.slice(8)) * 7) % 9) / 20)

describe('sustained change of usage', () => {
  it('finds the first day of a new level, up or down, in noisy readings', () => {
    expect(detect((d, age) => noisy(age > 40 ? 500 : 9000, d))?.date).toBe(addDays(TODAY, -40))
    expect(detect((d, age) => noisy(age > 100 ? 4000 : 11_000, d))?.date).toBe(addDays(TODAY, -100))
    expect(detect((d, age) => noisy(age > 60 ? 9000 : 2000, d))?.date).toBe(addDays(TODAY, -60))
  })

  it('starts from days without any usage', () => {
    expect(detect((_, age) => (age > 40 ? 0 : 9000))).toEqual({
      date: addDays(TODAY, -40),
      beforeWh: 0,
      afterWh: 9000,
    })
  })

  it('keeps the new level through a milder season and a week away', () => {
    const change = detect((_, age) => {
      if (age > 200) return 300
      if (age > 120 && age <= 127) return 300
      return age > 100 ? 15_000 : 6000
    })
    expect(change?.date).toBe(addDays(TODAY, -200))
  })

  it('takes the last of two changes', () => {
    const change = detect((_, age) => (age > 200 ? 300 : age > 60 ? 5000 : 14_000))
    expect(change).toMatchObject({ date: addDays(TODAY, -60), beforeWh: 5000 })
  })

  it.each<[string, (date: string, age: number) => number | null]>([
    ['steady usage', (d) => noisy(8000, d)],
    ['isolated spikes', (_, age) => (age % 9 === 0 ? 60_000 : 8000)],
    ['a week of high usage', (_, age) => (age > 20 && age < 28 ? 40_000 : 8000)],
    ['a gap', (_, age) => (age > 40 && age < 90 ? null : 8000)],
    ['the return from three weeks away', (_, age) => (age > 30 && age <= 51 ? 500 : 9000)],
    ['three weeks away, still going on', (_, age) => (age <= 21 ? 500 : 9000)],
    ['a change that is too recent', (_, age) => (age <= 15 ? 9000 : 500)],
    ['a small appliance', (_, age) => (age <= 60 ? 900 : 200)],
    ['a gradual season', (_, age) => 12_000 + 8000 * Math.cos((2 * Math.PI * (age - 30)) / 365)],
    ['heating that comes back every winter', (d) => (/-(11|12|01|02|03)-/.test(d) ? 22_000 : 8000)],
    ['two seasons on each side of a gap', (_, age) => (age > 150 ? 4000 : age > 60 ? null : 12_000)],
  ])('ignores %s', (_, wh) => {
    expect(detect(wh)).toBeNull()
  })

  it('finds new occupants after a long vacancy, although the level was seen before', () => {
    const change = detect((_, age) => (age > 200 ? 10_000 : age > 60 ? 400 : 10_000))
    expect(change?.date).toBe(addDays(TODAY, -60))
  })
})
