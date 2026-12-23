import { addDays, eachDate, parisToday } from "./dates";
import type { DailyPoint, LoadPoint, MaxPowerPoint } from "./parse";
import type { TempoColor } from "./cost";

/** Deterministic fake meter. No real household, PRM, or address. */
function hash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 2 ** 32;
}

function seasonFactor(date: string): number {
  const month = Number(date.slice(5, 7));
  const winter = [11, 12, 1, 2].includes(month) ? 1.35 : [3, 10].includes(month) ? 1.12 : 0.82;
  return winter;
}

export function demoRange(days = 420): { start: string; endExclusive: string } {
  const endExclusive = parisToday();
  return { start: addDays(endExclusive, -days), endExclusive };
}

export function generateDemoSeries(start: string, endExclusive: string): {
  daily: DailyPoint[];
  curve: LoadPoint[];
  maxPower: MaxPowerPoint[];
  tempo: { date: string; color: TempoColor }[];
  weather: { date: string; tmean: number; tmin: number; tmax: number }[];
} {
  const daily: DailyPoint[] = [];
  const curve: LoadPoint[] = [];
  const maxPower: MaxPowerPoint[] = [];
  const tempo: { date: string; color: TempoColor }[] = [];
  const weather: { date: string; tmean: number; tmin: number; tmax: number }[] = [];

  for (const date of eachDate(start, endExclusive)) {
    const month = Number(date.slice(5, 7));
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const tmean = 12 + 10 * Math.sin(((month - 3) / 12) * Math.PI * 2) + (hash(date) - 0.5) * 3;
    weather.push({
      date,
      tmean: Math.round(tmean * 10) / 10,
      tmin: Math.round((tmean - 4) * 10) / 10,
      tmax: Math.round((tmean + 4) * 10) / 10,
    });

    const roll = hash(`tempo-${date}`);
    const color: TempoColor = roll > 0.92 ? "red" : roll > 0.75 ? "white" : "blue";
    tempo.push({ date, color });

    let dayWh = 0;
    let peakW = 0;
    let peakAt = `${date} 19:00:00`;
    for (let hour = 0; hour < 24; hour++) {
      const night = hour < 7 ? 280 : 0;
      const morning = hour >= 7 && hour < 9 ? 900 : 0;
      const evening = hour >= 18 && hour < 22 ? 1400 : 0;
      const dayBase = weekend ? 520 : 430;
      const noise = hash(`${date}-${hour}`) * 180;
      const heat = Math.max(0, 15 - tmean) * (hour >= 6 && hour <= 22 ? 55 : 25);
      const watts = Math.round((dayBase + night + morning + evening + noise + heat) * seasonFactor(date));
      const tsHour = String(hour + 1).padStart(2, "0");
      const ts = hour === 23 ? `${addDays(date, 1)} 00:00:00` : `${date} ${tsHour}:00:00`;
      curve.push({
        ts,
        watts,
        step: "PT60M",
        stepMinutes: 60,
        nature: "B",
      });
      dayWh += watts;
      if (watts > peakW) {
        peakW = watts;
        peakAt = ts;
      }
    }
    daily.push({ date, wh: Math.round(dayWh) });
    maxPower.push({ date, va: Math.round(peakW * 1.05), at: peakAt });
  }

  return { daily, curve, maxPower, tempo, weather };
}
