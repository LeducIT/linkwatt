const PARIS = "Europe/Paris";

export function parisParts(at: Date = new Date()): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  date: string;
} {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: PARIS,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  return {
    year,
    month,
    day,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

export function parisToday(at: Date = new Date()): string {
  return parisParts(at).date;
}

export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const utc = Date.UTC(y, m - 1, d + days);
  const dt = new Date(utc);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function compareDates(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function daysBetween(start: string, endExclusive: string): number {
  const [ys, ms, ds] = start.split("-").map(Number);
  const [ye, me, de] = endExclusive.split("-").map(Number);
  const a = Date.UTC(ys, ms - 1, ds);
  const b = Date.UTC(ye, me - 1, de);
  return Math.round((b - a) / 86_400_000);
}

export function eachDate(start: string, endExclusive: string): string[] {
  const out: string[] = [];
  let cursor = start;
  while (cursor < endExclusive) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

export function startOfWeek(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const weekday = utc.getUTCDay(); // 0 Sunday
  const offset = weekday === 0 ? 6 : weekday - 1;
  return addDays(isoDate, -offset);
}

export function startOfMonth(isoDate: string): string {
  return `${isoDate.slice(0, 7)}-01`;
}

export function startOfYear(isoDate: string): string {
  return `${isoDate.slice(0, 4)}-01-01`;
}

export function addMonths(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, 1));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const last = new Date(Date.UTC(yy, dt.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(d, last);
  return `${yy}-${mm}-${String(day).padStart(2, "0")}`;
}

export function daysInMonth(isoDate: string): number {
  const [y, m] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Parse Enedis local timestamps: `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`. */
export function parseEnedisStamp(stamp: string): { date: string; hour: number; minute: number; second: number } {
  const date = stamp.slice(0, 10);
  if (stamp.length < 13) {
    return { date, hour: 0, minute: 0, second: 0 };
  }
  return {
    date,
    hour: Number(stamp.slice(11, 13)),
    minute: Number(stamp.slice(14, 16)),
    second: Number(stamp.slice(17, 19) || "0"),
  };
}

export function shiftStampMinutes(stamp: string, deltaMinutes: number): string {
  const { date, hour, minute, second } = parseEnedisStamp(stamp);
  let total = hour * 60 + minute + deltaMinutes;
  let day = date;
  while (total < 0) {
    total += 24 * 60;
    day = addDays(day, -1);
  }
  while (total >= 24 * 60) {
    total -= 24 * 60;
    day = addDays(day, 1);
  }
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  const ss = String(second).padStart(2, "0");
  return `${day} ${hh}:${mm}:${ss}`;
}

export function stepMinutes(step: string | undefined, fallback = 30): number {
  if (!step) return fallback;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?$/.exec(step);
  if (!match) return fallback;
  return Number(match[1] || 0) * 60 + Number(match[2] || 0) || fallback;
}
