/**
 * Calendar days of the Customer Hub: Eastern Time, the clock the hub shows.
 * A day is a string, YYYY-MM-DD. No imports — the browser uses these too.
 */
export const HUB_TIME_ZONE = "America/New_York";

const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: HUB_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });

function etParts(d: Date): { day: string; hour: number } {
  const p: Record<string, string> = {};
  for (const part of ET_PARTS.formatToParts(d)) p[part.type] = part.value;
  return { day: `${p.year.padStart(4, "0")}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/** The Eastern calendar day of an instant. */
export function etDay(d: Date): string {
  return etParts(d).day;
}

export function shiftDay(day: string, n: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

/** The instant an Eastern calendar day begins (04:00 or 05:00 UTC). */
export function etDayStart(day: string): Date {
  for (const h of [4, 5]) {
    const t = new Date(`${day}T0${h}:00:00Z`);
    const p = etParts(t);
    if (p.day === day && p.hour === 0) return t;
  }
  return new Date(`${day}T05:00:00Z`);
}

export function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const messageDate = (row: { receivedAt: Date | null; createdAt: Date }): Date => row.receivedAt ?? row.createdAt;

/** Mirrors messageDate in the database, including old rows without a mail timestamp. */
export function messageDateWhere(gte: Date, lt: Date) {
  return { OR: [{ receivedAt: { gte, lt } }, { receivedAt: null, createdAt: { gte, lt } }] };
}

/** Days between two days, both included. */
export function daySpan(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}
