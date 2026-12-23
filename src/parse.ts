import { parseEnedisStamp, stepMinutes } from "./dates";

export type DailyPoint = { date: string; wh: number };
export type LoadPoint = {
  ts: string;
  watts: number;
  step: string;
  stepMinutes: number;
  nature: string | null;
};
export type MaxPowerPoint = { date: string; va: number; at: string };

type RawPoint = {
  v?: string | number | null;
  d?: string;
  p?: string;
  n?: string;
};

type RawGrandeur = {
  grandeurMetier?: string;
  grandeurPhysique?: string;
  unite?: string;
  points?: RawPoint[];
};

type RawPayload = {
  grandeur?: RawGrandeur[];
  error?: unknown;
  message?: string;
};

function asPayload(input: unknown): RawPayload {
  if (!input || typeof input !== "object") {
    throw new Error("Réponse Conso API illisible");
  }
  return input as RawPayload;
}

function numeric(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function pickGrandeur(payload: RawPayload, physical: string[]): RawGrandeur | null {
  const list = payload.grandeur ?? [];
  for (const code of physical) {
    const found = list.find((g) => g.grandeurPhysique === code);
    if (found) return found;
  }
  return list[0] ?? null;
}

function toWh(value: number, unite: string | undefined): number {
  const unit = (unite ?? "Wh").toLowerCase();
  if (unit === "kwh") return Math.round(value * 1000);
  if (unit === "mwh") return Math.round(value * 1_000_000);
  return Math.round(value);
}

function toWatts(value: number, unite: string | undefined): number {
  const unit = (unite ?? "W").toLowerCase();
  if (unit === "kw") return Math.round(value * 1000);
  return Math.round(value);
}

function toVa(value: number, unite: string | undefined): number {
  const unit = (unite ?? "VA").toLowerCase();
  if (unit === "kva") return Math.round(value * 1000);
  if (unit === "w") return Math.round(value);
  return Math.round(value);
}

export function parseDailyConsumption(input: unknown): DailyPoint[] {
  const payload = asPayload(input);
  const grandeur = pickGrandeur(payload, ["EA", "CONS"]);
  const points = grandeur?.points ?? [];
  const out: DailyPoint[] = [];
  for (const point of points) {
    if (!point.d) continue;
    const value = numeric(point.v);
    if (value === null) continue;
    out.push({ date: point.d.slice(0, 10), wh: toWh(value, grandeur?.unite) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export function inferStepFromSpacing(points: { ts: string }[]): string {
  if (points.length < 2) return "PT60M";
  const a = parseEnedisStamp(points[0].ts);
  const b = parseEnedisStamp(points[1].ts);
  const minutesA = a.hour * 60 + a.minute;
  const minutesB = b.hour * 60 + b.minute;
  let delta = minutesB - minutesA;
  if (a.date !== b.date) delta += 24 * 60;
  if (delta === 60) return "PT60M";
  if (delta === 30) return "PT30M";
  if (delta === 15) return "PT15M";
  if (delta === 10) return "PT10M";
  return delta >= 45 ? "PT60M" : "PT30M";
}

export function parseLoadCurve(input: unknown): LoadPoint[] {
  const payload = asPayload(input);
  const grandeur = pickGrandeur(payload, ["PA", "PMA"]);
  const raw = grandeur?.points ?? [];
  const stamped = raw
    .filter((p) => p.d)
    .map((p) => ({
      ts: normalizeStamp(p.d as string),
      watts: numeric(p.v),
      step: p.p,
      nature: p.n ?? null,
    }));

  const inferred = inferStepFromSpacing(stamped);
  const out: LoadPoint[] = [];
  for (const point of stamped) {
    if (point.watts === null) continue;
    const step = point.step && stepMinutes(point.step, 0) > 0 ? point.step : inferred;
    out.push({
      ts: point.ts,
      watts: toWatts(point.watts, grandeur?.unite),
      step,
      stepMinutes: stepMinutes(step, stepMinutes(inferred)),
      nature: point.nature,
    });
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

export function parseMaxPower(input: unknown): MaxPowerPoint[] {
  const payload = asPayload(input);
  const grandeur = pickGrandeur(payload, ["PMA", "PA"]);
  const points = grandeur?.points ?? [];
  const out: MaxPowerPoint[] = [];
  for (const point of points) {
    if (!point.d) continue;
    const value = numeric(point.v);
    if (value === null) continue;
    const at = normalizeStamp(point.d);
    out.push({ date: at.slice(0, 10), va: toVa(value, grandeur?.unite), at });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export function detectGranularity(points: LoadPoint[]): "hourly" | "half-hour" | "other" | "none" {
  if (points.length === 0) return "none";
  const counts = new Map<number, number>();
  for (const point of points) {
    counts.set(point.stepMinutes, (counts.get(point.stepMinutes) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = 0;
  for (const [step, count] of counts) {
    if (count > bestCount) {
      best = step;
      bestCount = count;
    }
  }
  if (best === 60) return "hourly";
  if (best === 30) return "half-hour";
  return "other";
}

function normalizeStamp(stamp: string): string {
  if (stamp.length === 10) return `${stamp} 00:00:00`;
  if (stamp.length === 16) return `${stamp}:00`;
  return stamp.replace("T", " ").slice(0, 19);
}

export function energyWh(point: LoadPoint): number {
  return point.watts * (point.stepMinutes / 60);
}
