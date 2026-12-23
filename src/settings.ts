import type { TariffKind, TariffPrices, TempoColor } from "./cost";
import type { OffPeakWindow } from "./aggregate";

export type AppSettings = {
  prm: string;
  tariff: TariffKind;
  prices: TariffPrices;
  offPeak: OffPeakWindow;
  subscribedKva: number;
  latitude: number | null;
  longitude: number | null;
  locationLabel: string;
  setupComplete: boolean;
};

export type SettingsRow = { key: string; value: string };

const DEFAULTS: AppSettings = {
  prm: "",
  tariff: "hphc",
  prices: {
    kind: "hphc",
    subscriptionEurMonth: 0,
    hp: 0,
    hc: 0,
    base: 0,
    tempo: {
      blueHp: 0,
      blueHc: 0,
      whiteHp: 0,
      whiteHc: 0,
      redHp: 0,
      redHc: 0,
    },
  },
  offPeak: { startHour: 0, endHour: 8 },
  subscribedKva: 15,
  latitude: null,
  longitude: null,
  locationLabel: "",
  setupComplete: false,
};

export function settingsFromRows(rows: SettingsRow[]): AppSettings {
  const map = new Map(rows.map((row) => [row.key, row.value]));
  const tariff = (map.get("tariff") as TariffKind) || DEFAULTS.tariff;
  const prices: TariffPrices = {
    kind: tariff,
    subscriptionEurMonth: num(map.get("subscription_eur_month"), 0),
    base: num(map.get("price_base"), 0),
    hp: num(map.get("price_hp"), 0),
    hc: num(map.get("price_hc"), 0),
    tempo: {
      blueHp: num(map.get("price_tempo_blue_hp"), 0),
      blueHc: num(map.get("price_tempo_blue_hc"), 0),
      whiteHp: num(map.get("price_tempo_white_hp"), 0),
      whiteHc: num(map.get("price_tempo_white_hc"), 0),
      redHp: num(map.get("price_tempo_red_hp"), 0),
      redHc: num(map.get("price_tempo_red_hc"), 0),
    },
  };
  return {
    prm: map.get("prm") ?? "",
    tariff,
    prices,
    offPeak: {
      startHour: int(map.get("offpeak_start"), 0),
      endHour: int(map.get("offpeak_end"), 8),
    },
    subscribedKva: num(map.get("subscribed_kva"), 15),
    latitude: optionalNum(map.get("latitude")),
    longitude: optionalNum(map.get("longitude")),
    locationLabel: map.get("location_label") ?? "",
    setupComplete: map.get("setup_complete") === "1",
  };
}

export function publicSettings(settings: AppSettings, extras: { hasToken: boolean; hasPassword: boolean }) {
  return {
    prmConfigured: settings.prm.length === 14,
    tariff: settings.tariff,
    prices: settings.prices,
    offPeak: settings.offPeak,
    subscribedKva: settings.subscribedKva,
    latitude: settings.latitude,
    longitude: settings.longitude,
    locationLabel: settings.locationLabel,
    setupComplete: settings.setupComplete,
    hasToken: extras.hasToken,
    hasPassword: extras.hasPassword,
  };
}

export function tempoMap(rows: { date: string; color: string }[]): Map<string, TempoColor> {
  const map = new Map<string, TempoColor>();
  for (const row of rows) {
    if (row.color === "blue" || row.color === "white" || row.color === "red") {
      map.set(row.date, row.color);
    }
  }
  return map;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function int(value: string | undefined, fallback: number): number {
  return Math.round(num(value, fallback));
}

function optionalNum(value: string | undefined): number | null {
  if (value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
