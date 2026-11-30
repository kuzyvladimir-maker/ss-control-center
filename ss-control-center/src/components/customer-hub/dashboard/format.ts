/** How the Dashboard and the History write numbers and dates. Browser-safe. */
import { HUB_TIME_ZONE } from "@/lib/customer-hub/hub-days";

const WHOLE = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const CENTS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Estimates are written in whole dollars. */
export const dollars = (n: number): string => WHOLE.format(Math.round(n));
/** Order totals are exact. */
export const dollarsExact = (n: number): string => CENTS.format(n);

export const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** 2.3 h · 24 h · 4.2 d — a wait, short enough to read at a glance. */
export function hoursLabel(h: number, precise = false): string {
  if (h < 1) return `${h === 0 ? 0 : Math.max(1, Math.round(h * 60))} min`;
  if (h < 10 || (precise && h < 96)) return `${(Math.round(h * 10) / 10).toString()} h`;
  if (h < 96) return `${Math.round(h)} h`;
  return `${(Math.round((h / 24) * 10) / 10).toString()} d`;
}

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const DAY_LONG = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const DAY_YEAR = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const asDate = (day: string) => new Date(`${day}T12:00:00Z`);

/** "2026-11-29" → "Nov 29". */
export const dayLabel = (day: string): string => DAY.format(asDate(day));
export const dayLabelLong = (day: string): string => DAY_LONG.format(asDate(day));
export const dayLabelYear = (day: string): string => DAY_YEAR.format(asDate(day));
/** "Oct 1 – 30", "Oct 31 – Nov 29", or one day. */
export function rangeLabel(from: string, to: string): string {
  if (from === to) return dayLabel(from);
  return from.slice(0, 7) === to.slice(0, 7) ? `${dayLabel(from)} – ${Number(to.slice(8))}` : `${dayLabel(from)} – ${dayLabel(to)}`;
}

const ET_DATE = new Intl.DateTimeFormat("en-US", { timeZone: HUB_TIME_ZONE, month: "short", day: "numeric" });
const ET_TIME = new Intl.DateTimeFormat("en-US", { timeZone: HUB_TIME_ZONE, hour: "numeric", minute: "2-digit" });

/** An instant as the hub shows it: Eastern date and time. */
export function etDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : ET_DATE.format(d);
}
export function etTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : ET_TIME.format(d);
}
