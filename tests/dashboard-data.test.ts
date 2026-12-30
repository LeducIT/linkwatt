import { expect, it } from 'vitest'
import { dayBounds } from '../src/domain/dates'
import { csv, hourly, windows } from '../src/ui/dashboard/data'
import { format } from '../src/ui/dashboard/format'

it('chunks inclusive date ranges without gaps, overlap or an extra request', () => {
  expect(windows('2024-02-25', '2024-03-09', 7)).toEqual([
    { from: '2024-02-25', to: '2024-03-02' },
    { from: '2024-03-03', to: '2024-03-09' },
  ])
  expect(windows('2024-01-01', '2025-01-01', 366).at(-1)).toEqual({
    from: '2025-01-01',
    to: '2025-01-01',
  })
})
it('sums the repeated Paris hour but exports the two distinct UTC instants', () => {
  const date = '2024-10-27'
  const { start } = dayBounds(date)
  const intervals = [2, 3].map((h) => ({ startUtc: start + h * 3600, minutes: 60, wh: 200 }))
  expect(hourly(intervals, date, date)[0].hours[2]).toBe(0.4)
  expect(csv(intervals, 'intervals')).toBe(
    'start_utc,minutes,wh\r\n2024-10-27T00:00:00.000Z,60,200\r\n2024-10-27T01:00:00.000Z,60,200\r\n',
  )
})
it('keeps absent values distinct from measured zero in the heatmap and CSV', () => {
  const date = '2024-03-31'
  const { start } = dayBounds(date)
  const hours = hourly([{ startUtc: start + 7200, minutes: 60, wh: 0 }], date, date)[0].hours
  expect(hours[2]).toBeNull()
  expect(hours[3]).toBe(0)
  expect(csv([{ date, wh: 0, tmean: null, whole: 1 }], 'days')).toContain('2024-03-31,0,1,\r\n')
  expect(format(false).eur(null)).toBe('n.\u00a0d.')
  expect(format(true).kwh(null)).toBe('n/a')
  expect(format(true).eur(0)).toBe('0.00 €')
})
