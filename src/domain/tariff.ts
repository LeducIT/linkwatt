export const tariffKinds = ['base', 'hphc', 'tempo'] as const
export type TariffKind = (typeof tariffKinds)[number]
export type TempoColor = 'blue' | 'white' | 'red'
export type Bucket = 'base' | 'hp' | 'hc' | `${TempoColor}_hp` | `${TempoColor}_hc`

export const tempoBuckets = {
  blue: { hp: 'blue_hp', hc: 'blue_hc' },
  white: { hp: 'white_hp', hc: 'white_hc' },
  red: { hp: 'red_hp', hc: 'red_hc' },
} as const satisfies Record<TempoColor, { hp: Bucket; hc: Bucket }>

/** Minutes since midnight, Paris time, end excluded. An end before its start wraps past midnight. */
export type MinuteRange = { start: number; end: number }

/**
 * One version of the contract, from `validFrom` until the next version starts. The
 * subscription price is the one for `subscribedKva`: another power is another version.
 */
export type Tariff = {
  validFrom: string
  kind: TariffKind
  subscribedKva: number
  subscriptionEurMonth: number
  prices: Partial<Record<Bucket, number>>
  offPeak: MinuteRange[]
}

const DAY_MINUTES = 1440

/** Tempo colours change at 06:00, not at midnight. */
export const TEMPO_DAY_START = 360
/** Tempo off-peak hours are the same for every contract, whatever `offPeak` says. */
const TEMPO_OFF_PEAK: MinuteRange[] = [{ start: 1320, end: TEMPO_DAY_START }]
/** Off-peak minutes from 22:00 to midnight, at the colour of the current day. */
export const TEMPO_EVENING_MINUTES = 120

/** Ranges cut at midnight, sorted, without overlap. */
function segments(ranges: MinuteRange[]): MinuteRange[] {
  const cut = ranges
    .flatMap(({ start, end }) =>
      start === end
        ? []
        : start < end
          ? [{ start, end }]
          : [
              { start, end: DAY_MINUTES },
              { start: 0, end },
            ],
    )
    .filter(({ start, end }) => start < end)
    .sort((a, b) => a.start - b.start)
  const merged: MinuteRange[] = []
  for (const range of cut) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

export type OffPeak = {
  /** Identifies the ranges in `day.off_peak`. */
  key: string
  /** Off-peak minutes among the `minutes` that follow local minute `from`, within one day. */
  within(from: number, minutes: number): number
  /** Off-peak minutes of a usual day, and in the hour that the clocks repeat or skip. */
  usualMinutes: number
  clockChangeMinutes: number
}

const compiled = new WeakMap<Tariff, OffPeak>()

/** The off-peak ranges a tariff applies, or null when it does not tell peak from off-peak. */
export function offPeakOf(tariff: Tariff | null): OffPeak | null {
  if (!tariff || tariff.kind === 'base') return null
  let offPeak = compiled.get(tariff)
  if (!offPeak) {
    const parts = segments(tariff.kind === 'tempo' ? TEMPO_OFF_PEAK : tariff.offPeak)
    const within = (from: number, minutes: number) => {
      let total = 0
      for (const { start, end } of parts) {
        total += Math.max(0, Math.min(end, from + minutes) - Math.max(start, from))
      }
      return total
    }
    offPeak = {
      key: parts.map(({ start, end }) => `${start}-${end}`).join(','),
      within,
      usualMinutes: within(0, DAY_MINUTES),
      clockChangeMinutes: within(120, 60),
    }
    compiled.set(tariff, offPeak)
  }
  return offPeak
}

/** Off-peak minutes of a Paris day. The clocks repeat or skip 02:00 to 03:00. */
export function offPeakMinutesInDay(offPeak: OffPeak, expectedMinutes: number): number {
  if (expectedMinutes === DAY_MINUTES) return offPeak.usualMinutes
  const sign = expectedMinutes > DAY_MINUTES ? 1 : -1
  return offPeak.usualMinutes + sign * offPeak.clockChangeMinutes
}

/** The version that applies on a Paris date. `tariffs` is sorted by `validFrom`. */
export function tariffAt(tariffs: Tariff[], date: string): Tariff | null {
  for (let i = tariffs.length - 1; i >= 0; i--) {
    if (tariffs[i].validFrom <= date) return tariffs[i]
  }
  return null
}
