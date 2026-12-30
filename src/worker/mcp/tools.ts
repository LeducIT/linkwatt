import * as z from 'zod'
import { BASELINE_DAYS, findAnomalies } from '../../domain/anomalies'
import {
  addDays,
  isValidIsoDate,
  minutesInDay,
  parisClock,
  parisOffsetMinutes,
  parisToday,
} from '../../domain/dates'
import { forecastMonth, forecastRange } from '../../domain/forecast'
import type { Interval } from '../../domain/intervals'
import {
  periodKinds,
  periodLabel,
  periodRange,
  powerPeak,
  summarize,
  summaryRange,
  type PeriodKind,
} from '../../domain/periods'
import { offPeakOf, tariffAt } from '../../domain/tariff'
import type { Bindings } from '../auth/middleware'
import { loadHistory, loadIntervals, loadTariffs } from '../consumption/store'
import { syncStatus } from '../sync/status'
import type { Toolbox, ToolDefinition, ToolResult } from './protocol'

const MAX_RECENT_DAYS = 92
/** A 25-hour day of 15-minute points. A finer curve is summed up by hour. */
export const MAX_CURVE_POINTS = 100
export const MAX_POWER_DAYS = 10

const instructions =
  'Read-only data of one French Linky electricity meter. Dates are Paris calendar days. ' +
  'Enedis publishes a day the next morning at the earliest, so today usually has no data. ' +
  'Energy is in Wh (1000 Wh = 1 kWh), power in W or VA, amounts in EUR. Null means unknown, never 0. ' +
  'When lowerBound is true, data is missing and the real amount is higher. ' +
  'Price bands: base (single price), hp (peak), hc (off-peak), and for Tempo contracts the same two ' +
  'with the colour of the day, such as blue_hp or red_hc.'

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: 'expected YYYY-MM-DD', abort: true })
  .refine((value) => isValidIsoDate(value) && value >= '2000-01-01', 'not a valid date since 2000')
  .refine((value) => value <= parisToday(), 'in the future')
  .optional()
const period = z.enum(periodKinds).default('month')
const days = z.int().min(1).max(MAX_RECENT_DAYS).default(30)

// Written out, because deriving them from zod costs several ms of CPU on a cold isolate.
// A test checks that they match the zod schemas.
const dateProperty = (description: string) => ({
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description,
})
const periodProperties = {
  period: {
    type: 'string',
    enum: periodKinds,
    default: 'month',
    description: 'Calendar period. Weeks start on Monday.',
  },
  date: dateProperty(
    'Any Paris date in the period, YYYY-MM-DD, not in the future. Defaults to yesterday for a day, and to today otherwise.',
  ),
}
const objectSchema = (properties: object) => ({
  type: 'object',
  properties,
  additionalProperties: false,
})

type Tool = Omit<ToolDefinition, 'annotations'> & {
  input: z.ZodType
  run(env: Bindings, args: unknown): Promise<object>
}

function tool<T extends z.ZodType>(
  definition: Omit<Tool, 'input' | 'run'> & {
    input: T
    run(env: Bindings, args: z.output<T>): Promise<object>
  },
): Tool {
  return definition as Tool
}

async function periodSummary(env: Bindings, kind: PeriodKind, asked: string | undefined) {
  const today = parisToday()
  const anchor = asked ?? (kind === 'day' ? addDays(today, -1) : today)
  return summarize(kind, anchor, today, await loadHistory(env.DB, summaryRange(kind, anchor)))
}

/** `2026-05-10T14:30+02:00`: the offset tells apart the two halves of the repeated autumn hour. */
function parisStamp(utcSeconds: number): string {
  const { date, minute } = parisClock(utcSeconds)
  const clock = [Math.floor(minute / 60), minute % 60].map((part) => String(part).padStart(2, '0'))
  return `${date}T${clock.join(':')}+0${parisOffsetMinutes(utcSeconds * 1000) / 60}:00`
}

/** Paris is a whole number of hours from UTC, and no interval crosses an hour. */
function byHour(intervals: Interval[]): Interval[] {
  const hours = new Map<number, Interval>()
  for (const { startUtc, minutes, wh } of intervals) {
    const start = startUtc - (startUtc % 3600)
    const hour = hours.get(start)
    if (hour) {
      hour.minutes += minutes
      hour.wh += wh
    } else {
      hours.set(start, { startUtc: start, minutes, wh })
    }
  }
  return [...hours.values()]
}

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60) % 24).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`

export const tools: Tool[] = [
  tool({
    name: 'get_consumption',
    title: 'Electricity consumption',
    description:
      'Energy used over a day, week, month or year, in Wh: total, daily average, split by price band, ' +
      'night base load in W, one entry per day (per month for a year), and the period before for comparison. ' +
      'For a period in progress, the period before is cut after the same number of days. ' +
      'complete is false while the period is in progress or when days are missing or partial.',
    input: z.strictObject({ period, date }),
    inputSchema: objectSchema(periodProperties),
    async run(env, { period, date }) {
      const summary = await periodSummary(env, period, date)
      const { comparison, completeness, cost } = summary
      return {
        period,
        label: summary.label,
        start: summary.start,
        endExclusive: summary.endExclusive,
        inProgress: summary.inProgress,
        complete: !summary.inProgress && !cost.lowerBound,
        lowerBound: cost.lowerBound,
        totalWh: summary.totalWh,
        avgDailyWh: summary.avgDailyWh,
        priceBandsWh: Object.fromEntries(
          Object.entries(summary.buckets).map(([band, { wh }]) => [band, wh]),
        ),
        priceBandsEstimated: completeness.splitEstimated,
        baseloadW: summary.baseloadW,
        elapsedDays: completeness.elapsedDays,
        partialDays: completeness.partialDays,
        missingDays: completeness.missingDays,
        previous: {
          start: comparison.previous.start,
          endExclusive: comparison.previous.endExclusive,
          totalWh: comparison.previous.totalWh,
          lowerBound: comparison.previous.cost.lowerBound,
          deltaWh: comparison.deltaWh,
          avgDailyChangePercent: percent(comparison.dailyRatio),
        },
        series: summary.series.map(({ label, totalWh, cost }) => ({
          label,
          totalWh,
          lowerBound: cost.lowerBound,
        })),
      }
    },
  }),
  tool({
    name: 'get_load_curve',
    title: 'Load curve of a day',
    description:
      'Power through one day: for each interval its Paris start time, length in minutes, average power in W ' +
      `and energy in Wh. Usually 24 or 48 points. A curve of more than ${MAX_CURVE_POINTS} points is summed up by hour. ` +
      'complete is false when the curve does not cover the whole day.',
    input: z.strictObject({ date }),
    inputSchema: objectSchema({
      date: dateProperty('Paris date, YYYY-MM-DD, not in the future. Defaults to yesterday.'),
    }),
    async run(env, { date = addDays(parisToday(), -1) }) {
      const measured = (await loadIntervals(env.DB, [date])).get(date)!
      const summedByHour = measured.length > MAX_CURVE_POINTS
      const expectedMinutes = minutesInDay(date)
      const coveredMinutes = measured.reduce((sum, { minutes }) => sum + minutes, 0)
      return {
        date,
        complete: coveredMinutes >= expectedMinutes,
        coveredMinutes,
        expectedMinutes,
        totalWh: measured.length > 0 ? measured.reduce((sum, { wh }) => sum + wh, 0) : null,
        summedByHour,
        points: (summedByHour ? byHour(measured) : measured).map(({ startUtc, minutes, wh }) => ({
          start: parisStamp(startUtc),
          minutes,
          averageW: (wh * 60) / minutes,
          wh,
        })),
      }
    },
  }),
  tool({
    name: 'get_costs',
    title: 'Electricity costs',
    description:
      'Cost of a day, week, month or year in EUR: energy, prorated subscription, total, energy and cost by price band, ' +
      'one entry per day (per month for a year), and the period before. ' +
      'complete is true only when a finished period has all its days and prices: say so when it is false. ' +
      'totalEur is null when some energy has no known price. pricedEnergyEur and unpricedWh then give the detail.',
    input: z.strictObject({ period, date }),
    inputSchema: objectSchema(periodProperties),
    async run(env, { period, date }) {
      const summary = await periodSummary(env, period, date)
      const { comparison, completeness } = summary
      return {
        period,
        label: summary.label,
        start: summary.start,
        endExclusive: summary.endExclusive,
        inProgress: summary.inProgress,
        complete: completeness.complete,
        ...summary.cost,
        totalWh: summary.totalWh,
        priceBands: summary.buckets,
        priceBandsEstimated: completeness.splitEstimated,
        elapsedDays: completeness.elapsedDays,
        partialDays: completeness.partialDays,
        missingDays: completeness.missingDays,
        previous: {
          start: comparison.previous.start,
          endExclusive: comparison.previous.endExclusive,
          totalEur: comparison.previous.cost.totalEur,
          complete: comparison.previous.completeness.complete,
          deltaEur: comparison.deltaEur,
        },
        series: summary.series.map(({ label, cost, completeness }) => ({
          label,
          totalEur: cost.totalEur,
          complete: completeness.complete,
        })),
      }
    },
  }),
  tool({
    name: 'get_bill_forecast',
    title: 'Bill forecast for this month',
    description:
      'Current month: energy (Wh) and cost (EUR) so far, and an estimate of the whole month from the last 28 days. ' +
      'It is an estimate, never a bill. projection is null with fewer than 7 known days.',
    input: z.strictObject({}),
    inputSchema: objectSchema({}),
    async run(env) {
      const today = parisToday()
      return forecastMonth(today, await loadHistory(env.DB, forecastRange(today)))
    },
  }),
  tool({
    name: 'get_max_power',
    title: 'Highest power',
    description:
      'Highest power drawn over a day, week, month or year, in VA, with its Paris time, the subscribed power in kVA ' +
      `and the percentage of it that was reached. Also the ${MAX_POWER_DAYS} days with the highest peaks. ` +
      'Above 100 %, the meter may trip.',
    input: z.strictObject({ period, date }),
    inputSchema: objectSchema(periodProperties),
    async run(env, { period, date }) {
      const today = parisToday()
      const range = periodRange(period, date ?? (period === 'day' ? addDays(today, -1) : today))
      const { power, pricing } = await loadHistory(env.DB, range)
      const highestDays = [...power.values()]
        .sort((a, b) => b.va - a.va)
        .slice(0, MAX_POWER_DAYS)
        .map((record) => {
          const { ratio, ...peak } = powerPeak(record, pricing)
          return { ...peak, percentOfSubscribed: percent(ratio) }
        })
      return {
        period,
        label: periodLabel(period, range.start),
        ...range,
        daysWithData: power.size,
        peak: highestDays[0] ?? null,
        highestDays,
      }
    },
  }),
  tool({
    name: 'get_anomalies',
    title: 'Unusual days and power warnings',
    description:
      `Days whose energy (Wh) is far from the median of the ${BASELINE_DAYS} days before, and days whose highest power (VA) ` +
      'reached 90 % of the subscribed power or more (near) or exceeded it (over). ' +
      'score is the distance in robust standard deviations. Days without complete data are not judged.',
    input: z.strictObject({ date, days }),
    inputSchema: objectSchema({
      date: dateProperty(
        'Last Paris date to look at, YYYY-MM-DD, not in the future. Defaults to today.',
      ),
      days: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_RECENT_DAYS,
        default: 30,
        description: 'How many days to look at, up to and including date.',
      },
    }),
    async run(env, { date, days }) {
      const endExclusive = addDays(date ?? parisToday(), 1)
      const range = { start: addDays(endExclusive, -days), endExclusive }
      const history = await loadHistory(env.DB, {
        start: addDays(range.start, -BASELINE_DAYS),
        endExclusive,
      })
      const { energy, power } = findAnomalies(range, history)
      return {
        ...range,
        energy,
        power: power.map(({ ratio, ...warning }) => ({
          ...warning,
          percentOfSubscribed: percent(ratio),
        })),
      }
    },
  }),
  tool({
    name: 'get_sync_status',
    title: 'Data freshness',
    description:
      'Why data may be missing: last attempt and last success (UTC) of each dataset, days still missing over the last two weeks, ' +
      'and whether calls to the data provider are paused. It never starts a sync.',
    input: z.strictObject({}),
    inputSchema: objectSchema({}),
    async run(env) {
      // `GET /api/sync` is Access-only: settings and raw error messages stay there.
      const { configured, settings, budget, ban, collector, datasets, gaps } = await syncStatus(env)
      const collected =
        collector.lastSeenAt !== null && !collector.silent && settings.collectorDailyBudget > 0
      return {
        automaticSync: collected || (configured && budget.limit > 0),
        providerCallsToday: {
          used: budget.used,
          limit: collected ? Math.max(budget.limit, settings.collectorDailyBudget) : budget.limit,
        },
        pausedByProvider: ban.active,
        pausedUntil: ban.active ? ban.until : null,
        datasets: datasets.map(({ dataset, status, source, lastAttemptAt, lastSuccessAt }) => ({
          dataset,
          status,
          source,
          lastAttemptAt,
          lastSuccessAt,
        })),
        gaps: {
          from: gaps.from,
          to: gaps.to,
          days: gaps.days.map(({ dataset, date, state, abandoned }) => ({
            dataset,
            date,
            state,
            abandoned,
          })),
        },
      }
    },
  }),
  tool({
    name: 'get_tariff',
    title: 'Electricity tariff',
    description:
      'Contract that applies on a date: kind (base, hphc or tempo), subscribed power in kVA, subscription in EUR per month, ' +
      'price of each band in EUR per kWh and off-peak hours in Paris time. tariff is null when none is stored.',
    input: z.strictObject({ date }),
    inputSchema: objectSchema({
      date: dateProperty('Paris date, YYYY-MM-DD, not in the future. Defaults to today.'),
    }),
    async run(env, { date = parisToday() }) {
      const tariffs = await loadTariffs(env.DB)
      const tariff = tariffAt(tariffs, date)
      return {
        date,
        tariff: tariff && {
          kind: tariff.kind,
          validFrom: tariff.validFrom,
          validUntilExclusive: tariffs[tariffs.indexOf(tariff) + 1]?.validFrom ?? null,
          subscribedKva: tariff.subscribedKva,
          subscriptionEurPerMonth: tariff.subscriptionEurMonth,
          pricesEurPerKwh: tariff.prices,
          offPeakHours: offPeakHours(offPeakOf(tariff)?.key),
        },
      }
    },
  }),
]

/** From `OffPeak.key`, such as `0-360,1320-1440`. Ranges that meet at midnight are joined. */
function offPeakHours(key = ''): string[] {
  const ranges = key ? key.split(',').map((range) => range.split('-').map(Number)) : []
  if (ranges.length > 1 && ranges[0][0] === 0 && ranges.at(-1)![1] === 1440) {
    ranges.at(-1)![1] = ranges.shift()![1]
  }
  return ranges.map(([start, end]) => `${clock(start)}-${clock(end)}`)
}

function percent(ratio: number | null): number | null {
  return ratio === null ? null : Math.round(ratio * 1000) / 10
}

const definitions: ToolDefinition[] = tools.map(({ name, title, description, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: { readOnlyHint: true, openWorldHint: false },
}))

/** Drops the floating-point noise of sums. Amounts keep a hundredth of a cent. */
const round = (_: string, value: unknown) =>
  typeof value === 'number' ? Math.round(value * 10_000) / 10_000 : value

const failure = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

export const toolbox = (env: Bindings): Toolbox => ({
  instructions,
  definitions,
  async call(name, args) {
    const found = tools.find((tool) => tool.name === name)
    if (!found) return null
    // As a tool result rather than a protocol error, so that the model can correct itself.
    const parsed = found.input.safeParse(args)
    if (!parsed.success) {
      const details = parsed.error.issues.map(({ path, message }) =>
        path.length > 0 ? `${path.join('.')}: ${message}` : message,
      )
      return failure(`Invalid arguments. ${details.join('; ')}`.slice(0, 500))
    }
    try {
      const result = await found.run(env, parsed.data)
      return { content: [{ type: 'text', text: JSON.stringify(result, round) }] }
    } catch (error) {
      console.error('MCP tool failed', name, error instanceof Error ? error.message : error)
      return failure('Linkwatt could not read its data. Try again later.')
    }
  },
})
