import { z } from 'zod'
import { isValidEnedisStamp } from './dates'
import { toIntervals, type Interval } from './intervals'
import {
  datasetGrandeurSpecs,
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

export type MeasureGrandeur = {
  grandeurMetier?: string
  grandeurPhysique?: string
  unite?: string
  points: { v?: string | number | null; d?: string; p?: string; n?: string }[]
}

export type MeasurePayload = {
  grandeur: MeasureGrandeur[]
}

/** Told apart from malformed data: the sender has to split its bundle. */
export class TooManyPointsError extends Error {}

function validatePoints(points: unknown, dataset?: MeterDataset): void {
  if (!Array.isArray(points)) {
    throw new Error('Liste de points invalide')
  }
  for (let i = 0; i < points.length; i++) {
    const point = points[i]
    if (!point || typeof point !== 'object') {
      throw new Error(`Point invalide à l'index ${i}`)
    }
    const { v, d } = point as { v?: unknown; d?: unknown }
    if (v !== undefined && v !== null && typeof v !== 'string' && typeof v !== 'number') {
      throw new Error(`Valeur invalide à l'index ${i}`)
    }
    if (d !== undefined) {
      if (typeof d !== 'string' || !isValidEnedisStamp(d)) {
        throw new Error(`Horodatage invalide à l'index ${i}`)
      }
      if (dataset === 'load_curve' && d.length < 16) {
        throw new Error(`Horodatage de courbe de charge sans heure à l'index ${i}`)
      }
      if (
        dataset === 'daily' &&
        d.length > 10 &&
        d.slice(11) !== '00:00' &&
        d.slice(11) !== '00:00:00'
      ) {
        throw new Error(`Horodatage quotidien invalide à l'index ${i}`)
      }
    }
  }
}

/**
 * Validates the "Mesure synchrone v2" envelope and points in a single fast pass,
 * without per-point Zod or Date allocations. When `dataset` is supplied, also verifies
 * that non-empty payloads match the expected physical quantity and unit.
 */
export function validateMeasurePayload(
  raw: unknown,
  dataset?: MeterDataset,
  maxPoints?: number,
): MeasurePayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Réponse Conso API illisible')
  }
  const { grandeur } = raw as { grandeur?: unknown }
  if (!Array.isArray(grandeur)) {
    throw new Error('Champ grandeur manquant')
  }

  let totalPoints = 0
  for (let i = 0; i < grandeur.length; i++) {
    const entry = grandeur[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Grandeur invalide à l'index ${i}`)
    }
    const { points } = entry as { points?: unknown }
    if (!Array.isArray(points)) {
      throw new Error(`Points manquants dans grandeur[${i}]`)
    }
    totalPoints += points.length
    if (maxPoints !== undefined && totalPoints > maxPoints) {
      throw new TooManyPointsError(`Trop de points dans un seul import (maximum ${maxPoints})`)
    }
  }

  let selected: MeasureGrandeur | undefined
  if (dataset && grandeur.length > 0) {
    const spec = datasetGrandeurSpecs[dataset]
    const consumption = (grandeur as MeasureGrandeur[]).filter((g) => g.grandeurMetier !== 'PROD')
    if (consumption.length === 0) {
      throw new Error(`Grandeur de production refusée pour ${dataset}`)
    }
    const found = spec.physical
      .map((code) => consumption.find((g) => g.grandeurPhysique === code))
      .find(Boolean)
    if (!found) {
      const seen = consumption.map((g) => g.grandeurPhysique ?? '(absente)').join(', ')
      throw new Error(
        `Jeu de données incompatible pour ${dataset} : grandeur physique attendue ${spec.physical.join('/')} (reçu : ${seen})`,
      )
    }
    if (
      found.unite !== undefined &&
      !(spec.units as readonly string[]).includes(found.unite.toLowerCase())
    ) {
      throw new Error(
        `Unité incompatible pour ${dataset} : attendu ${spec.units.join('/')} (reçu : ${found.unite})`,
      )
    }
    selected = found
  }

  for (let i = 0; i < grandeur.length; i++) {
    const entry = grandeur[i] as MeasureGrandeur
    validatePoints(entry.points, entry === selected ? dataset : undefined)
  }

  return raw as MeasurePayload
}

/** The "Mesure synchrone v2" body, as Enedis returns it and Conso API relays it. */
export const measurePayload = z.custom<MeasurePayload>((raw) => {
  try {
    validateMeasurePayload(raw)
    return true
  } catch {
    return false
  }
}, 'Mesure Conso API invalide')

/** The only place where a raw payload becomes readings. */
export function decode(dataset: MeterDataset, raw: unknown, validated = false): Readings {
  const payload = validated ? (raw as MeasurePayload) : validateMeasurePayload(raw, dataset)
  switch (dataset) {
    case 'daily':
      return { daily: parseDailyConsumption(payload) }
    case 'load_curve':
      return { load_curve: toIntervals(parseLoadCurve(payload)) }
    case 'max_power':
      return { max_power: parseMaxPower(payload) }
  }
}
