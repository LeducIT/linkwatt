import { describe, expect, it } from 'vitest'
import {
  addDays,
  eachDate,
  isValidEnedisStamp,
  isValidIsoDate,
  startOfWeek,
  stepMinutes,
} from '../src/domain/dates'

describe('dates', () => {
  it('adds days across month boundaries', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDays('2026-05-09', 1)).toBe('2026-05-10')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-05-28', -28)).toBe('2026-04-30')
  })

  it('lists an exclusive end range', () => {
    expect(eachDate('2026-05-01', '2026-05-04')).toEqual(['2026-05-01', '2026-05-02', '2026-05-03'])
  })

  it('starts weeks on Monday', () => {
    expect(startOfWeek('2026-05-03')).toBe('2026-04-27')
  })

  it('parses Enedis step codes', () => {
    expect(stepMinutes('PT30M')).toBe(30)
    expect(stepMinutes('PT60M')).toBe(60)
    expect(stepMinutes('PT1H')).toBe(60)
    expect(stepMinutes('PT15M')).toBe(15)
    expect(stepMinutes('PT1H30M')).toBe(90)
  })

  it('validates ISO dates and Enedis timestamps including leap years', () => {
    expect(isValidIsoDate('2024-02-29')).toBe(true)
    expect(isValidIsoDate('2026-02-29')).toBe(false)
    expect(isValidIsoDate('2026-02-31')).toBe(false)
    expect(isValidIsoDate('2026-13-01')).toBe(false)
    expect(isValidEnedisStamp('2026-10-25')).toBe(true)
    expect(isValidEnedisStamp('2026-10-25 02:30')).toBe(true)
    expect(isValidEnedisStamp('2026-10-25T02:30:00')).toBe(true)
    expect(isValidEnedisStamp('2026-10-25 24:00:00')).toBe(false)
    expect(isValidEnedisStamp('2026-02-29 12:00:00')).toBe(false)
  })
})
