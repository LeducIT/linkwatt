import { describe, expect, it } from 'vitest'
import {
  clock,
  format,
  hourTick,
  numericDate,
  parseClock,
  parseDate,
  roundEur,
} from '../src/ui/dashboard/format'

const fr = format(false)

describe('instants', () => {
  it.each([
    ['the minute before the spring change', '2026-03-29T00:59:00Z', '29 mars 2026, 01:59'],
    ['the spring change, which skips 02:00', '2026-03-29T01:00:00Z', '29 mars 2026, 03:00'],
    ['the first 02:30 of autumn', '2026-10-25T00:30:00Z', '25 oct. 2026, 02:30'],
    ['the second 02:30 of autumn', '2026-10-25T01:30:00Z', '25 oct. 2026, 02:30'],
    ['after the autumn change', '2026-10-25T02:00:00Z', '25 oct. 2026, 03:00'],
    ['midnight in Paris, never 24:00', '2026-12-28T23:00:00Z', '29 déc. 2026, 00:00'],
    ['an evening', '2026-12-29T21:00:00Z', '29 déc. 2026, 22:00'],
    ['a new year that starts before UTC does', '2026-12-31T23:30:00Z', '1 janv. 2027, 00:30'],
  ])('shows %s in Paris on a 24-hour clock', (_, at, label) => {
    expect(fr.dateTime(at)).toBe(label)
  })

  it('keeps the 24-hour clock and the day first in English', () => {
    expect(format(true).dateTime('2026-12-29T21:00:00Z')).toBe('29 Dec 2026, 22:00')
  })
})

describe('days', () => {
  it('writes French dates, with the weekday and month names', () => {
    expect(numericDate('2026-12-29')).toBe('29/12/2026')
    expect(fr.date('2026-12-29')).toBe('29 déc.')
    expect(fr.date('2026-12-29', { weekday: 'long' })).toBe('Mardi')
    expect(fr.period('day', '2026-12-29')).toBe('29 décembre 2026')
    expect(fr.period('week', '2026-12-28')).toBe('28 déc. – 3 janv. 2027')
    expect(fr.period('month', '2026-12-01')).toBe('Décembre 2026')
    expect(fr.period('year', '2026-01-01')).toBe('2026')
    expect(numericDate('')).toBe('')
  })

  it.each(['2026-03-29', '2026-10-25'])('does not drift on %s, when the clocks change', (day) => {
    expect(numericDate(day)).toBe(day.split('-').reverse().join('/'))
    expect(fr.date(day, { weekday: 'long' })).toBe('Dimanche')
  })

  it.each([
    ['29/12/2026', '2026-12-29'],
    [' 1/2/2026 ', '2026-02-01'],
    ['29.12.2026', '2026-12-29'],
    ['29122026', '2026-12-29'],
    ['29/02/2028', '2028-02-29'],
  ])('reads %j day first', (text, day) => {
    expect(parseDate(text)).toBe(day)
  })

  it.each(['', '29/02/2026', '12/29/2026', '2026-12-29', '29/12/26', '1/22026'])(
    'refuses the date %j',
    (text) => {
      expect(parseDate(text)).toBeNull()
    },
  )
})

describe('times of day', () => {
  it('writes and reads 24-hour times', () => {
    expect([clock(0), clock(480), clock(1320), clock(1439)]).toEqual([
      '00:00',
      '08:00',
      '22:00',
      '23:59',
    ])
    expect([hourTick(0), hourTick(8), hourTick(24)]).toEqual(['00h', '08h', '24h'])
    for (let minute = 0; minute < 1440; minute++) expect(parseClock(clock(minute))).toBe(minute)
  })

  it.each([
    ['8:00', 480],
    ['800', 480],
    ['0800', 480],
    ['22h00', 1320],
    ['2200', 1320],
  ])('reads %j', (text, minute) => {
    expect(parseClock(text)).toBe(minute)
  })

  it.each(['', '24:00', '22:60', '10:00 PM', '22', '7'])('refuses the time %j', (text) => {
    expect(parseClock(text)).toBeNull()
  })
})

describe('amounts', () => {
  it('rounds euro amounts to cents the same way eur displays them', () => {
    expect(roundEur(34.995)).toBe(35)
    expect(roundEur(69.99 * 0.5)).toBe(35)
    expect(roundEur(34.994)).toBe(34.99)
    expect(roundEur(60.24)).toBe(60.24)
    expect(format(false).eur(34.995)).toBe('35,00 €')
    expect(format(true).eur(34.995)).toBe('35.00 €')
  })
})
