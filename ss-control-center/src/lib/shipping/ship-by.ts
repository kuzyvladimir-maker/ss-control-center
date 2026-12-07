import { utcToPacificYMD } from "./dates";
import { fallbackCalendarShipBy, ownShipBy } from "./own-deadline";

type VeeqoDates = {
  dispatch_date?: string | null;
  expected_dispatch_date?: string | null;
  due_date?: string | null;
  deliver_by?: string | null;
  created_at?: string | null;
};

export function isAmazonShippingChannel(channel: string): boolean {
  return channel === "amazon" || channel === "amazon_marketplace";
}

export function isTikTokShippingChannel(channel: string): boolean {
  const c = channel.trim().toLowerCase();
  return c === "tiktok" || c.includes("tiktok");
}

/** Channels governed by the owner's 1-business-day ship-by policy (2026-12-07):
 *  any TikTok Shop, Shopify (NAN Health), and Still Frozen (when not deferred
 *  by a customer-scheduled delivery date). */
export function isOwnOneDayShipByChannel(channel: string): boolean {
  const c = channel.trim().toLowerCase();
  return (
    isTikTokShippingChannel(c) ||
    c === "shopify" ||
    c === "still-frozen" ||
    c === "still_frozen" ||
    c.includes("still frozen") ||
    c === "nan-health" ||
    c === "nan_health" ||
    c.includes("nan health")
  );
}

function validPacificYmd(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? utcToPacificYMD(d) : null;
}

/** Earliest valid Pacific YMD across a list of candidate timestamps. */
function earliestMarketplaceShipByYmd(candidates: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const raw of candidates) {
    const ymd = validPacificYmd(raw);
    if (ymd && (!best || ymd < best)) {
      best = ymd;
    }
  }
  return best;
}

/** Pick the raw Ship-By timestamp consistently across Shipping, Fulfillment, and Procurement.
 *  TikTok stores its real `rts_sla_time` Ship-By SLA in `due_date` (Veeqo ignores
 *  `dispatch_date` on custom_integration). When both `dispatch_date` and `due_date`
 *  are present on TikTok, choose whichever is earlier so a stricter SLA is never missed. */
export function pickVeeqoShipByRaw(order: VeeqoDates, channel: string): string | null {
  if (isAmazonShippingChannel(channel)) {
    return order.dispatch_date ?? null;
  }
  if (isTikTokShippingChannel(channel)) {
    const dYmd = validPacificYmd(order.dispatch_date);
    const dueYmd = validPacificYmd(order.due_date);
    if (dYmd && dueYmd) {
      return dueYmd < dYmd ? (order.due_date ?? null) : (order.dispatch_date ?? null);
    }
    return dYmd ? (order.dispatch_date ?? null) : dueYmd ? (order.due_date ?? null) : null;
  }
  return order.dispatch_date ?? order.due_date ?? null;
}

export function pickProcurementShipBy(order: VeeqoDates, channel: string): string | null {
  // For TikTok, Shopify (NAN Health), and Still Frozen, always return the exact
  // Pacific-normalized YYYY-MM-DD from resolveShipBy so Procurement, Dashboard,
  // Shipping Labels, and Plan bucket identically without Eastern/Pacific drift
  // or expected_dispatch_date discrepancies.
  if (isOwnOneDayShipByChannel(channel)) {
    return resolveShipBy(order, channel).shipBy;
  }
  return (
    order.dispatch_date ??
    order.expected_dispatch_date ??
    order.due_date ??
    order.deliver_by ??
    null
  );
}

export function resolveShipBy(
  order: VeeqoDates,
  channel: string,
  amazonShipBy?: Date | null,
): { shipBy: string | null; estimated: boolean } {
  const isAmazon = isAmazonShippingChannel(channel);
  if (isAmazon && amazonShipBy && Number.isFinite(amazonShipBy.getTime())) {
    return { shipBy: utcToPacificYMD(amazonShipBy), estimated: false };
  }

  if (isOwnOneDayShipByChannel(channel)) {
    const mkt = isTikTokShippingChannel(channel)
      ? earliestMarketplaceShipByYmd([order.dispatch_date, order.due_date])
      : validPacificYmd(pickVeeqoShipByRaw(order, channel));
    const own = ownShipBy(order.created_at);
    if (own && mkt) {
      return own < mkt
        ? { shipBy: own, estimated: true }
        : { shipBy: mkt, estimated: false };
    }
    if (mkt) return { shipBy: mkt, estimated: false };
    return { shipBy: own, estimated: own !== null };
  }

  const mkt = validPacificYmd(pickVeeqoShipByRaw(order, channel));
  if (mkt) {
    return { shipBy: mkt, estimated: false };
  }
  // Amazon's Veeqo due_date is Deliver by. Without a ship date we cannot
  // call the order overdue just because an internal estimate has passed.
  // Walmart and other channels keep the unchanged +2 calendar-day fallback.
  const shipBy = isAmazon ? null : fallbackCalendarShipBy(order.created_at);
  return { shipBy, estimated: shipBy !== null };
}
