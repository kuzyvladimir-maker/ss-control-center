/**
 * Our own ship-by deadline for TikTok Shop, Shopify (NAN Health), and Still Frozen
 * (when no customer-scheduled ship date exists).
 *
 * Owner's rule (updated 2026-12-07):
 * - TikTok / Shopify (NAN Health) / Still Frozen: 1 US business day from
 *   order placement/payment (skipping weekends and US federal public/bank holidays).
 * - Other channels without a marketplace ship-by (e.g. Walmart/eBay fallback):
 *   unchanged legacy +2 calendar days from placement (2026-10-21).
 */

import Holidays from "date-holidays";
import { utcToPacificYMD } from "./dates";

const usHolidays = new Holidays("US");

/** US business days from placement/payment to our ship-by deadline (TikTok / Shopify / Still Frozen). */
export const OWN_SHIP_BY_BUSINESS_DAYS = 1;
/** Legacy +2 calendar-day fallback for non-target channels (Walmart / eBay / other). */
export const LEGACY_FALLBACK_SHIP_BY_DAYS = 2;
/** Backwards-compatible alias for the active own-channel policy. */
export const OWN_SHIP_BY_DAYS = OWN_SHIP_BY_BUSINESS_DAYS;

export type ShipByBucket = "overdue" | "today" | "tomorrow" | "dayafter" | "later";

/** Add calendar days to a YYYY-MM-DD string (no time-zone drift). */
export function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** True when a YYYY-MM-DD date is a US business day (not Sat/Sun or federal public/bank holiday). */
export function isUsBusinessDayYmd(ymd: string): boolean {
  const d = new Date(`${ymd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const h = usHolidays.isHoliday(d);
  if (h && Array.isArray(h)) {
    return !h.some((x) => x.type === "public" || x.type === "bank");
  }
  return true;
}

/**
 * Advance a YYYY-MM-DD date by `businessDays` US business days (UTC-safe).
 * Example (businessDays = 1):
 * - Mon -> Tue
 * - Fri -> Mon
 * - Sat / Sun -> Mon (first business day after weekend payment)
 * - Wed before Thanksgiving -> Fri (skips federal holiday)
 */
export function addBusinessDaysYmd(ymd: string, businessDays: number): string {
  let cursor = ymd;
  let remaining = Math.max(0, Math.floor(businessDays));
  while (remaining > 0) {
    cursor = addDaysYmd(cursor, 1);
    if (isUsBusinessDayYmd(cursor)) {
      remaining -= 1;
    }
  }
  return cursor;
}

/**
 * Our 1-business-day ship-by for an order placed/paid at `placedAt` (Veeqo
 * `created_at` or Shopify `createdAt`), anchored in Pacific like every other
 * shipping date. Returns null when the placement date is missing or unreadable.
 */
export function ownShipBy(
  placedAt: string | number | Date | null | undefined,
): string | null {
  if (placedAt == null || placedAt === "") return null;
  const d = new Date(placedAt);
  if (Number.isNaN(d.getTime())) return null;
  return addBusinessDaysYmd(utcToPacificYMD(d), OWN_SHIP_BY_BUSINESS_DAYS);
}

/**
 * Legacy +2 calendar-day fallback used ONLY for non-target channels (Walmart /
 * eBay / other) when the marketplace omitted a ship-by date.
 */
export function fallbackCalendarShipBy(
  placedAt: string | number | Date | null | undefined,
): string | null {
  if (placedAt == null || placedAt === "") return null;
  const d = new Date(placedAt);
  if (Number.isNaN(d.getTime())) return null;
  return addDaysYmd(utcToPacificYMD(d), LEGACY_FALLBACK_SHIP_BY_DAYS);
}

/** Bucket a YYYY-MM-DD deadline relative to today's YYYY-MM-DD. */
export function bucketForYmd(ymd: string, todayYmd: string): ShipByBucket {
  const diffDays = Math.round(
    (new Date(`${ymd}T00:00:00Z`).getTime() -
      new Date(`${todayYmd}T00:00:00Z`).getTime()) /
      86_400_000,
  );
  if (diffDays < 0) return "overdue";
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "tomorrow";
  if (diffDays === 2) return "dayafter";
  return "later";
}
