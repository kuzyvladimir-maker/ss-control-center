import {
  TIKTOK_SIRIUS_VEEQO_CHANNEL_ID,
  TIKTOK_VEEQO_CHANNEL_ID,
  tiktokStoreByChannelId,
} from "../tiktok/stores";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Keep Veeqo order bodies in the shape every reader assumes — WITHOUT guessing
 * what a broken field meant.
 *
 * 2026-11-17 06:58 ET: /procurement, /shipping, the dashboard summary and the
 * archive search all failed at once with "object is not iterable". Veeqo had
 * sent order 113-4365835-6488256 (order A) with `line_items` set to a whole
 * ORDER object — by every sign another customer's order (order B,
 * 114-8255419-4685824, Taquitos ×2, line 2625865649) — instead of a list.
 *
 * The first fix (37894195b) "recovered" a list from that object by taking the
 * nested order's own `line_items`. That made order A show order B's
 * Taquitos, gave both Procurement cards the same line 2625865649 (one "Bought"
 * struck out both), and — because Veeqo flapped between the broken and the
 * normal body for the single-order GET — one "Bought" wrote a [PROCUREMENT]
 * note + Placed tag onto order A for order B's line, while order A's real
 * item (Uncrustables 714671746159) was never bought.
 *
 * Rule now: a non-array list field is UNREADABLE. It becomes an empty array
 * (so nothing crashes) and the order is marked with `_veeqoMalformed`; readers
 * re-read the order (veeqoFetch does it once) and, if it is still broken,
 * refuse to act on it and show a warning instead of a guessed product.
 */

// Array-valued fields of an order that readers iterate.
const ORDER_ARRAY_FIELDS = ["line_items", "allocations", "tags"] as const;

/** Marker field set on an order whose list fields Veeqo sent broken. */
export const MALFORMED_FIELD = "_veeqoMalformed";

const warned = new Set<string>();

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Short description of what Veeqo actually sent, for the log. */
function describe(v: unknown): string {
  if (!isObj(v)) return typeof v;
  const nested =
    "number" in v || "line_items" in v
      ? ` (looks like order id=${String(v.id ?? "?")} number=${String(v.number ?? "?")})`
      : "";
  return `object keys=[${Object.keys(v).slice(0, 12).join(",")}]${nested}`;
}

function markMalformed(o: Record<string, any>, field: string, v: unknown): void {
  const list: string[] = Array.isArray(o[MALFORMED_FIELD]) ? o[MALFORMED_FIELD] : [];
  if (!list.includes(field)) list.push(field);
  o[MALFORMED_FIELD] = list;
  const id = String(o.number ?? o.id ?? "?");
  const key = `${id}:${field}`;
  if (!warned.has(key)) {
    warned.add(key);
    console.warn(
      `[veeqo] order ${id} (id=${String(o.id ?? "?")}): ${field} is ${describe(v)} — unreadable, treated as empty`,
    );
  }
}

/** The order's own item list — what Procurement and Shipping cards are made
 *  of. A broken `allocations[].line_items` alone does not make the items
 *  unreadable (2026-11-17: one order carried a feature-flag blob there while
 *  its `line_items` were fine). */
export const ITEM_FIELDS = ["line_items"] as const;
/** What a Procurement write reads before writing: items + current tags. */
export const WRITE_FIELDS = ["line_items", "tags"] as const;
/** Worth one re-read: top-level lists (not allocations[].line_items). */
const REPAIR_FIELDS = ["line_items", "tags", "allocations"] as const;

/** The broken field names (empty for a healthy order). */
export function malformedFields(order: unknown): string[] {
  if (!isObj(order) || !Array.isArray(order[MALFORMED_FIELD])) return [];
  return [...(order[MALFORMED_FIELD] as string[])];
}

/** True when Veeqo sent this order with a broken list field — any field, or
 *  only the given ones when `fields` is passed. */
export function isMalformedVeeqoOrder(
  order: unknown,
  fields?: readonly string[],
): boolean {
  const broken = malformedFields(order);
  return fields ? broken.some((f) => fields.includes(f)) : broken.length > 0;
}

// Still Frozen orders live in two Veeqo stores. Veeqo's own Shopify import
// fills the Shopify store; orders Veeqo skips (it keeps only the first 250
// variants of a product, so most delivery-code lines are unknown to it) are
// created by our server importer in an internal direct store, because Veeqo
// refuses API-created orders on a marketplace store. Both are the same sales
// channel, so the direct store is presented as the Shopify one everywhere.
// See docs/wiki/still-frozen-veeqo-import-gap.md.
export const STILL_FROZEN_SHOPIFY_CHANNEL_ID = 1212612;
export const STILL_FROZEN_DIRECT_CHANNEL_ID = 1281567;
// TikTok Shop stores live in Veeqo as custom_integration channels:
//   - 1013701: Salutem Vita ("TikTok Shop")
//   - 1297659: Sirius TikTok (Starfit-fl)
// Present both as canonical `type_code: "tiktok"` so Procurement, Shipping
// Labels, Dashboard, and Search treat them consistently while preserving each
// store's channel ID and `tiktok_store` key.
export { TIKTOK_VEEQO_CHANNEL_ID, TIKTOK_SIRIUS_VEEQO_CHANNEL_ID };

function aliasStillFrozenDirectChannel(o: Record<string, any>): void {
  const channel = isObj(o.channel) ? (o.channel as Record<string, any>) : null;
  const id = String(channel?.id ?? o.channel_id ?? "");
  if (id !== String(STILL_FROZEN_DIRECT_CHANNEL_ID)) return;
  o.channel = {
    ...(channel ?? {}),
    id: STILL_FROZEN_SHOPIFY_CHANNEL_ID,
    name: "Still Frozen",
    type_code: "shopify",
    // The real Veeqo store, kept for diagnostics.
    veeqo_store_id: STILL_FROZEN_DIRECT_CHANNEL_ID,
  };
  if (o.channel_id != null) o.channel_id = STILL_FROZEN_SHOPIFY_CHANNEL_ID;
}

function aliasTikTokCustomChannel(o: Record<string, any>): void {
  const channel = isObj(o.channel) ? (o.channel as Record<string, any>) : null;
  const storeCfg = tiktokStoreByChannelId(channel?.id ?? o.channel_id);
  if (!storeCfg) return;
  o.channel = {
    ...(channel ?? {}),
    id: storeCfg.veeqoChannelId,
    name: storeCfg.shortName,
    type_code: "tiktok",
    tiktok_store: storeCfg.key,
    veeqo_raw_type_code: channel?.type_code ?? "custom_integration",
  };
  if (o.channel_id != null) o.channel_id = storeCfg.veeqoChannelId;
}

// The Still Frozen delivery line `SF-DLV-<state>-<code>` ("Insulated cooler &
// gel ice") is how the storefront charges for delivery. It is not a product:
// nothing is bought for it and the cooler is the box every order ships in
// (owner, 2026-12-01: "этот кулер… не нужен. Мы его и так туда включим").
// Veeqo carries it only on orders it imported itself (7 of 49 regions), which
// made those cards look different and keyed their packaging on a one-off
// code. It is taken out of `line_items` for every reader and kept aside.
function dropStillFrozenDeliveryLines(o: Record<string, any>): void {
  const channel = isObj(o.channel) ? (o.channel as Record<string, any>) : null;
  if (String(channel?.id ?? o.channel_id ?? "") !== String(STILL_FROZEN_SHOPIFY_CHANNEL_ID)) return;
  if (!Array.isArray(o.line_items)) return;
  const isDelivery = (li: any) =>
    /^SF-DLV-/i.test(String(li?.sellable?.sku_code ?? li?.sellable?.sku ?? li?.sku ?? "").trim());
  const products = o.line_items.filter((li: any) => !isDelivery(li));
  // An order made only of delivery lines is left as it is: never show it empty.
  if (products.length === 0 || products.length === o.line_items.length) return;
  o.still_frozen_delivery_lines = o.line_items.filter(isDelivery);
  o.line_items = products;
}

/** Normalise one order in place; returns it. */
export function normalizeVeeqoOrder<T>(order: T): T {
  if (!isObj(order)) return order;
  const o = order as Record<string, any>;
  aliasStillFrozenDirectChannel(o);
  aliasTikTokCustomChannel(o);
  for (const field of ORDER_ARRAY_FIELDS) {
    const v = o[field];
    if (v == null || Array.isArray(v)) continue;
    markMalformed(o, field, v);
    o[field] = [];
  }
  dropStillFrozenDeliveryLines(o);
  // Each allocation carries its own line_items.
  if (Array.isArray(o.allocations)) {
    for (const a of o.allocations) {
      if (isObj(a) && a.line_items != null && !Array.isArray(a.line_items)) {
        markMalformed(o, "allocations.line_items", a.line_items);
        a.line_items = [];
      }
    }
  }
  return order;
}

/** veeqoFetch hook: normalise the orders in an /orders response. */
// Returns `any` on purpose: veeqoFetch's callers have always received the
// untyped JSON.parse result.
export function normalizeVeeqoResponse(path: string, body: unknown): any {
  if (!/^\/orders(\/|\?|$)/.test(path)) return body;
  if (Array.isArray(body)) {
    for (const o of body) normalizeVeeqoOrder(o);
    return body;
  }
  return normalizeVeeqoOrder(body);
}

/**
 * Re-read broken orders once. `refetch(id)` must return the normalised single
 * order. For a list, each broken order (up to `max`) is replaced in place when
 * the re-read comes back healthy and with the same id; for a single order the
 * healthy re-read is returned. Anything still broken stays marked.
 */
export async function repairMalformedOrders(
  body: unknown,
  refetch: (id: string) => Promise<unknown>,
  max = 5,
): Promise<unknown> {
  const tryOne = async (o: unknown): Promise<unknown> => {
    if (!isMalformedVeeqoOrder(o, REPAIR_FIELDS)) return o;
    const id = String((o as Record<string, unknown>).id ?? "");
    if (!/^\d+$/.test(id)) return o;
    try {
      const fresh = await refetch(id);
      if (
        isObj(fresh) &&
        !isMalformedVeeqoOrder(fresh, REPAIR_FIELDS) &&
        String(fresh.id ?? "") === id
      ) {
        console.warn(`[veeqo] order id=${id}: re-read came back healthy — using it`);
        return fresh;
      }
    } catch (e) {
      console.warn(
        `[veeqo] order id=${id}: re-read failed — ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return o;
  };

  if (Array.isArray(body)) {
    let budget = max;
    for (let i = 0; i < body.length && budget > 0; i++) {
      if (!isMalformedVeeqoOrder(body[i], REPAIR_FIELDS)) continue;
      budget--;
      body[i] = await tryOne(body[i]);
    }
    return body;
  }
  return tryOne(body);
}
