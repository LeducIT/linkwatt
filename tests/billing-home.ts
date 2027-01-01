import { generateInstalments, type BillingPlan } from '../src/domain/billing'
import { addDays, eachDate, minutesInDay } from '../src/domain/dates'

/**
 * Two invented homes with an invented supplier, for the browser tests and the captures of the
 * documentation. `NOW` is the clock that goes with them.
 */
export const TODAY = '2026-05-10'
export const NOW = TODAY + 'T10:00:00Z'

export const plan: BillingPlan = {
  supplier: 'Énergie Fictive',
  periodStart: '2025-10-01',
  trueUpDate: '2026-10-01',
  estimatedKwh: 5200,
  warningMultiple: 2,
  usageSince: null,
  instalments: generateInstalments('2025-10-05', 11, 92).map((row, i) => ({
    ...row,
    paid: i < 5 ? true : null,
  })),
}

/** Heating in winter, and a repeatable wobble. */
function usual(date: string) {
  const month = Number(date.slice(5, 7))
  const winter = [14_500, 13_800, 10_500, 6500, 4200, 3900, 3800, 3700, 4300, 6800, 11_000, 14_200]
  return winter[month - 1] * (1.18 + ((Number(date.slice(8)) * 7) % 11) / 40)
}

type Home = { from: string; wh: (date: string) => number; gaps?: [string, string] }

/** A year of seasons, with four days missing. */
export const seasonalHome: Home = {
  from: '2025-02-20',
  wh: usual,
  gaps: ['2026-02-10', '2026-02-14'],
}
/** Someone moved in on 14 February 2026, after months of an almost empty home. */
export const recentHome: Home = {
  from: '2025-10-01',
  wh: (date) => (date < '2026-02-14' ? 350 : 1.1 * usual(date.replace(/-0[23]-/, '-04-'))),
}

/** Writes the daily rows as the rollup would leave them. */
export async function storeHome(db: D1Database, { from, wh, gaps }: Home): Promise<void> {
  const rows = eachDate(from, addDays(TODAY, -1))
    .filter((date) => !gaps || date < gaps[0] || date >= gaps[1])
    .map((date) => {
      const total = Math.round(wh(date))
      const early = Math.round(total * 0.24)
      const late = Math.round(total * 0.11)
      return [date, total, total - early - late, early + late, early, minutesInDay(date)]
    })
  await db.batch([
    db
      .prepare(
        `INSERT INTO day (date, official_wh, curve_wh, hp_wh, hc_wh, early_hc_wh, covered_minutes,
           expected_minutes, off_peak, curve_rev, rollup_rev)
         SELECT value ->> 0, value ->> 1, value ->> 1, value ->> 2, value ->> 3, value ->> 4,
           value ->> 5, value ->> 5, '0-360,1320-1440', 1, 1 FROM json_each(?1)`,
      )
      .bind(JSON.stringify(rows)),
    db.prepare(
      "INSERT INTO tariff VALUES (1, '2025-01-01', 'hphc', 6, 14), (2, '2026-02-01', 'hphc', 6, 15)",
    ),
    db.prepare(
      `INSERT INTO tariff_price VALUES (1, 'hp', 0.26), (1, 'hc', 0.2), (2, 'hp', 0.25), (2, 'hc', 0.19)`,
    ),
    db.prepare('INSERT INTO tariff_off_peak VALUES (1, 1320, 360), (2, 1320, 360)'),
  ])
}
