/**
 * Direct, synchronous Amazon SP-API shipment confirmation for merged sibling orders.
 *
 * Why this exists (incident 2026-11-29, merged pair 114-8787171-2671448 +
 * 114-7582210-6415451):
 *   When a merged label is bought through Amazon Buy Shipping via Veeqo,
 *   Amazon automatically confirms the PRIMARY order, while Veeqo tags the
 *   shipment with carrier="Buy Shipping". Forwarding that carrier_id to
 *   Veeqo's `POST /shipments` (`update_remote_order: true`) for sibling orders
 *   returns HTTP 201 locally in Veeqo but NEVER confirms the sibling order in
 *   Amazon Seller Central — leaving it stuck as `Unshipped` while Command
 *   Center showed green "tracking sent ✓".
 *
 * Confirming directly against Amazon SP-API
 * (`POST /orders/v0/orders/{orderId}/shipmentConfirmation`) is synchronous:
 * HTTP 204 means Amazon actually accepted the tracking number, and any error
 * surfaces immediately instead of failing silently.
 */

import { prisma } from "@/lib/prisma";
import { getConfiguredStores } from "@/lib/amazon-sp-api/auth";
import { MARKETPLACE_ID } from "@/lib/amazon-sp-api/client";
import {
  confirmOrderShipment,
  getOrder,
  getOrderItems,
  type AmazonOrder,
  type ConfirmShipmentOrderItem,
} from "@/lib/amazon-sp-api/orders";

export interface NormalizedAmazonCarrier {
  carrierCode: string;
  carrierName?: string;
}

/**
 * Map a Veeqo sub_carrier_id / carrier / service string into an official
 * Amazon SP-API `carrierCode`. Never emits "Buy Shipping".
 */
export function normalizeAmazonCarrier(
  carrier: string | null | undefined,
  service?: string | null | undefined,
): NormalizedAmazonCarrier {
  const combined = `${carrier ?? ""} ${service ?? ""}`.toLowerCase();
  if (/\bfedex\b|fed\s*ex/.test(combined)) return { carrierCode: "FedEx" };
  if (/\bups\b|united\s*parcel/.test(combined)) return { carrierCode: "UPS" };
  if (/\busps\b|postal\s*service|ground\s*advantage|priority\s*mail|first\s*class/.test(combined)) {
    return { carrierCode: "USPS" };
  }
  if (/\bdhl\b/.test(combined)) return { carrierCode: "DHL" };
  if (/\bontrac\b/.test(combined)) return { carrierCode: "OnTrac" };
  if (/\blasers?hip\b/.test(combined)) return { carrierCode: "LaserShip" };
  if (/\bamazon\s*shipping\b/.test(combined)) {
    return { carrierCode: "Amazon Shipping" };
  }
  const cleanName = (carrier ?? "")
    .replace(/buy\s*shipping/gi, "")
    .replace(/[®™]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    carrierCode: "Other",
    carrierName: cleanName || "Other",
  };
}

/** Strip trademark symbols / excessive length so Amazon accepts shippingMethod. */
export function cleanAmazonShippingMethod(
  service: string | null | undefined,
): string | undefined {
  if (!service) return undefined;
  const cleaned = service
    .replace(/[®™]/g, "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return cleaned || undefined;
}

/**
 * Amazon SP-API rejects future `shipDate` on `confirmShipment`.
 * Clamp any candidate date to `<= now`.
 */
export function safeAmazonShipDateIso(
  candidate?: Date | string | null,
  now = new Date(),
): string {
  if (candidate) {
    const ms =
      candidate instanceof Date ? candidate.getTime() : Date.parse(candidate);
    if (Number.isFinite(ms) && ms <= now.getTime() && ms > now.getTime() - 14 * 86_400_000) {
      return new Date(ms).toISOString();
    }
  }
  return now.toISOString();
}

export interface RawAmazonOrderItem {
  OrderItemId?: string | null;
  QuantityOrdered?: number | null;
  QuantityShipped?: number | null;
}

/** Build SP-API `orderItems` for every item with remaining unshipped quantity. */
export function buildConfirmOrderItems(
  items: RawAmazonOrderItem[],
): ConfirmShipmentOrderItem[] {
  const out: ConfirmShipmentOrderItem[] = [];
  for (const it of items) {
    const id = String(it.OrderItemId ?? "").trim();
    if (!id) continue;
    const ordered = Number(it.QuantityOrdered ?? 0);
    const shipped = Number(it.QuantityShipped ?? 0);
    const remaining = Math.max(0, Math.round(ordered - shipped));
    if (remaining > 0) {
      out.push({ orderItemId: id, quantity: remaining });
    }
  }
  return out;
}

/**
 * Order configured Amazon SP-API stores so the store matching `storeName`
 * (e.g. "Salutem" → store1, "AMZ Commerce" → store3) is tried first, with
 * other active configured stores as fallback for cross-store merges.
 */
export async function resolveAmazonStoreCandidates(
  storeName?: string | null,
): Promise<string[]> {
  const configured = new Set(getConfiguredStores());
  if (configured.size === 0) return [];

  const ordered: string[] = [];
  const push = (id: string) => {
    if (configured.has(id) && !ordered.includes(id)) ordered.push(id);
  };

  const norm = (storeName ?? "").trim().toLowerCase();
  try {
    const rows = await prisma.store.findMany({
      where: { channel: "Amazon", active: true, storeIndex: { not: null } },
      select: { name: true, storeIndex: true },
    });
    if (norm) {
      for (const r of rows) {
        const rn = r.name.trim().toLowerCase();
        if (rn === norm || rn.includes(norm) || norm.includes(rn)) {
          push(`store${r.storeIndex}`);
        }
      }
    }
    for (const r of rows) {
      push(`store${r.storeIndex}`);
    }
  } catch {
    // Fall back to static name heuristics + configured stores below.
  }

  if (norm) {
    if (norm.includes("salutem")) push("store1");
    else if (norm.includes("amz")) push("store3");
    else if (norm.includes("sirius")) push("store4");
    else if (norm.includes("retailer")) push("store5");
  }
  for (const id of configured) push(id);
  return ordered;
}

export interface ConfirmAmazonOrderResult {
  ok: true;
  storeId: string;
  alreadyShipped: boolean;
  carrierCode: string;
  shippingMethod?: string;
}

/**
 * Confirm shipment on Amazon Seller Central via SP-API for one Amazon order.
 *
 * Idempotent: checks `getOrder` first and returns `alreadyShipped: true`
 * without re-posting if Amazon already shows `OrderStatus === "Shipped"`.
 */
export async function confirmAmazonOrderShipment(input: {
  amazonOrderId: string;
  storeName?: string | null;
  carrier?: string | null;
  service?: string | null;
  trackingNumber: string;
  shipDate?: Date | string | null;
}): Promise<ConfirmAmazonOrderResult> {
  const amazonOrderId = input.amazonOrderId.trim();
  const trackingNumber = input.trackingNumber.trim();
  if (!amazonOrderId) throw new Error("Amazon order id is required");
  if (!trackingNumber) throw new Error("Tracking number is required");

  const candidates = await resolveAmazonStoreCandidates(input.storeName);
  if (candidates.length === 0) {
    throw new Error(
      "Amazon SP-API credentials are not configured — cannot confirm shipment on Amazon.",
    );
  }

  let foundOrder: AmazonOrder | null = null;
  let foundStoreId: string | null = null;
  let lastLookupErr: string | null = null;

  for (const storeId of candidates) {
    try {
      const order = await getOrder(amazonOrderId, storeId);
      if (order?.AmazonOrderId) {
        foundOrder = order;
        foundStoreId = storeId;
        break;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lastLookupErr = `${storeId}: ${msg}`;
      // 404/403 on one store can happen in cross-store merges — try next candidate.
      continue;
    }
  }

  if (!foundOrder || !foundStoreId) {
    throw new Error(
      `Could not find Amazon order ${amazonOrderId} in SP-API` +
        (lastLookupErr ? ` (${lastLookupErr})` : ""),
    );
  }

  const { carrierCode, carrierName } = normalizeAmazonCarrier(
    input.carrier,
    input.service,
  );
  const shippingMethod = cleanAmazonShippingMethod(input.service);

  const status = String(foundOrder.OrderStatus ?? "");
  if (status === "Shipped") {
    return {
      ok: true,
      storeId: foundStoreId,
      alreadyShipped: true,
      carrierCode,
      shippingMethod,
    };
  }
  if (status === "Canceled") {
    throw new Error(`Amazon order ${amazonOrderId} is Canceled — cannot confirm shipment`);
  }

  const rawItems = (await getOrderItems(
    amazonOrderId,
    foundStoreId,
  )) as RawAmazonOrderItem[];
  const orderItems = buildConfirmOrderItems(rawItems);
  if (orderItems.length === 0) {
    throw new Error(
      `Amazon order ${amazonOrderId} has no unshipped order items (status=${status})`,
    );
  }

  await confirmOrderShipment(
    amazonOrderId,
    {
      marketplaceId: foundOrder.MarketplaceId || MARKETPLACE_ID,
      packageDetail: {
        packageReferenceId: "1",
        carrierCode,
        ...(carrierCode === "Other" && carrierName ? { carrierName } : {}),
        ...(shippingMethod ? { shippingMethod } : {}),
        trackingNumber,
        shipDate: safeAmazonShipDateIso(input.shipDate),
        orderItems,
      },
    },
    foundStoreId,
  );

  return {
    ok: true,
    storeId: foundStoreId,
    alreadyShipped: false,
    carrierCode,
    shippingMethod,
  };
}
