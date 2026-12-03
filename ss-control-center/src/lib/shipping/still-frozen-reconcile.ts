import { bucketForYmd, ownShipBy, type ShipByBucket } from "./own-deadline";
import type { StillFrozenOpenOrder } from "@/lib/still-frozen/order";

// Same store id as the global store filter (src/lib/store-filter/shopify.ts).
export const STILL_FROZEN_STORE_ID = "still-frozen";
export const STILL_FROZEN_ADMIN_BASE = "https://admin.shopify.com/store/a3de02-41/orders";

export function normalizeOrderNumKey(num: string | null | undefined): string {
  return String(num ?? "").trim().replace(/^#+/, "");
}

/**
 * Order numbers of Still Frozen orders that exist in Veeqo in any non-cancelled
 * status (awaiting_fulfillment, shipped, delivered, on_hold, etc.).
 *
 * Checking only awaiting_fulfillment orders causes an already-shipped Still
 * Frozen order (e.g. #1005 before tracking reaches Shopify) to reappear in the
 * active Shipping queue as a phantom "Awaiting Veeqo sync" card.
 */
export function nonCancelledStillFrozenOrderNumbers(
  veeqoOrders: ReadonlyArray<{ number?: unknown; orderNumber?: unknown; status?: unknown }>,
): Set<string> {
  const out = new Set<string>();
  for (const o of veeqoOrders) {
    const status = String(o.status ?? "").trim().toLowerCase();
    if (status === "cancelled" || status === "canceled") continue;
    const key = normalizeOrderNumKey(String(o.number ?? o.orderNumber ?? ""));
    if (key) out.add(key);
  }
  return out;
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

type CardClass = "Frozen" | "Chilled" | "Dry";

/**
 * Temperature class from a Still Frozen product's canon: the Shopify metafield
 * custom.temp ("frozen", "chilled", …). The catalog holds frozen AND chilled
 * products, so the channel alone never decides. Null when the product has no
 * temp — the line then stays untyped.
 */
export function stillFrozenProductClass(temp: string | null | undefined): CardClass | null {
  const t = String(temp ?? "").toLowerCase();
  if (/chill|refrigerat/.test(t)) return "Chilled";
  if (/frozen/.test(t)) return "Frozen";
  if (/\bdry\b|shelf[- ]stable|pantry|ambient/.test(t)) return "Dry";
  return null;
}

type ClassedItem = { sku: string; knownType: string | null; tempClass?: CardClass | null };

function classFields(c: CardClass): { knownType: "Frozen" | "Dry"; tempClass: CardClass } {
  // knownType keeps its cold-chain vs dry meaning (see temp-class/card-class.ts).
  return { knownType: c === "Dry" ? "Dry" : "Frozen", tempClass: c };
}

/**
 * Fill the class of untagged Still Frozen lines from product evidence only.
 * A Veeqo tag or manual class already on the item always wins. The SF-DLV
 * delivery line (cooler + gel ice) is a service line: it takes the strictest
 * class of the order's real products, and only once all of them are known.
 */
export function applyStillFrozenLineClasses<T extends ClassedItem>(
  items: T[],
  lines: ReadonlyArray<{ sku: string; productType: string; temp?: string }>,
): T[] {
  const typeBySku = new Map(lines.map((l) => [l.sku.trim(), l.productType]));
  const tempBySku = new Map(lines.map((l) => [l.sku.trim(), l.temp ?? ""]));
  const isDelivery = (i: T) => isStillFrozenDeliveryLine(i.sku, typeBySku.get(i.sku.trim()) ?? "");
  const known = (i: T): CardClass | null =>
    i.tempClass ?? (i.knownType === "Frozen" || i.knownType === "Dry" ? i.knownType : null);

  const products = items.map((i) => {
    if (isDelivery(i) || known(i)) return i;
    const c = stillFrozenProductClass(tempBySku.get(i.sku.trim()));
    return c ? { ...i, ...classFields(c) } : i;
  });
  const real = products.filter((i) => !isDelivery(i));
  const realClasses = real.map(known);
  if (real.length === 0 || realClasses.some((c) => c == null)) return products;
  const strictest: CardClass = realClasses.includes("Frozen")
    ? "Frozen"
    : realClasses.includes("Chilled") ? "Chilled" : "Dry";
  return products.map((i) => (isDelivery(i) && !known(i) ? { ...i, ...classFields(strictest) } : i));
}

export function isStillFrozenDeliveryLine(sku: string, productType: string): boolean {
  if (/^SF-DLV-/i.test(sku.trim())) return true;
  const t = productType.trim().toLowerCase();
  return t === "sf delivery code" || t === "shipping_delivery_code";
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
    knownType: "Frozen" | "Dry" | null;
    tempClass: CardClass | null;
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
    if (sf.details.cancelled) continue;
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
    const rawItems = chosenLines.map((l) => ({
      sku: l.sku,
      productId: null,
      productTitle: l.variantTitle
        ? `${l.title} — ${l.variantTitle}`
        : l.title || l.sku,
      quantity: l.quantity,
      imageUrl: l.imageUrl,
      knownType: null as "Frozen" | "Dry" | null,
      tempClass: null as CardClass | null,
    }));
    // Class from each product's canon temp (custom.temp), never from the channel.
    const items = applyStillFrozenLineClasses(rawItems, sf.lines);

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

export interface StoreBreakdownRow {
  storeId: string;
  storeName: string;
  channel: string;
  all: number;
  readyToBuy: number;
  needAttention: number;
  waitingPlaced: number;
  boughtToday: number;
}

export function recomputeStoreBreakdown(
  orders: ReadonlyArray<{
    storeId: string;
    storeName: string;
    channel: string | null;
    state: "bought" | "waiting_placed" | "need_attention" | "ready_to_buy";
  }>,
): StoreBreakdownRow[] {
  const map = new Map<string, StoreBreakdownRow>();
  for (const o of orders) {
    let row = map.get(o.storeId);
    if (!row) {
      row = {
        storeId: o.storeId,
        storeName: o.storeName,
        channel: o.channel || "",
        all: 0,
        readyToBuy: 0,
        needAttention: 0,
        waitingPlaced: 0,
        boughtToday: 0,
      };
      map.set(o.storeId, row);
    }
    row.all++;
    if (o.state === "bought") row.boughtToday++;
    else if (o.state === "waiting_placed") row.waitingPlaced++;
    else if (o.state === "need_attention") row.needAttention++;
    else if (o.state === "ready_to_buy") row.readyToBuy++;
  }
  return [...map.values()].sort((a, b) => a.storeName.localeCompare(b.storeName));
}
