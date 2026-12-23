import { describe, expect, it } from "vitest";
import {
  comparePeriods,
  dailyFromCurve,
  detectAnomalies,
  heatmap,
  heatingShare,
  isOffPeakHour,
  maxPowerSummary,
  mergeDaily,
  nightBaseloadWatts,
  periodStats,
  splitHpHc,
} from "../src/aggregate";
import { estimateCost, forecastMonth, recommendations, tempoDayDate } from "../src/cost";
import type { LoadPoint } from "../src/parse";

function hourPoint(date: string, endHour: number, watts: number): LoadPoint {
  const ts =
    endHour === 24 ? `${next(date)} 00:00:00` : `${date} ${String(endHour).padStart(2, "0")}:00:00`;
  return { ts, watts, step: "PT60M", stepMinutes: 60, nature: "B" };
}

function next(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return dt.toISOString().slice(0, 10);
}

describe("HP/HC split", () => {
  it("treats 0h-8h as off-peak, including a window that wraps midnight", () => {
    expect(isOffPeakHour(0, { startHour: 0, endHour: 8 })).toBe(true);
    expect(isOffPeakHour(7, { startHour: 0, endHour: 8 })).toBe(true);
    expect(isOffPeakHour(8, { startHour: 0, endHour: 8 })).toBe(false);
    expect(isOffPeakHour(23, { startHour: 22, endHour: 6 })).toBe(true);
    expect(isOffPeakHour(5, { startHour: 22, endHour: 6 })).toBe(true);
    expect(isOffPeakHour(6, { startHour: 22, endHour: 6 })).toBe(false);
  });

  it("splits hourly energy using the start of each interval", () => {
    const points = [
      hourPoint("2026-05-01", 1, 1000),
      hourPoint("2026-05-01", 8, 1000),
      hourPoint("2026-05-01", 9, 2000),
    ];
    const split = splitHpHc(points, { startHour: 0, endHour: 8 });
    expect(split.hcWh).toBe(2000);
    expect(split.hpWh).toBe(2000);
  });
});

describe("curve aggregation", () => {
  it("builds daily totals and an hour-by-day heatmap", () => {
    const points = [hourPoint("2026-05-01", 1, 500), hourPoint("2026-05-01", 2, 700)];
    expect(dailyFromCurve(points)).toEqual([{ date: "2026-05-01", wh: 1200 }]);
    expect(heatmap(points)).toEqual([
      { date: "2026-05-01", hour: 0, wh: 500 },
      { date: "2026-05-01", hour: 1, wh: 700 },
    ]);
  });

  it("prefers official daily totals when both sources exist", () => {
    const merged = mergeDaily([{ date: "2026-05-01", wh: 6100 }], [{ date: "2026-05-01", wh: 6000 }]);
    expect(merged[0].wh).toBe(6100);
  });

  it("computes night baseload between 2h and 5h", () => {
    const points = [
      hourPoint("2026-05-01", 3, 200),
      hourPoint("2026-05-01", 4, 240),
      hourPoint("2026-05-01", 5, 220),
      hourPoint("2026-05-01", 12, 1800),
    ];
    expect(nightBaseloadWatts(points)).toBe(220);
  });
});

describe("period stats and anomalies", () => {
  it("compares a period with the previous one", () => {
    const current = [
      { date: "2026-05-02", wh: 1000 },
      { date: "2026-05-03", wh: 1500 },
    ];
    const previous = [
      { date: "2026-04-30", wh: 1000 },
      { date: "2026-05-01", wh: 1000 },
    ];
    expect(periodStats(current).totalWh).toBe(2500);
    expect(comparePeriods(current, previous).deltaWh).toBe(500);
  });

  it("flags a day far above the period mean", () => {
    const days = [10, 11, 9, 10, 12, 10, 40].map((kwh, i) => ({
      date: `2026-05-0${i + 1}`,
      wh: kwh * 1000,
    }));
    const anomalies = detectAnomalies(days);
    expect(anomalies.some((row) => row.date === "2026-05-07" && row.reason === "high")).toBe(true);
  });
});

describe("power, heating and cost", () => {
  it("compares peak VA with subscribed power", () => {
    const summary = maxPowerSummary(
      [
        { date: "2026-05-01", va: 4000, at: "2026-05-01 19:10:00" },
        { date: "2026-05-02", va: 7200, at: "2026-05-02 20:02:11" },
      ],
      15,
    );
    expect(summary.peakVa).toBe(7200);
    expect(summary.subscribedVa).toBe(15000);
    expect(summary.ratio).toBeCloseTo(0.48);
  });

  it("estimates heating share from mild days", () => {
    const days = [
      { date: "2026-07-01", wh: 8000 },
      { date: "2026-07-02", wh: 8200 },
      { date: "2026-01-01", wh: 16000 },
      { date: "2026-01-02", wh: 17000 },
    ];
    const temps = [
      { date: "2026-07-01", tmean: 22 },
      { date: "2026-07-02", tmean: 21 },
      { date: "2026-01-01", tmean: 3 },
      { date: "2026-01-02", tmean: 2 },
    ];
    const heat = heatingShare(days, temps);
    expect(heat.share).toBeGreaterThan(0.3);
    expect(heat.correlation).toBeGreaterThan(0.8);
  });

  it("prices HP/HC energy and projects the month", () => {
    const points = [hourPoint("2026-05-01", 1, 1000), hourPoint("2026-05-01", 12, 1000)];
    const cost = estimateCost(
      points,
      { kind: "hphc", subscriptionEurMonth: 15, hp: 0.2, hc: 0.1 },
      { startHour: 0, endHour: 8 },
      new Map(),
      1,
    );
    expect(cost.energyEur).toBeCloseTo(0.3);
    expect(cost.subscriptionEur).toBeCloseTo(0.5);
    const forecast = forecastMonth({
      spentEur: 20,
      observedDays: 10,
      daysInMonth: 30,
      subscriptionEurMonth: 15,
    });
    expect(forecast.projectedEur).toBeGreaterThan(20);
  });

  it("assigns Tempo colour using the 6h-6h day", () => {
    expect(tempoDayDate("2026-05-02 05:00:00")).toBe("2026-05-01");
    expect(tempoDayDate("2026-05-02 06:00:00")).toBe("2026-05-02");
  });

  it("recommends shifting load when peak hours dominate", () => {
    const recs = recommendations({
      tariff: "hphc",
      hpShare: 0.8,
      nightBaseloadW: 120,
      peakRatio: 0.4,
      heatingShare: 0.1,
    });
    expect(recs.map((row) => row.id)).toContain("shift-offpeak");
    expect(recs.map((row) => row.id)).toContain("lower-power");
  });
});
