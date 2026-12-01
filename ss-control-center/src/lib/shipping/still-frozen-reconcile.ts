import { bucketForYmd, ownShipBy, type ShipByBucket } from "./own-deadline";
import type { StillFrozenOpenOrder } from "@/lib/still-frozen/order";

export const STILL_FROZEN_STORE_ID = "channel:still-frozen";
export const STILL_FROZEN_ADMIN_BASE = "https://admin.shopify.com/store/a3de02-41/orders";

export function normalizeOrderNumKey(num: string | null | undefined): string {
  return String(num ?? "").trim().replace(/^#+/, "");
}

/**
 * When a Still Frozen order carries an explicit customer-selected `shipDate`
 * (e.g. #1004 scheduled for 2026-12-09), that date — not our +2-day fallback —
 * is its real ship-by deadline and bucket.
 */
export function applyStillFrozenSchedule<
  T extends {
    shipBy: string | null;
    shipByEstimated?: boolean;
    timeBucket: ShipByBucket | null;
    deliverBy: string | null;
    stillFrozen?: { shipDate: string | null; arrivalDate: string | null } | null;
  },
>(order: T, todayYmd: string): T {
  const sfShipDate = order.stillFrozen?.shipDate ?? null;
  const sfArrivalDate = order.stillFrozen?.arrivalDate ?? null;
  if (!sfShipDate && !sfArrivalDate) return order;
  return {
    ...order,
    shipBy: sfShipDate ?? order.shipBy,
    shipByEstimated: sfShipDate ? false : order.shipByEstimated,
    timeBucket: sfShipDate ? bucketForYmd(sfShipDate, todayYmd) : order.timeBucket,
    deliverBy: order.deliverBy ?? sfArrivalDate,
  };
}

export function isStillFrozenDeliveryLine(sku: string, productType: string): boolean {
  if (/^SF-DLV-/i.test(sku.trim())) return true;
  return productType.trim().toLowerCase() === "shipping_delivery_code";
}

export interface MissingStillFrozenDashboardOrder {
  orderId: string;
  orderNumber: string;
  storeId: string;
  storeName: string;
  channel: string;
  channelKind: "still-frozen";
  sourceSystem: "shopify_only";
  shopifyOrderId: string;
  shopifyFinancialStatus: string | null;
  shopifyFulfillmentStatus: string | null;
  shopifyRiskLevel: string | null;
  shipBy: string | null;
  shipByEstimated: boolean;
  timeBucket: ShipByBucket | null;
  deliverBy: string | null;
  state: "need_attention";
  needAttentionReason: "missing_in_veeqo";
  placedVia: null;
  items: Array<{
    sku: string;
    productId: null;
    productTitle: string;
    quantity: number;
    imageUrl: string | null;
    knownType: "Frozen";
    tempClass: "Frozen";
  }>;
  packingSignature: null;
  packingProfileFound: null;
  orderTotal: number;
  customerPaidShipping: number;
  customerShippingService: string | null;
  currency: string;
  customerName: null;
  city: string | null;
  shipToState: string | null;
  shipToZip: null;
  shipToAddress: null;
  customerEmail: null;
  isWalmart: false;
  walmartPurchaseOrderId: null;
  stillFrozen: {
    gift: boolean;
    hidePrices: boolean;
    shipDate: string | null;
    arrivalDate: string | null;
  };
  stillFrozenUnavailable: false;
}

/**
 * Surface real open Still Frozen Shopify orders that Veeqo has not synced yet
 * (e.g. #1005) without duplicating any order already present in Veeqo (#1004).
 */
export function buildMissingStillFrozenOrders(
  openShopifyOrders: StillFrozenOpenOrder[],
  existingStillFrozenOrderNumbers: ReadonlySet<string>,
  todayYmd: string,
): MissingStillFrozenDashboardOrder[] {
  const result: MissingStillFrozenDashboardOrder[] = [];
  for (const sf of openShopifyOrders) {
    const key = normalizeOrderNumKey(sf.name);
    if (!key || existingStillFrozenOrderNumbers.has(key)) continue;

    const scheduledShip = sf.details.shipDate;
    const shipBy = scheduledShip ?? ownShipBy(sf.createdAt);
    const shipByEstimated = !scheduledShip && shipBy != null;
    const timeBucket = shipBy ? bucketForYmd(shipBy, todayYmd) : null;

    const nonDelivery = sf.lines.filter(
      (l) => !isStillFrozenDeliveryLine(l.sku, l.productType),
    );
    const chosenLines = nonDelivery.length > 0 ? nonDelivery : sf.lines;
    const items = chosenLines.map((l) => ({
      sku: l.sku,
      productId: null,
      productTitle: l.variantTitle
        ? `${l.title} — ${l.variantTitle}`
        : l.title || l.sku,
      quantity: l.quantity,
      imageUrl: l.imageUrl,
      knownType: "Frozen" as const,
      tempClass: "Frozen" as const,
    }));

    result.push({
      orderId: `shopify-sf:${sf.legacyResourceId}`,
      orderNumber: sf.name,
      storeId: STILL_FROZEN_STORE_ID,
      storeName: "Still Frozen",
      channel: "Still Frozen",
      channelKind: "still-frozen",
      sourceSystem: "shopify_only",
      shopifyOrderId: sf.legacyResourceId,
      shopifyFinancialStatus: sf.displayFinancialStatus,
      shopifyFulfillmentStatus: sf.displayFulfillmentStatus,
      shopifyRiskLevel: sf.riskLevel,
      shipBy,
      shipByEstimated,
      timeBucket,
      deliverBy: sf.details.arrivalDate ?? null,
      state: "need_attention",
      needAttentionReason: "missing_in_veeqo",
      placedVia: null,
      items,
      packingSignature: null,
      packingProfileFound: null,
      orderTotal: sf.totalPrice,
      customerPaidShipping: sf.shippingPrice,
      customerShippingService: sf.shippingService,
      currency: sf.currencyCode,
      customerName: null,
      city: sf.dest.city,
      shipToState: sf.dest.state,
      shipToZip: null,
      shipToAddress: null,
      customerEmail: null,
      isWalmart: false,
      walmartPurchaseOrderId: null,
      stillFrozen: {
        gift: sf.details.gift,
        hidePrices: sf.details.hidePrices,
        shipDate: sf.details.shipDate,
        arrivalDate: sf.details.arrivalDate,
      },
      stillFrozenUnavailable: false,
    });
  }
  return result;
}

export function recomputeTimeBuckets(
  orders: ReadonlyArray<{ timeBucket: ShipByBucket | null }>,
): Record<ShipByBucket, number> {
  const buckets: Record<ShipByBucket, number> = {
    overdue: 0,
    today: 0,
    tomorrow: 0,
    dayafter: 0,
    later: 0,
  };
  for (const o of orders) {
    if (o.timeBucket) buckets[o.timeBucket]++;
  }
  return buckets;
}
