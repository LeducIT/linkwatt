import { describe, expect, it } from 'vitest'
import { offPeakMinutesInDay, offPeakOf, tariffAt } from '../src/domain/tariff'
import { base, hphc, tempo } from './fixtures'

const ranges = (...offPeak: { start: number; end: number }[]) => offPeakOf({ ...hphc, offPeak })!

describe('off-peak ranges', () => {
  it('excludes the end and wraps past midnight', () => {
    const night = ranges({ start: 1350, end: 390 })
    expect([1349, 1350, 1439, 0, 389, 390].map((minute) => night.within(minute, 1))).toEqual([
      0, 1, 1, 1, 1, 0,
    ])
    expect(offPeakMinutesInDay(night, 1440)).toBe(480)
  })

  it('adds up several ranges and counts an overlap once', () => {
    const split = ranges({ start: 750, end: 870 }, { start: 1380, end: 300 })
    expect(split.key).toBe('0-300,750-870,1380-1440')
    expect(offPeakMinutesInDay(split, 1440)).toBe(480)
    expect(split.within(0, 1440)).toBe(480)
    expect(ranges({ start: 0, end: 120 }, { start: 60, end: 180 }).key).toBe('0-180')
  })

  it('gives the same key to the same hours written differently', () => {
    expect(ranges({ start: 1380, end: 420 }).key).toBe(
      ranges({ start: 0, end: 420 }, { start: 1380, end: 0 }).key,
    )
  })

  it('splits an interval that straddles an edge', () => {
    expect(ranges({ start: 1350, end: 390 }).within(1320, 60)).toBe(30)
    expect(ranges({ start: 1346, end: 386 }).within(360, 30)).toBe(26)
  })

  it('follows the clock changes only when 02:00 to 03:00 is off-peak', () => {
    const night = ranges({ start: 1320, end: 360 })
    expect(offPeakMinutesInDay(night, 1380)).toBe(420)
    expect(offPeakMinutesInDay(night, 1500)).toBe(540)
    const noon = ranges({ start: 720, end: 840 })
    expect(offPeakMinutesInDay(noon, 1380)).toBe(120)
    expect(offPeakMinutesInDay(noon, 1500)).toBe(120)
  })

  it('is absent from Base and fixed for Tempo', () => {
    expect(offPeakOf(null)).toBeNull()
    expect(offPeakOf(base)).toBeNull()
    expect(offPeakOf({ ...tempo, offPeak: [{ start: 720, end: 840 }] })!.key).toBe('0-360,1320-1440')
  })
})

describe('tariff versions', () => {
  it('applies each version from its own date', () => {
    const next = { ...base, validFrom: '2026-05-15' }
    const versions = [base, next]
    expect(tariffAt(versions, '2019-12-31')).toBeNull()
    expect(tariffAt(versions, '2020-01-01')).toBe(base)
    expect(tariffAt(versions, '2026-05-14')).toBe(base)
    expect(tariffAt(versions, '2026-05-15')).toBe(next)
  })
})
