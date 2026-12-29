import { describe, expect, it } from 'vitest'
import { parisClock } from '../src/domain/dates'
import { rollupDay } from '../src/domain/rollup'
import { base, curve, hphc, tempo } from './fixtures'

const steady = () => 1000

describe('day rollup', () => {
  it.each([
    // A steady 1 kW makes each figure equal to a number of hours.
    ['2026-05-01', 24, 8, 6],
    ['2026-03-29', 23, 7, 5],
    ['2026-10-25', 25, 9, 7],
  ])('%s has %i hours, %i of them off-peak', (date, hours, hc, early) => {
    for (const minutes of [30, 60]) {
      expect(rollupDay(curve(date, steady, minutes), hphc)).toEqual({
        curveWh: hours * 1000,
        coveredMinutes: hours * 60,
        hpWh: (hours - hc) * 1000,
        hcWh: hc * 1000,
        earlyHcWh: early * 1000,
        baseloadW: 1000,
        offPeakKey: '0-360,1320-1440',
      })
    }
  })

  it('shares an hourly interval that straddles 22:30', () => {
    const tariff = { ...hphc, offPeak: [{ start: 1350, end: 390 }] }
    const day = rollupDay(
      curve('2026-05-01', (hour) => (hour === 22 ? 600 : 0), 60),
      tariff,
    )
    expect(day).toMatchObject({ curveWh: 600, hpWh: 300, hcWh: 300, earlyHcWh: 0 })
  })

  it('has no split without off-peak hours', () => {
    for (const tariff of [base, null]) {
      expect(rollupDay(curve('2026-05-01', steady), tariff)).toMatchObject({
        curveWh: 24_000,
        hpWh: null,
        hcWh: null,
        earlyHcWh: null,
        offPeakKey: null,
      })
    }
    expect(rollupDay(curve('2026-05-01', steady), tempo).hcWh).toBe(8000)
  })

  it('takes the median night power, from 01:00 to 05:00', () => {
    const night = (hour: number) => (hour === 0 || hour >= 5 ? 5000 : hour === 3 ? 2500 : 120)
    expect(rollupDay(curve('2026-05-01', night), base).baseloadW).toBe(120)
    expect(rollupDay(curve('2026-03-29', night), base).baseloadW).toBe(120)
  })

  it('has no base load without half of the night', () => {
    const at = (from: number) =>
      curve('2026-05-01', steady).filter(({ startUtc }) => parisClock(startUtc).minute >= from)
    expect(rollupDay(at(180), base).baseloadW).toBe(1000)
    expect(rollupDay(at(210), base).baseloadW).toBeNull()
    expect(rollupDay([], base)).toMatchObject({ curveWh: 0, coveredMinutes: 0, baseloadW: null })
  })
})
