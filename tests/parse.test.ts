import { describe, expect, it } from 'vitest'
import {
  detectGranularity,
  parseDailyConsumption,
  parseLoadCurve,
  parseMaxPower,
} from '../src/domain/parse'

describe('parseDailyConsumption', () => {
  it('reads Wh points and skips missing values', () => {
    const rows = parseDailyConsumption({
      grandeur: [
        {
          grandeurPhysique: 'EA',
          unite: 'Wh',
          points: [
            { v: '6261', d: '2026-05-01' },
            { v: null, d: '2026-05-02' },
            { v: '4882', d: '2026-05-03' },
          ],
        },
      ],
    })
    expect(rows).toEqual([
      { date: '2026-05-01', wh: 6261 },
      { date: '2026-05-03', wh: 4882 },
    ])
  })

  it('converts kWh to Wh', () => {
    const rows = parseDailyConsumption({
      grandeur: [{ grandeurPhysique: 'EA', unite: 'kWh', points: [{ v: '6.5', d: '2026-05-01' }] }],
    })
    expect(rows[0].wh).toBe(6500)
  })
})

describe('parseLoadCurve', () => {
  it('keeps 30-minute steps from the payload', () => {
    const rows = parseLoadCurve({
      grandeur: [
        {
          grandeurPhysique: 'PA',
          unite: 'W',
          points: [
            { v: '108', d: '2026-05-01 00:30:00', p: 'PT30M', n: 'B' },
            { v: '156', d: '2026-05-01 01:00:00', p: 'PT30M', n: 'B' },
          ],
        },
      ],
    })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ watts: 108, step: 'PT30M', stepMinutes: 30 })
    expect(detectGranularity(rows)).toBe('half-hour')
  })

  it('infers hourly steps when the meter publishes PT60M or omits the step', () => {
    const rows = parseLoadCurve({
      grandeur: [
        {
          grandeurPhysique: 'PA',
          unite: 'W',
          points: [
            { v: '420', d: '2026-05-01 01:00:00' },
            { v: '390', d: '2026-05-01 02:00:00' },
            { v: '410', d: '2026-05-01 03:00:00', p: 'PT60M' },
          ],
        },
      ],
    })
    expect(rows.every((row) => row.stepMinutes === 60)).toBe(true)
    expect(detectGranularity(rows)).toBe('hourly')
  })
})

describe('parseMaxPower', () => {
  it('stores the measurement timestamp and VA value', () => {
    const rows = parseMaxPower({
      grandeur: [
        {
          grandeurPhysique: 'PMA',
          unite: 'VA',
          points: [{ v: '2475', d: '2026-05-01 04:40:46' }],
        },
      ],
    })
    expect(rows).toEqual([{ date: '2026-05-01', va: 2475, at: '2026-05-01 04:40:46' }])
  })
})

describe('dataset mismatch rejection', () => {
  const daily = {
    grandeur: [{ grandeurPhysique: 'EA', unite: 'Wh', points: [{ v: '6261', d: '2026-05-01' }] }],
  }
  const curve = {
    grandeur: [
      {
        grandeurPhysique: 'PA',
        unite: 'W',
        points: [{ v: '420', d: '2026-05-01 01:00:00', p: 'PT60M' }],
      },
    ],
  }
  const maxPower = {
    grandeur: [
      { grandeurPhysique: 'PMA', unite: 'VA', points: [{ v: '2475', d: '2026-05-01 04:40:46' }] },
    ],
  }
  const production = {
    grandeur: [
      {
        grandeurMetier: 'PROD',
        grandeurPhysique: 'EA',
        unite: 'Wh',
        points: [{ v: '1200', d: '2026-05-01' }],
      },
    ],
  }

  it('refuses mismatched physical quantities and units instead of falling back', () => {
    expect(() => parseDailyConsumption(curve)).toThrow(/incompatible/i)
    expect(() => parseDailyConsumption(maxPower)).toThrow(/incompatible/i)
    expect(() => parseDailyConsumption(production)).toThrow(/production/i)
    expect(() => parseLoadCurve(daily)).toThrow(/incompatible/i)
    expect(() => parseLoadCurve(maxPower)).toThrow(/incompatible/i)
    expect(() => parseMaxPower(daily)).toThrow(/incompatible/i)
    expect(() => parseMaxPower(curve)).toThrow(/incompatible/i)
  })
})
