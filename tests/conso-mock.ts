import { addDays, dayBounds, parisClock } from '../src/domain/dates'
import type { MeterDataset } from '../src/domain/readings'

/** Invented, like every value here. */
export const PRM = '00000000000000'

export const consoDatasets: Record<string, MeterDataset> = {
  consommation_quotidienne: 'daily',
  courbe_de_charge_consommation: 'load_curve',
  puissance_conso_max_quotidienne: 'max_power',
}

/** What Conso API answers for a range, half-hourly for the load curve. */
export function measure(dataset: MeterDataset, start: string, end: string): object {
  const points: object[] = []
  for (let date = start; date < end; date = addDays(date, 1)) {
    if (dataset === 'daily') points.push({ v: '6100', d: date })
    if (dataset === 'max_power') points.push({ v: '2475', d: `${date} 04:40:46` })
    if (dataset === 'load_curve') {
      const bounds = dayBounds(date)
      for (let at = bounds.start + 1800; at <= bounds.end; at += 1800) {
        const clock = parisClock(at)
        const time = [Math.floor(clock.minute / 60), clock.minute % 60, 0]
        const stamp = `${clock.date} ${time.map((part) => String(part).padStart(2, '0')).join(':')}`
        points.push({ v: '500', d: stamp, p: 'PT30M' })
      }
    }
  }
  const [grandeurPhysique, unite] = {
    daily: ['EA', 'Wh'],
    load_curve: ['PA', 'W'],
    max_power: ['PMA', 'VA'],
  }[dataset]
  return { idPrm: PRM, grandeur: [{ grandeurMetier: 'CONS', grandeurPhysique, unite, points }] }
}
