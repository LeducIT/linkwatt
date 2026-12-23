import { addDays, parisToday } from "./dates";
import { fetchDaily, fetchLoadCurve, fetchMaxPower, fetchTempoRange, fetchWeather, ConsoError } from "./conso";
import type { DailyPoint, LoadPoint, MaxPowerPoint } from "./parse";

export type SyncEnv = {
  DB: D1Database;
  CONSO_API_BASE?: string;
  CONSO_TOKEN?: string;
  PRM?: string;
};

type SyncResult = {
  ok: boolean;
  detail: string;
  daily: number;
  curve: number;
  maxPower: number;
};

async function setting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function resolveCredentials(env: SyncEnv): Promise<{ token: string; prm: string } | null> {
  const token = env.CONSO_TOKEN || (await setting(env.DB, "conso_token"));
  const prm = env.PRM || (await setting(env.DB, "prm"));
  if (!token || !prm) return null;
  return { token, prm };
}

async function upsertDaily(db: D1Database, rows: DailyPoint[], now: string): Promise<void> {
  if (rows.length === 0) return;
  const stmt = db.prepare(
    "INSERT INTO daily (date, wh, updated_at) VALUES (?, ?, ?) ON CONFLICT(date) DO UPDATE SET wh = excluded.wh, updated_at = excluded.updated_at",
  );
  await db.batch(rows.map((row) => stmt.bind(row.date, row.wh, now)));
}

async function upsertCurve(db: D1Database, rows: LoadPoint[], now: string): Promise<void> {
  if (rows.length === 0) return;
  const stmt = db.prepare(
    "INSERT INTO load_point (ts, watts, step, nature, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(ts) DO UPDATE SET watts = excluded.watts, step = excluded.step, nature = excluded.nature, updated_at = excluded.updated_at",
  );
  // D1 batches are happier in chunks.
  for (let i = 0; i < rows.length; i += 80) {
    const slice = rows.slice(i, i + 80);
    await db.batch(slice.map((row) => stmt.bind(row.ts, row.watts, row.step, row.nature, now)));
  }
}

async function upsertMax(db: D1Database, rows: MaxPowerPoint[], now: string): Promise<void> {
  if (rows.length === 0) return;
  const stmt = db.prepare(
    "INSERT INTO max_power (date, va, measured_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(date) DO UPDATE SET va = excluded.va, measured_at = excluded.measured_at, updated_at = excluded.updated_at",
  );
  await db.batch(rows.map((row) => stmt.bind(row.date, row.va, row.at, now)));
}

async function upsertWeather(
  db: D1Database,
  rows: { date: string; tmean: number | null; tmin: number | null; tmax: number | null }[],
): Promise<void> {
  if (rows.length === 0) return;
  const stmt = db.prepare(
    "INSERT INTO weather (date, tmean, tmin, tmax) VALUES (?, ?, ?, ?) ON CONFLICT(date) DO UPDATE SET tmean = excluded.tmean, tmin = excluded.tmin, tmax = excluded.tmax",
  );
  await db.batch(rows.map((row) => stmt.bind(row.date, row.tmean, row.tmin, row.tmax)));
}

async function upsertTempo(db: D1Database, rows: { date: string; color: string }[]): Promise<void> {
  if (rows.length === 0) return;
  const stmt = db.prepare(
    "INSERT INTO tempo (date, color) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET color = excluded.color",
  );
  await db.batch(rows.map((row) => stmt.bind(row.date, row.color)));
}

async function markSync(db: D1Database, status: string, detail: string, cursorDaily?: string, cursorCurve?: string) {
  await db
    .prepare(
      `UPDATE sync_state SET last_sync_at = ?, last_status = ?, last_detail = ?,
       backfill_daily_before = COALESCE(?, backfill_daily_before),
       backfill_curve_before = COALESCE(?, backfill_curve_before)
       WHERE id = 1`,
    )
    .bind(new Date().toISOString(), status, detail, cursorDaily ?? null, cursorCurve ?? null)
    .run();
}

/**
 * Fetch recent days (late Enedis publication and corrections) plus one older gap window.
 * Kept small so a free-tier invocation stays within subrequest limits.
 */
export async function runSync(env: SyncEnv, mode: "recent" | "backfill" = "recent"): Promise<SyncResult> {
  const creds = await resolveCredentials(env);
  if (!creds) {
    await markSync(env.DB, "skipped", "Token Conso API ou PRM manquant");
    return { ok: false, detail: "Token Conso API ou PRM manquant", daily: 0, curve: 0, maxPower: 0 };
  }

  const base = env.CONSO_API_BASE || "https://conso.boris.sh";
  const today = parisToday();
  const recentStart = addDays(today, -8);
  const now = new Date().toISOString();

  try {
    let daily: DailyPoint[] = [];
    let curve: LoadPoint[] = [];
    let maxPower: MaxPowerPoint[] = [];

    if (mode === "recent") {
      daily = await fetchDaily(base, creds.token, creds.prm, recentStart, today);
      maxPower = await fetchMaxPower(base, creds.token, creds.prm, recentStart, today);
      curve = await fetchLoadCurve(base, creds.token, creds.prm, addDays(today, -7), today);
    } else {
      const state = await env.DB.prepare("SELECT backfill_daily_before, backfill_curve_before FROM sync_state WHERE id = 1").first<{
        backfill_daily_before: string | null;
        backfill_curve_before: string | null;
      }>();
      const dailyEnd = state?.backfill_daily_before || recentStart;
      const curveEnd = state?.backfill_curve_before || addDays(today, -7);
      const dailyStart = addDays(dailyEnd, -31);
      const curveStart = addDays(curveEnd, -7);
      daily = await fetchDaily(base, creds.token, creds.prm, dailyStart, dailyEnd);
      maxPower = await fetchMaxPower(base, creds.token, creds.prm, dailyStart, dailyEnd);
      curve = await fetchLoadCurve(base, creds.token, creds.prm, curveStart, curveEnd);
      await upsertDaily(env.DB, daily, now);
      await upsertMax(env.DB, maxPower, now);
      await upsertCurve(env.DB, curve, now);
      await markSync(
        env.DB,
        "ok",
        `Backfill ${dailyStart} → ${dailyEnd}`,
        dailyStart,
        curveStart,
      );
      return { ok: true, detail: `Backfill ${dailyStart} → ${dailyEnd}`, daily: daily.length, curve: curve.length, maxPower: maxPower.length };
    }

    await upsertDaily(env.DB, daily, now);
    await upsertMax(env.DB, maxPower, now);
    await upsertCurve(env.DB, curve, now);

    const lat = await setting(env.DB, "latitude");
    const lon = await setting(env.DB, "longitude");
    if (lat && lon) {
      const weather = await fetchWeather(Number(lat), Number(lon), recentStart, addDays(today, -1));
      await upsertWeather(env.DB, weather);
    }
    const tempo = await fetchTempoRange(recentStart, today);
    await upsertTempo(env.DB, tempo);

    const detail = `Sync récente: ${daily.length} jours, ${curve.length} points, ${maxPower.length} puissances max`;
    await markSync(env.DB, "ok", detail);
    return { ok: true, detail, daily: daily.length, curve: curve.length, maxPower: maxPower.length };
  } catch (error) {
    const detail = error instanceof ConsoError ? `${error.status} ${error.message}` : error instanceof Error ? error.message : "Erreur de synchronisation";
    await markSync(env.DB, "error", detail);
    return { ok: false, detail, daily: 0, curve: 0, maxPower: 0 };
  }
}
