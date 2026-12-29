import type { Bucket, Tariff, TariffKind } from './tariff'

export const priceBands = {
  base: ['base'],
  hphc: ['hp', 'hc'],
  tempo: ['blue_hp', 'blue_hc', 'white_hp', 'white_hc', 'red_hp', 'red_hc'],
} as const satisfies Record<TariffKind, readonly Bucket[]>

export type DailyReading = { date: string; wh: number | null; tmean: number | null; whole: 0 | 1 }

export type Coordinates = { latitude: number | null; longitude: number | null }
export type DashboardSettings = {
  weather: Coordinates
  tariffs: Tariff[]
  jobs: {
    dataset: 'daily' | 'load_curve' | 'max_power' | 'weather' | 'tempo'
    status: 'idle' | 'ok' | 'error'
    lastSuccess: string | null
  }[]
}
