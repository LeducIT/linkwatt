import {
  comparePeriods,
  dailyFromCurve,
  detectAnomalies,
  heatmap,
  heatingShare,
  maxPowerSummary,
  mergeDaily,
  nightBaseloadWatts,
  periodStats,
  previousRange,
  splitHpHc,
  intervalStart,
} from "./aggregate";
import { estimateCost, forecastMonth, recommendations } from "./cost";
import { addDays, addMonths, daysInMonth, parisToday, startOfMonth, startOfWeek, startOfYear, stepMinutes } from "./dates";
import { detectGranularity, type DailyPoint, type LoadPoint, type MaxPowerPoint } from "./parse";
import { settingsFromRows, tempoMap, type AppSettings } from "./settings";

export type ViewName = "day" | "week" | "month" | "year";

export type SeriesBundle = {
  daily: DailyPoint[];
  curve: LoadPoint[];
  maxPower: MaxPowerPoint[];
  weather: { date: string; tmean: number | null; tmin: number | null; tmax: number | null }[];
  tempo: { date: string; color: string }[];
};

export function resolveViewRange(view: ViewName, anchor: string): { start: string; endExclusive: string } {
  if (view === "day") return { start: anchor, endExclusive: addDays(anchor, 1) };
  if (view === "week") {
    const start = startOfWeek(anchor);
    return { start, endExclusive: addDays(start, 7) };
  }
  if (view === "month") {
    const start = startOfMonth(anchor);
    return { start, endExclusive: addMonths(start, 1) };
  }
  const start = startOfYear(anchor);
  return { start, endExclusive: `${Number(start.slice(0, 4)) + 1}-01-01` };
}

function inRangeDate(date: string, start: string, endExclusive: string): boolean {
  return date >= start && date < endExclusive;
}

export function buildDashboard(opts: {
  view: ViewName;
  anchor: string;
  settings: AppSettings;
  series: SeriesBundle;
  demo: boolean;
  sync?: { last_sync_at: string | null; last_status: string | null; last_detail: string | null } | null;
}) {
  const { start, endExclusive } = resolveViewRange(opts.view, opts.anchor);
  const prev = previousRange(start, endExclusive);
  const curve = opts.series.curve.filter((point) => {
    const day = intervalStart(point).slice(0, 10);
    return day >= start && day < endExclusive;
  });
  const dailyOfficial = opts.series.daily.filter((row) => inRangeDate(row.date, start, endExclusive));
  const daily = mergeDaily(dailyOfficial, dailyFromCurve(curve)).filter((row) => inRangeDate(row.date, start, endExclusive));
  const prevDaily = mergeDaily(
    opts.series.daily.filter((row) => inRangeDate(row.date, prev.start, prev.endExclusive)),
    dailyFromCurve(opts.series.curve),
  ).filter((row) => inRangeDate(row.date, prev.start, prev.endExclusive));

  const maxPower = opts.series.maxPower.filter((row) => inRangeDate(row.date, start, endExclusive));
  const weather = opts.series.weather.filter((row) => inRangeDate(row.date, start, endExclusive));
  const tempo = tempoMap(opts.series.tempo);
  const split = splitHpHc(curve, opts.settings.offPeak);
  const stats = periodStats(daily);
  const comparison = comparePeriods(daily, prevDaily);
  const anomalies = detectAnomalies(daily, maxPower);
  const heat = heatingShare(daily, weather);
  const power = maxPowerSummary(maxPower, opts.settings.subscribedKva);
  const baseload = nightBaseloadWatts(curve);
  const dayCount = Math.max(1, daily.length);
  const cost = estimateCost(curve, opts.settings.prices, opts.settings.offPeak, tempo, dayCount);

  const today = parisToday();
  const monthStart = startOfMonth(today);
  const monthCurve = opts.series.curve.filter((point) => point.ts.slice(0, 10) >= monthStart && point.ts.slice(0, 10) <= today);
  const monthDays = mergeDaily(
    opts.series.daily.filter((row) => row.date >= monthStart && row.date < today),
    dailyFromCurve(monthCurve),
  ).filter((row) => row.date >= monthStart && row.date < today);
  const monthCost = estimateCost(monthCurve, opts.settings.prices, opts.settings.offPeak, tempo, Math.max(1, monthDays.length));
  const forecast = forecastMonth({
    spentEur: monthCost.totalEur,
    observedDays: monthDays.length,
    daysInMonth: daysInMonth(today),
    subscriptionEurMonth: opts.settings.prices.subscriptionEurMonth,
  });

  const recs = recommendations({
    tariff: opts.settings.tariff,
    hpShare: split.totalWh === 0 ? null : split.hpShare,
    nightBaseloadW: baseload,
    peakRatio: power.ratio,
    heatingShare: heat.share,
  });

  return {
    demo: opts.demo,
    view: opts.view,
    anchor: opts.anchor,
    range: { start, endExclusive },
    granularity: detectGranularity(curve),
    stats,
    comparison,
    split,
    cost,
    month: {
      spentEur: monthCost.totalEur,
      observedDays: monthDays.length,
      forecast,
    },
    baseloadW: baseload,
    power,
    heating: heat,
    anomalies,
    recommendations: recs,
    daily,
    curve: curve.map((point) => ({ ts: point.ts, watts: point.watts, step: point.step })),
    heatmap: heatmap(curve).filter((cell) => inRangeDate(cell.date, start, endExclusive)),
    maxPower,
    weather,
    tempo: opts.series.tempo.filter((row) => inRangeDate(row.date, addDays(start, -1), endExclusive)),
    settings: {
      tariff: opts.settings.tariff,
      offPeak: opts.settings.offPeak,
      subscribedKva: opts.settings.subscribedKva,
      locationLabel: opts.settings.locationLabel,
    },
    sync: opts.sync ?? null,
  };
}

export async function loadStoredSeries(db: D1Database, start: string, endExclusive: string): Promise<SeriesBundle> {
  const padStart = addDays(start, -1);
  const daily = await db
    .prepare("SELECT date, wh FROM daily WHERE date >= ? AND date < ? ORDER BY date")
    .bind(start, endExclusive)
    .all<DailyPoint>();
  const curve = await db
    .prepare("SELECT ts, watts, step, nature FROM load_point WHERE ts >= ? AND ts < ? ORDER BY ts")
    .bind(`${padStart} 00:00:00`, `${addDays(endExclusive, 1)} 00:00:00`)
    .all<{ ts: string; watts: number; step: string; nature: string | null }>();
  const maxPower = await db
    .prepare("SELECT date, va, measured_at as at FROM max_power WHERE date >= ? AND date < ? ORDER BY date")
    .bind(start, endExclusive)
    .all<MaxPowerPoint>();
  const weather = await db
    .prepare("SELECT date, tmean, tmin, tmax FROM weather WHERE date >= ? AND date < ? ORDER BY date")
    .bind(start, endExclusive)
    .all<{ date: string; tmean: number | null; tmin: number | null; tmax: number | null }>();
  const tempo = await db
    .prepare("SELECT date, color FROM tempo WHERE date >= ? AND date < ? ORDER BY date")
    .bind(addDays(start, -1), endExclusive)
    .all<{ date: string; color: string }>();

  return {
    daily: daily.results ?? [],
    curve: (curve.results ?? []).map((row) => ({
      ts: row.ts,
      watts: row.watts,
      step: row.step,
      stepMinutes: stepMinutes(row.step, 60),
      nature: row.nature,
    })),
    maxPower: maxPower.results ?? [],
    weather: weather.results ?? [],
    tempo: tempo.results ?? [],
  };
}

export async function loadSettings(db: D1Database): Promise<AppSettings> {
  const rows = await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  return settingsFromRows(rows.results ?? []);
}
