export type DayWeather = {
  date: string
  tmean: number | null
  tmin: number | null
  tmax: number | null
}

/** Outside temperature under which a home is usually heated, in France. */
export const HEATING_BASE_C = 18

/** Heating degree days of one day: 18 °C minus the average of its extremes, never negative. */
export function heatingDegreeDays({ tmin, tmax }: Pick<DayWeather, 'tmin' | 'tmax'>): number | null {
  if (tmin === null || tmax === null) return null
  return Math.max(0, HEATING_BASE_C - (tmin + tmax) / 2)
}
