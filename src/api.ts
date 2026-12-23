import {
  bearerToken,
  clearSessionCookie,
  createSessionCookie,
  hashSecret,
  json,
  sessionValid,
  verifySecret,
} from "./auth";
import { addDays, parisToday, startOfMonth } from "./dates";
import { buildDashboard, loadSettings, loadStoredSeries, resolveViewRange, type ViewName } from "./dashboard";
import { generateDemoSeries } from "./demo";
import { publicSettings } from "./settings";
import { runSync } from "./sync";

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_PASSWORD?: string;
  CONSO_TOKEN?: string;
  PRM?: string;
  CONSO_API_BASE?: string;
};

async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function putSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

async function sessionSecret(env: Env): Promise<string> {
  if (env.ACCESS_PASSWORD) return `access:${env.ACCESS_PASSWORD}`;
  const stored = await getSetting(env.DB, "session_secret");
  if (stored) return stored;
  const generated = crypto.randomUUID() + crypto.randomUUID();
  await putSetting(env.DB, "session_secret", generated);
  return generated;
}

async function passwordConfigured(env: Env): Promise<boolean> {
  if (env.ACCESS_PASSWORD) return true;
  return Boolean(await getSetting(env.DB, "access_password_hash"));
}

async function checkPassword(env: Env, password: string): Promise<boolean> {
  if (env.ACCESS_PASSWORD) return password === env.ACCESS_PASSWORD;
  const hash = await getSetting(env.DB, "access_password_hash");
  if (!hash) return false;
  return verifySecret(password, hash);
}

export async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const secret = await sessionSecret(env);
  if (await sessionValid(request, secret)) return true;
  const bearer = bearerToken(request);
  if (!bearer) return false;
  return checkPassword(env, bearer);
}

function parseView(value: string | null): ViewName {
  if (value === "week" || value === "month" || value === "year" || value === "day") return value;
  return "day";
}

async function dashboardPayload(env: Env, url: URL, demo: boolean) {
  const view = parseView(url.searchParams.get("view"));
  const anchor = url.searchParams.get("date") || addDays(parisToday(), -1);
  const settings = demo
    ? {
        prm: "",
        tariff: "hphc" as const,
        prices: {
          kind: "hphc" as const,
          subscriptionEurMonth: 15.48,
          hp: 0.2065,
          hc: 0.1579,
        },
        offPeak: { startHour: 0, endHour: 8 },
        subscribedKva: 9,
        latitude: 48.8566,
        longitude: 2.3522,
        locationLabel: "Paris (démo)",
        setupComplete: true,
      }
    : await loadSettings(env.DB);

  const range = resolveViewRange(view, anchor);
  const spanDays = Math.max(
    1,
    Math.round(
      (Date.parse(`${range.endExclusive}T00:00:00Z`) - Date.parse(`${range.start}T00:00:00Z`)) / 86_400_000,
    ),
  );
  const prevStart = addDays(range.start, -spanDays);
  const monthStart = startOfMonth(parisToday());
  const loadFrom = [prevStart, monthStart, range.start].sort()[0];
  const series = demo
    ? generateDemoSeries(loadFrom, addDays(parisToday(), 1))
    : await loadStoredSeries(env.DB, loadFrom, addDays(parisToday(), 1));

  const sync = demo
    ? { last_sync_at: null, last_status: "demo", last_detail: "Données fictives générées localement" }
    : await env.DB.prepare("SELECT last_sync_at, last_status, last_detail FROM sync_state WHERE id = 1").first<{
        last_sync_at: string | null;
        last_status: string | null;
        last_detail: string | null;
      }>();

  return buildDashboard({ view, anchor, settings, series, demo, sync });
}

function csvEscape(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  if (/[",\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/health") {
    return json({ ok: true, name: "linkwatt" });
  }

  if (path === "/api/demo/dashboard" && request.method === "GET") {
    return json(await dashboardPayload(env, url, true));
  }

  if (path === "/api/session" && request.method === "GET") {
    const configured = await passwordConfigured(env);
    const authed = configured ? await isAuthorized(request, env) : false;
    const settings = await loadSettings(env.DB);
    return json({
      passwordConfigured: configured,
      authenticated: authed,
      setupComplete: settings.setupComplete,
    });
  }

  if (path === "/api/login" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { password?: string };
    if (!body.password || !(await checkPassword(env, body.password))) {
      return json({ error: "Mot de passe incorrect" }, 401);
    }
    const cookie = await createSessionCookie(await sessionSecret(env), url.protocol === "https:");
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  if (path === "/api/logout" && request.method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(url.protocol === "https:") });
  }

  if (path === "/api/setup" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const configured = await passwordConfigured(env);
    if (configured && !(await isAuthorized(request, env))) {
      return json({ error: "Authentification requise" }, 401);
    }
    if (!configured) {
      const password = String(body.password ?? "");
      if (password.length < 8) return json({ error: "Choisissez un mot de passe d'au moins 8 caractères" }, 400);
      await putSetting(env.DB, "access_password_hash", await hashSecret(password));
    }

    const prm = String(body.prm ?? "").trim();
    if (prm && !/^\d{14}$/.test(prm)) return json({ error: "Le PRM doit contenir 14 chiffres" }, 400);
    if (prm) await putSetting(env.DB, "prm", prm);
    if (typeof body.token === "string" && body.token.trim()) {
      await putSetting(env.DB, "conso_token", body.token.trim());
    }

    const fields: Record<string, string> = {
      tariff: String(body.tariff ?? "hphc"),
      subscription_eur_month: String(body.subscriptionEurMonth ?? "0"),
      price_base: String(body.priceBase ?? "0"),
      price_hp: String(body.priceHp ?? "0"),
      price_hc: String(body.priceHc ?? "0"),
      price_tempo_blue_hp: String(body.tempoBlueHp ?? "0"),
      price_tempo_blue_hc: String(body.tempoBlueHc ?? "0"),
      price_tempo_white_hp: String(body.tempoWhiteHp ?? "0"),
      price_tempo_white_hc: String(body.tempoWhiteHc ?? "0"),
      price_tempo_red_hp: String(body.tempoRedHp ?? "0"),
      price_tempo_red_hc: String(body.tempoRedHc ?? "0"),
      offpeak_start: String(body.offPeakStart ?? "0"),
      offpeak_end: String(body.offPeakEnd ?? "8"),
      subscribed_kva: String(body.subscribedKva ?? "15"),
      latitude: body.latitude === undefined || body.latitude === "" ? "" : String(body.latitude),
      longitude: body.longitude === undefined || body.longitude === "" ? "" : String(body.longitude),
      location_label: String(body.locationLabel ?? ""),
      setup_complete: "1",
    };
    for (const [key, value] of Object.entries(fields)) {
      await putSetting(env.DB, key, value);
    }

    const cookie = await createSessionCookie(await sessionSecret(env), url.protocol === "https:");
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  const needsAuth = path.startsWith("/api/") && path !== "/api/health" && !path.startsWith("/api/demo/");
  if (needsAuth && !(await isAuthorized(request, env))) {
    return json({ error: "Authentification requise" }, 401);
  }

  if (path === "/api/settings" && request.method === "GET") {
    const settings = await loadSettings(env.DB);
    const token = env.CONSO_TOKEN || (await getSetting(env.DB, "conso_token"));
    return json(
      publicSettings(settings, {
        hasToken: Boolean(token),
        hasPassword: await passwordConfigured(env),
      }),
    );
  }

  if (path === "/api/dashboard" && request.method === "GET") {
    return json(await dashboardPayload(env, url, false));
  }

  if (path === "/api/sync" && request.method === "POST") {
    const urlMode = url.searchParams.get("mode") === "backfill" ? "backfill" : "recent";
    const result = await runSync(env, urlMode);
    return json(result, result.ok ? 200 : 502);
  }

  if (path === "/api/export.csv" && request.method === "GET") {
    const start = url.searchParams.get("from") || addDays(parisToday(), -30);
    const end = url.searchParams.get("to") || parisToday();
    const daily = await env.DB.prepare("SELECT date, wh FROM daily WHERE date >= ? AND date < ? ORDER BY date")
      .bind(start, end)
      .all<{ date: string; wh: number }>();
    const lines = ["date,wh,kwh"];
    for (const row of daily.results ?? []) {
      lines.push([csvEscape(row.date), csvEscape(row.wh), csvEscape((row.wh / 1000).toFixed(3))].join(","));
    }
    return new Response(lines.join("\n"), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="linkwatt-${start}-${end}.csv"`,
        "cache-control": "no-store",
      },
    });
  }

  if (path === "/api/daily" && request.method === "GET") {
    const start = url.searchParams.get("from") || startOfMonth(parisToday());
    const end = url.searchParams.get("to") || parisToday();
    const daily = await env.DB.prepare("SELECT date, wh FROM daily WHERE date >= ? AND date < ? ORDER BY date")
      .bind(start, end)
      .all();
    return json({ from: start, to: end, points: daily.results ?? [] });
  }

  if (path === "/api/load-curve" && request.method === "GET") {
    const start = url.searchParams.get("from") || addDays(parisToday(), -1);
    const end = url.searchParams.get("to") || parisToday();
    const curve = await env.DB.prepare("SELECT ts, watts, step FROM load_point WHERE ts >= ? AND ts < ? ORDER BY ts")
      .bind(`${start} 00:00:00`, `${end} 00:00:00`)
      .all();
    return json({ from: start, to: end, points: curve.results ?? [] });
  }

  return json({ error: "Route inconnue" }, 404);
}
