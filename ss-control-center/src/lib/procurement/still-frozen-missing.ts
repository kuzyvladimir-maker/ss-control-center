import type { StillFrozenOpenOrder } from "@/lib/still-frozen/order";
import { isStillFrozenServiceLine, parseStillFrozenVariantPack } from "./still-frozen";

/**
 * A paid Still Frozen order that Shopify has but Veeqo never imported.
 * Procurement normally reads only Veeqo, so such an order would silently
 * never be bought (Still Frozen #1005, 2026-11-30). It is shown read-only:
 * "Bought" writes to Veeqo notes, which do not exist for this order yet.
 */
export interface MissingInVeeqoOrder {
  orderNumber: string;
  shopifyOrderId: string;
  createdAt: string | null;
  shipDate: string | null;
  items: Array<{ title: string; variantTitle: string; sku: string; buy: number; quantity: number; packLabel: string | null }>;
}

// Veeqo normally imports a Shopify order within minutes; give it this long
// before calling the order missing.
const IMPORT_GRACE_MS = 30 * 60_000;

/** Paid, unfulfilled Shopify orders older than the import grace. */
export function missingImportCandidates(orders: StillFrozenOpenOrder[], now: Date): StillFrozenOpenOrder[] {
  return orders.filter(o =>
    !o.details.cancelled &&
    o.displayFinancialStatus === "PAID" &&
    o.displayFulfillmentStatus === "UNFULFILLED" &&
    o.createdAt !== null &&
    now.getTime() - Date.parse(o.createdAt) >= IMPORT_GRACE_MS);
}

export function toMissingInVeeqo(order: StillFrozenOpenOrder): MissingInVeeqoOrder {
  return {
    orderNumber: order.name,
    shopifyOrderId: order.legacyResourceId,
    createdAt: order.createdAt,
    shipDate: order.details.shipDate,
    items: order.lines
      .filter(line => !isStillFrozenServiceLine(line))
      .map(line => {
        const pack = parseStillFrozenVariantPack(line.variantTitle);
        return {
          title: line.title,
          variantTitle: line.variantTitle,
          sku: line.sku,
          quantity: line.quantity,
          packLabel: pack?.label ?? null,
          buy: line.quantity * (pack?.size ?? 1),
        };
      }),
  };
}

/** True when a Veeqo order (any status) is this Still Frozen order. */
export function veeqoHasOrder(veeqoOrders: unknown[], orderNumber: string): boolean {
  return veeqoOrders.some(raw => {
    const o = (raw ?? {}) as { number?: unknown; channel?: { id?: unknown }; channel_id?: unknown };
    return String(o.channel?.id ?? o.channel_id ?? "") === "1212612" && String(o.number ?? "").trim() === orderNumber;
  });
}
