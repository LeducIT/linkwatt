import { z } from 'zod'
import { addDays } from './dates'
import { toIntervals, type Interval } from './intervals'
import {
  parseDailyConsumption,
  parseLoadCurve,
  parseMaxPower,
  type DailyPoint,
  type MaxPowerPoint,
} from './parse'

export const meterDatasets = ['daily', 'load_curve', 'max_power'] as const
export type MeterDataset = (typeof meterDatasets)[number]

/** Normalised meter data. Every ingest source produces this and nothing else. */
export type Readings = {
  daily?: DailyPoint[]
  load_curve?: Interval[]
  max_power?: MaxPowerPoint[]
}

const stamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([ T]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?)?$/, 'Horodatage invalide')
  .refine((value) => addDays(value.slice(0, 10), 0) === value.slice(0, 10), 'Date invalide')

/** The "Mesure synchrone v2" body, as Enedis returns it and Conso API relays it. */
export const measurePayload = z.looseObject({
  grandeur: z.array(
    z.looseObject({
      points: z.array(
        z.looseObject({
          v: z.union([z.string(), z.number()]).nullish(),
          d: stamp.optional(),
        }),
      ),
    }),
  ),
})

/** The only place where a raw payload becomes readings. */
export function decode(dataset: MeterDataset, raw: unknown): Readings {
  const payload = measurePayload.parse(raw)
  switch (dataset) {
    case 'daily':
      return { daily: parseDailyConsumption(payload) }
    case 'load_curve':
      return { load_curve: toIntervals(parseLoadCurve(payload)) }
    case 'max_power':
      return { max_power: parseMaxPower(payload) }
  }
}
