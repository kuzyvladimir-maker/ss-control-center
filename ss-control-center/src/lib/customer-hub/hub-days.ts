/**
 * Calendar days of the Customer Hub: Eastern Time, the clock the hub shows.
 * A day is a string, YYYY-MM-DD. No imports — the browser uses these too.
 */
export const HUB_TIME_ZONE = "America/New_York";

const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: HUB_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });

function etParts(d: Date): { day: string; hour: number } {
  const p: Record<string, string> = {};
  for (const part of ET_PARTS.formatToParts(d)) p[part.type] = part.value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/** The Eastern calendar day of an instant. */
export function etDay(d: Date): string {
  return etParts(d).day;
}

export function shiftDay(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The instant an Eastern calendar day begins (04:00 or 05:00 UTC). */
export function etDayStart(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  for (const h of [4, 5]) {
    const t = new Date(Date.UTC(y, m - 1, d, h));
    const p = etParts(t);
    if (p.day === day && p.hour === 0) return t;
  }
  return new Date(Date.UTC(y, m - 1, d, 5));
}

export const isDay = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

/** Days between two days, both included. */
export function daySpan(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}
