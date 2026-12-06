import { utcToPacificYMD } from "./dates";
import { ownShipBy } from "./own-deadline";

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
  return channel.trim().toLowerCase() === "tiktok";
}

/** Pick the raw Ship-By timestamp consistently across Shipping, Fulfillment, and Procurement.
 *  TikTok stores its real `rts_sla_time` Ship-By SLA in `due_date` (Veeqo ignores
 *  `dispatch_date` on custom_integration), so TikTok never prefers Veeqo's internal
 *  `expected_dispatch_date` or `deliver_by` over `due_date`. */
export function pickVeeqoShipByRaw(order: VeeqoDates, channel: string): string | null {
  if (isAmazonShippingChannel(channel)) {
    return order.dispatch_date ?? null;
  }
  if (isTikTokShippingChannel(channel)) {
    return order.dispatch_date ?? order.due_date ?? null;
  }
  return order.dispatch_date ?? order.due_date ?? null;
}

export function pickProcurementShipBy(order: VeeqoDates, channel: string): string | null {
  if (isTikTokShippingChannel(channel)) {
    return order.dispatch_date ?? order.due_date ?? null;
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
  const raw = pickVeeqoShipByRaw(order, channel);
  if (raw && Number.isFinite(new Date(raw).getTime())) {
    return { shipBy: utcToPacificYMD(raw), estimated: false };
  }
  // Amazon's Veeqo due_date is Deliver by. Without a ship date we cannot
  // call the order overdue just because an internal estimate has passed.
  const shipBy = isAmazon ? null : ownShipBy(order.created_at);
  return { shipBy, estimated: shipBy !== null };
}
