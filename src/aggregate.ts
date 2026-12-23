import { addDays, parseEnedisStamp, shiftStampMinutes } from "./dates";
import { energyWh, type DailyPoint, type LoadPoint, type MaxPowerPoint } from "./parse";

export type OffPeakWindow = { startHour: number; endHour: number };

export type HpHcSplit = {
  hpWh: number;
  hcWh: number;
  totalWh: number;
  hpShare: number;
};

export type HeatmapCell = { date: string; hour: number; wh: number };

export type PeriodStats = {
  totalWh: number;
  days: number;
  avgDailyWh: number;
  maxDailyWh: number;
  minDailyWh: number;
};

export type Anomaly = {
  date: string;
  wh: number;
  reason: "high" | "low" | "peak";
  detail: string;
};

export function intervalStart(point: LoadPoint): string {
  return shiftStampMinutes(point.ts, -point.stepMinutes);
}

export function isOffPeakHour(hour: number, window: OffPeakWindow): boolean {
  const start = ((window.startHour % 24) + 24) % 24;
  const end = ((window.endHour % 24) + 24) % 24;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function splitHpHc(points: LoadPoint[], window: OffPeakWindow): HpHcSplit {
  let hpWh = 0;
  let hcWh = 0;
  for (const point of points) {
    const start = parseEnedisStamp(intervalStart(point));
    const wh = energyWh(point);
    if (isOffPeakHour(start.hour, window)) hcWh += wh;
    else hpWh += wh;
  }
  const totalWh = hpWh + hcWh;
  return {
    hpWh,
    hcWh,
    totalWh,
    hpShare: totalWh === 0 ? 0 : hpWh / totalWh,
  };
}

export function dailyFromCurve(points: LoadPoint[]): DailyPoint[] {
  const map = new Map<string, number>();
  for (const point of points) {
    const start = parseEnedisStamp(intervalStart(point));
    map.set(start.date, (map.get(start.date) ?? 0) + energyWh(point));
  }
  return [...map.entries()]
    .map(([date, wh]) => ({ date, wh: Math.round(wh) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function mergeDaily(official: DailyPoint[], curve: DailyPoint[]): DailyPoint[] {
  const map = new Map<string, number>();
  for (const row of curve) map.set(row.date, row.wh);
  for (const row of official) map.set(row.date, row.wh);
  return [...map.entries()]
    .map(([date, wh]) => ({ date, wh }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function heatmap(points: LoadPoint[]): HeatmapCell[] {
  const map = new Map<string, number>();
  for (const point of points) {
    const start = parseEnedisStamp(intervalStart(point));
    const key = `${start.date}|${start.hour}`;
    map.set(key, (map.get(key) ?? 0) + energyWh(point));
  }
  return [...map.entries()]
    .map(([key, wh]) => {
      const [date, hour] = key.split("|");
      return { date, hour: Number(hour), wh: Math.round(wh) };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.hour - b.hour);
}

export function nightBaseloadWatts(points: LoadPoint[], startHour = 2, endHour = 5): number | null {
  const night = points.filter((point) => {
    const start = parseEnedisStamp(intervalStart(point));
    return isOffPeakHour(start.hour, { startHour, endHour });
  });
  if (night.length === 0) return null;
  const sum = night.reduce((acc, point) => acc + point.watts, 0);
  return Math.round(sum / night.length);
}

export function periodStats(days: DailyPoint[]): PeriodStats {
  if (days.length === 0) {
    return { totalWh: 0, days: 0, avgDailyWh: 0, maxDailyWh: 0, minDailyWh: 0 };
  }
  const totalWh = days.reduce((acc, day) => acc + day.wh, 0);
  const values = days.map((day) => day.wh);
  return {
    totalWh,
    days: days.length,
    avgDailyWh: Math.round(totalWh / days.length),
    maxDailyWh: Math.max(...values),
    minDailyWh: Math.min(...values),
  };
}

export function comparePeriods(current: DailyPoint[], previous: DailyPoint[]): {
  currentWh: number;
  previousWh: number;
  deltaWh: number;
  deltaRatio: number | null;
} {
  const currentWh = current.reduce((acc, day) => acc + day.wh, 0);
  const previousWh = previous.reduce((acc, day) => acc + day.wh, 0);
  return {
    currentWh,
    previousWh,
    deltaWh: currentWh - previousWh,
    deltaRatio: previousWh === 0 ? null : (currentWh - previousWh) / previousWh,
  };
}

export function detectAnomalies(days: DailyPoint[], maxPower: MaxPowerPoint[] = []): Anomaly[] {
  if (days.length < 5) return [];
  const values = days.map((day) => day.wh);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, value) => acc + (value - mean) ** 2, 0) / values.length;
  const stdev = Math.sqrt(variance);
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const anomalies: Anomaly[] = [];

  for (const day of days) {
    if (stdev > 0 && day.wh > mean + 2 * stdev) {
      anomalies.push({
        date: day.date,
        wh: day.wh,
        reason: "high",
        detail: "Journée nettement au-dessus de la moyenne de la période",
      });
    } else if (median > 0 && day.wh < median * 0.35) {
      anomalies.push({
        date: day.date,
        wh: day.wh,
        reason: "low",
        detail: "Journée inhabituellement basse",
      });
    }
  }

  if (maxPower.length >= 5) {
    const peaks = maxPower.map((row) => row.va);
    const peakMean = peaks.reduce((a, b) => a + b, 0) / peaks.length;
    const peakVar = peaks.reduce((acc, value) => acc + (value - peakMean) ** 2, 0) / peaks.length;
    const peakStd = Math.sqrt(peakVar);
    for (const row of maxPower) {
      if (peakStd > 0 && row.va > peakMean + 2 * peakStd) {
        anomalies.push({
          date: row.date,
          wh: row.va,
          reason: "peak",
          detail: `Pic de puissance ${row.va} VA à ${row.at.slice(11, 16)}`,
        });
      }
    }
  }

  return anomalies;
}

export function pearson(xs: number[], ys: number[]): number | null {
  if (xs.length !== ys.length || xs.length < 3) return null;
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den === 0 ? null : num / den;
}

export function heatingShare(
  days: DailyPoint[],
  temps: { date: string; tmean: number | null }[],
  baseTemp = 15,
): {
  correlation: number | null;
  heatingWh: number;
  share: number | null;
  baseloadWh: number;
} {
  const tempByDate = new Map(temps.map((row) => [row.date, row.tmean]));
  const paired: { wh: number; hdd: number }[] = [];
  for (const day of days) {
    const tmean = tempByDate.get(day.date);
    if (tmean === null || tmean === undefined) continue;
    paired.push({ wh: day.wh, hdd: Math.max(0, baseTemp - tmean) });
  }
  const correlation = pearson(
    paired.map((row) => row.hdd),
    paired.map((row) => row.wh),
  );
  const mild = paired.filter((row) => row.hdd === 0);
  const baseloadWh =
    mild.length > 0
      ? mild.reduce((acc, row) => acc + row.wh, 0) / mild.length
      : paired.length > 0
        ? Math.min(...paired.map((row) => row.wh))
        : 0;
  let heatingWh = 0;
  let totalWh = 0;
  for (const row of paired) {
    totalWh += row.wh;
    heatingWh += Math.max(0, row.wh - baseloadWh);
  }
  return {
    correlation,
    heatingWh: Math.round(heatingWh),
    share: totalWh === 0 ? null : heatingWh / totalWh,
    baseloadWh: Math.round(baseloadWh),
  };
}

export function maxPowerSummary(
  rows: MaxPowerPoint[],
  subscribedKva: number,
): {
  peakVa: number | null;
  peakAt: string | null;
  subscribedVa: number;
  ratio: number | null;
  headroomVa: number | null;
} {
  const subscribedVa = Math.round(subscribedKva * 1000);
  if (rows.length === 0) {
    return { peakVa: null, peakAt: null, subscribedVa, ratio: null, headroomVa: null };
  }
  let peak = rows[0];
  for (const row of rows) {
    if (row.va > peak.va) peak = row;
  }
  return {
    peakVa: peak.va,
    peakAt: peak.at,
    subscribedVa,
    ratio: subscribedVa === 0 ? null : peak.va / subscribedVa,
    headroomVa: subscribedVa - peak.va,
  };
}

export function previousRange(start: string, endExclusive: string): { start: string; endExclusive: string } {
  const length = Math.round(
    (Date.UTC(
      Number(endExclusive.slice(0, 4)),
      Number(endExclusive.slice(5, 7)) - 1,
      Number(endExclusive.slice(8, 10)),
    ) -
      Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10)))) /
      86_400_000,
  );
  return { start: addDays(start, -length), endExclusive: start };
}
