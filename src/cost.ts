import { parseEnedisStamp } from "./dates";
import { intervalStart, isOffPeakHour, type OffPeakWindow } from "./aggregate";
import { energyWh, type LoadPoint } from "./parse";

export type TariffKind = "base" | "hphc" | "tempo";
export type TempoColor = "blue" | "white" | "red";

export type TariffPrices = {
  kind: TariffKind;
  subscriptionEurMonth: number;
  base?: number;
  hp?: number;
  hc?: number;
  tempo?: {
    blueHp: number;
    blueHc: number;
    whiteHp: number;
    whiteHc: number;
    redHp: number;
    redHc: number;
  };
};

export type CostBreakdown = {
  energyEur: number;
  subscriptionEur: number;
  totalEur: number;
  byBucket: Record<string, { wh: number; eur: number }>;
};

export function tempoDayDate(intervalStartStamp: string): string {
  const start = parseEnedisStamp(intervalStartStamp);
  // Tempo days run from 06:00 to 06:00 the next morning.
  if (start.hour < 6) {
    const [y, m, d] = start.date.split("-").map(Number);
    const prev = new Date(Date.UTC(y, m - 1, d - 1));
    const yy = prev.getUTCFullYear();
    const mm = String(prev.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(prev.getUTCDate()).padStart(2, "0");
    return `${yy}-${mm}-${dd}`;
  }
  return start.date;
}

function priceFor(
  prices: TariffPrices,
  offPeak: boolean,
  color: TempoColor | null,
): { bucket: string; eurPerKwh: number } {
  if (prices.kind === "base") {
    return { bucket: "base", eurPerKwh: prices.base ?? 0 };
  }
  if (prices.kind === "hphc") {
    return offPeak
      ? { bucket: "hc", eurPerKwh: prices.hc ?? 0 }
      : { bucket: "hp", eurPerKwh: prices.hp ?? 0 };
  }
  const tempo = prices.tempo;
  const resolved: TempoColor = color ?? "blue";
  if (resolved === "red") {
    return offPeak
      ? { bucket: "redHc", eurPerKwh: tempo?.redHc ?? 0 }
      : { bucket: "redHp", eurPerKwh: tempo?.redHp ?? 0 };
  }
  if (resolved === "white") {
    return offPeak
      ? { bucket: "whiteHc", eurPerKwh: tempo?.whiteHc ?? 0 }
      : { bucket: "whiteHp", eurPerKwh: tempo?.whiteHp ?? 0 };
  }
  return offPeak
    ? { bucket: "blueHc", eurPerKwh: tempo?.blueHc ?? 0 }
    : { bucket: "blueHp", eurPerKwh: tempo?.blueHp ?? 0 };
}

export function estimateCost(
  points: LoadPoint[],
  prices: TariffPrices,
  window: OffPeakWindow,
  tempoByDate: Map<string, TempoColor>,
  dayCount: number,
): CostBreakdown {
  const byBucket: Record<string, { wh: number; eur: number }> = {};
  let energyEur = 0;
  for (const point of points) {
    const startStamp = intervalStart(point);
    const start = parseEnedisStamp(startStamp);
    const offPeak = isOffPeakHour(start.hour, window);
    const colorDate = prices.kind === "tempo" ? tempoDayDate(startStamp) : start.date;
    const color = tempoByDate.get(colorDate) ?? null;
    const { bucket, eurPerKwh } = priceFor(prices, offPeak, color);
    const wh = energyWh(point);
    const eur = (wh / 1000) * eurPerKwh;
    energyEur += eur;
    const current = byBucket[bucket] ?? { wh: 0, eur: 0 };
    current.wh += wh;
    current.eur += eur;
    byBucket[bucket] = current;
  }
  const subscriptionEur = (prices.subscriptionEurMonth / 30) * dayCount;
  return {
    energyEur,
    subscriptionEur,
    totalEur: energyEur + subscriptionEur,
    byBucket,
  };
}

export function forecastMonth(opts: {
  spentEur: number;
  observedDays: number;
  daysInMonth: number;
  subscriptionEurMonth: number;
}): { projectedEur: number; remainingDays: number; dailyEnergyEur: number } {
  const remainingDays = Math.max(0, opts.daysInMonth - opts.observedDays);
  const subscriptionSoFar = (opts.subscriptionEurMonth / 30) * opts.observedDays;
  const energySoFar = Math.max(0, opts.spentEur - subscriptionSoFar);
  const dailyEnergyEur = opts.observedDays === 0 ? 0 : energySoFar / opts.observedDays;
  const projectedEnergy = dailyEnergyEur * opts.daysInMonth;
  const projectedSubscription = (opts.subscriptionEurMonth / 30) * opts.daysInMonth;
  return {
    projectedEur: projectedEnergy + projectedSubscription,
    remainingDays,
    dailyEnergyEur,
  };
}

export type Recommendation = { id: string; title: string; detail: string };

export function recommendations(input: {
  tariff: TariffKind;
  hpShare: number | null;
  nightBaseloadW: number | null;
  peakRatio: number | null;
  heatingShare: number | null;
}): Recommendation[] {
  const out: Recommendation[] = [];
  if ((input.tariff === "hphc" || input.tariff === "tempo") && input.hpShare !== null && input.hpShare > 0.62) {
    out.push({
      id: "shift-offpeak",
      title: "Décaler une partie des usages en heures creuses",
      detail:
        "Plus de 60 % de l'énergie part en heures pleines. Lave-linge, lave-vaisselle et chauffe-eau gagnent à tourner pendant la plage creuse configurée.",
    });
  }
  if (input.nightBaseloadW !== null && input.nightBaseloadW > 250) {
    out.push({
      id: "baseload",
      title: "Veille nocturne élevée",
      detail: `La puissance moyenne entre 2 h et 5 h est d'environ ${Math.round(input.nightBaseloadW)} W. Un appareil en veille, un ballon ou un chauffage d'appoint peut expliquer ce talon.`,
    });
  }
  if (input.peakRatio !== null && input.peakRatio < 0.55) {
    out.push({
      id: "lower-power",
      title: "Puissance souscrite peut-être trop haute",
      detail:
        "Le pic observé reste nettement sous la puissance souscrite. Baisser d'un palier peut réduire l'abonnement, après vérification des pics d'hiver.",
    });
  }
  if (input.peakRatio !== null && input.peakRatio > 0.95) {
    out.push({
      id: "near-limit",
      title: "Pic proche de la puissance souscrite",
      detail:
        "La puissance maximale atteinte frôle le palier souscrit. Éviter de cumuler les gros appareils, ou envisager le palier supérieur si les coupures se répètent.",
    });
  }
  if (input.heatingShare !== null && input.heatingShare > 0.35) {
    out.push({
      id: "heating",
      title: "Part chauffage significative",
      detail:
        "La corrélation avec la température extérieure suggère qu'une part importante de la consommation suit le chauffage. Un degré de moins ou une meilleure programmation se voit vite sur la facture.",
    });
  }
  if (out.length === 0) {
    out.push({
      id: "ok",
      title: "Profil stable",
      detail: "Pas d'alerte simple sur la période affichée. Continuez à comparer avec la période précédente.",
    });
  }
  return out;
}
