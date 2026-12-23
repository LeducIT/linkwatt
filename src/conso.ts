import { addDays, daysBetween } from "./dates";
import { parseDailyConsumption, parseLoadCurve, parseMaxPower, type DailyPoint, type LoadPoint, type MaxPowerPoint } from "./parse";

export type ConsoType =
  | "consommation_quotidienne"
  | "courbe_de_charge_consommation"
  | "puissance_conso_max_quotidienne";

export class ConsoError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const USER_AGENT = "Linkwatt/1.0 (https://github.com/LeducIT/linkwatt)";

export async function fetchConso(
  base: string,
  token: string,
  prm: string,
  type: ConsoType,
  dateDebut: string,
  dateFin: string,
): Promise<unknown> {
  if (!/^\d{14}$/.test(prm)) {
    throw new ConsoError("Le PRM doit contenir 14 chiffres", 400);
  }
  if (dateDebut >= dateFin) {
    throw new ConsoError("dateDebut doit précéder dateFin", 400);
  }
  if (type === "courbe_de_charge_consommation" && daysBetween(dateDebut, dateFin) > 7) {
    throw new ConsoError("La courbe de charge est limitée à 7 jours par appel", 400);
  }

  const url = new URL(`/api/${type}`, base);
  url.searchParams.set("pointId", prm);
  url.searchParams.set("dateDebut", dateDebut);
  url.searchParams.set("dateFin", dateFin);

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
  });

  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep text
  }

  if (!response.ok) {
    const message =
      typeof body === "object" && body && "message" in body
        ? String((body as { message: unknown }).message)
        : `Conso API HTTP ${response.status}`;
    throw new ConsoError(message, response.status);
  }
  return body;
}

export async function fetchDaily(
  base: string,
  token: string,
  prm: string,
  start: string,
  endExclusive: string,
): Promise<DailyPoint[]> {
  const payload = await fetchConso(base, token, prm, "consommation_quotidienne", start, endExclusive);
  return parseDailyConsumption(payload);
}

export async function fetchMaxPower(
  base: string,
  token: string,
  prm: string,
  start: string,
  endExclusive: string,
): Promise<MaxPowerPoint[]> {
  const payload = await fetchConso(base, token, prm, "puissance_conso_max_quotidienne", start, endExclusive);
  return parseMaxPower(payload);
}

export async function fetchLoadCurve(
  base: string,
  token: string,
  prm: string,
  start: string,
  endExclusive: string,
): Promise<LoadPoint[]> {
  const out: LoadPoint[] = [];
  let cursor = start;
  while (cursor < endExclusive) {
    const next = addDays(cursor, 7) < endExclusive ? addDays(cursor, 7) : endExclusive;
    const payload = await fetchConso(base, token, prm, "courbe_de_charge_consommation", cursor, next);
    out.push(...parseLoadCurve(payload));
    cursor = next;
  }
  return out;
}

export async function fetchWeather(
  latitude: number,
  longitude: number,
  start: string,
  endInclusive: string,
): Promise<{ date: string; tmean: number | null; tmin: number | null; tmax: number | null }[]> {
  const url = new URL("https://archive-api.open-meteo.com/v1/archive");
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("start_date", start);
  url.searchParams.set("end_date", endInclusive);
  url.searchParams.set("daily", "temperature_2m_mean,temperature_2m_min,temperature_2m_max");
  url.searchParams.set("timezone", "Europe/Paris");
  const response = await fetch(url);
  if (!response.ok) return [];
  const body = (await response.json()) as {
    daily?: {
      time?: string[];
      temperature_2m_mean?: (number | null)[];
      temperature_2m_min?: (number | null)[];
      temperature_2m_max?: (number | null)[];
    };
  };
  const days = body.daily?.time ?? [];
  return days.map((date, i) => ({
    date,
    tmean: body.daily?.temperature_2m_mean?.[i] ?? null,
    tmin: body.daily?.temperature_2m_min?.[i] ?? null,
    tmax: body.daily?.temperature_2m_max?.[i] ?? null,
  }));
}

export async function fetchTempoRange(
  start: string,
  endExclusive: string,
): Promise<{ date: string; color: "blue" | "white" | "red" }[]> {
  const url = new URL("https://www.api-couleur-tempo.fr/api/joursTempo");
  url.searchParams.set("dateJour[after]", start);
  url.searchParams.set("dateJour[before]", endExclusive);
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) return [];
  const body = (await response.json()) as
    | { dateJour?: string; libCouleur?: string; codeJour?: number }[]
    | { "hydra:member"?: { dateJour?: string; libCouleur?: string; codeJour?: number }[] };
  const rows = Array.isArray(body) ? body : (body["hydra:member"] ?? []);
  const out: { date: string; color: "blue" | "white" | "red" }[] = [];
  for (const row of rows) {
    if (!row.dateJour) continue;
    const color = tempoColor(row.libCouleur, row.codeJour);
    if (color) out.push({ date: row.dateJour.slice(0, 10), color });
  }
  return out;
}

function tempoColor(label: string | undefined, code: number | undefined): "blue" | "white" | "red" | null {
  const text = (label ?? "").toLowerCase();
  if (text.includes("bleu") || code === 1) return "blue";
  if (text.includes("blanc") || code === 2) return "white";
  if (text.includes("rouge") || code === 3) return "red";
  return null;
}
