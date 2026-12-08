import { fetchOrdersInRange, veeqoFetch } from "./client";
import { readStillFrozenOpenOrders } from "@/lib/still-frozen/order";
import {
  missingImportCandidates,
  toMissingInVeeqo,
  veeqoHasOrder,
  type MissingInVeeqoOrder,
} from "@/lib/procurement/still-frozen-missing";
import {
  getStillFrozenOrder,
  type StillFrozenOrderDetails,
} from "@/lib/still-frozen/order";
import { parsePackSize } from "@/lib/procurement/pack-size";
import { shouldIncludeOrderInProcurement } from "@/lib/procurement/filter-rules";
import { allLinesBoughtInNotes } from "@/lib/procurement/placed";
import {
  buildProcurementStillFrozenInfo,
  isStillFrozenChannelOrder,
  parseStillFrozenVariantPack,
  partitionStillFrozenOrderLines,
  type ProcurementPackSize,
  type ProcurementStillFrozenInfo,
} from "@/lib/procurement/still-frozen";
import { isHiddenVeeqoOrder } from "./hidden-orders";
import { hasTag, PROCUREMENT_TAGS } from "./tags";
import { getInternalNotes } from "./notes";
import { isMalformedVeeqoOrder, ITEM_FIELDS } from "./normalize";
import {
  isAmazonShippingChannel,
  pickProcurementShipBy,
} from "@/lib/shipping/ship-by";
import { salesChannelKey } from "@/lib/sales/channel-identity";
import {
  parseProcurementBlock,
  type LineItemStatus,
} from "./procurement-notes-parser";
import {
  extractAsinFromVeeqoSellable,
  inferAmazonStoreIndex,
  lookupLiveAmazonContent,
  resolveLiveAmazonBuyerCatalog,
} from "@/lib/amazon/live-buyer-catalog";

export interface ProcurementCard {
  // Stable per-line key
  lineItemId: string;

  // Order
  orderId: string;
  orderNumber: string;
  channel: string; // "Amazon" | "Walmart" | "eBay" | ...
  storeName: string; // e.g. one of the 5 Amazon accounts
  customerName: string | null;

  // Product
  productId: string;
  productTitle: string;
  /** Original order-line title preserved for pack-size parsing when live Amazon
   *  catalog enrichment replaces the display title. */
  packSourceTitle?: string | null;
  productImageUrl: string | null;
  sku: string;
  /** Set when Veeqo's stale product-master title disagrees on pack size with
   *  the order-line title we now trust. Surfaced as a warning on the card so
   *  the operator can sanity-check the buy quantity if Veeqo data drifts. */
  packSizeWarning: string | null;

  // Quantities
  quantityOrdered: number;
  remaining: number; // = quantityOrdered (or totalPhysical for Still Frozen) if untouched, N if remain:N, 0 if bought (filtered out)
  /** Authoritative variant pack multiplier when resolved from channel variant
   *  metadata (Still Frozen `variantTitle`, e.g. `Multipack of 3`). Defined
   *  only for Still Frozen cards; prevents re-multiplying via title regex/AI. */
  packSize?: ProcurementPackSize | null;
  /** Precomputed physical units for the full line (`quantityOrdered × packSize`). */
  totalPhysical?: number;

  // Status from [PROCUREMENT] block
  status: LineItemStatus | null;

  // True when the order carries the "Заказано у Майка" Veeqo tag — i.e. Jackie
  // SMS'd Mike (Publix) and ordered it through him instead of online. Such
  // orders are shown for visibility but kept OUT of the buy pool (no checkbox,
  // no "Bought everything") so Vladimir doesn't re-purchase what Mike already has.
  fromMike: boolean;

  // Deadlines (ISO strings as Veeqo returns them, or YYYY-MM-DD for Still Frozen shipDate)
  shipBy: string | null;
  expectedDispatchDate: string | null;

  // Still Frozen Shopify schedule & variant metadata (present on Still Frozen orders only)
  stillFrozen?: ProcurementStillFrozenInfo | null;

  // Priority hints
  isPremium: boolean;
  shippingMethod: string | null;

  // Total amount the customer paid INCLUDING shipping — Veeqo's
  // `total_price` is the gross total, not the subtotal. Falls back to
  // `subtotal_price` if `total_price` is missing. Repeated on every line
  // belonging to the same order so the grouping layer (which uses the
  // first line's fields as the order header) picks it up automatically.
  orderTotal: number | null;
  currency: string | null;
}

// Loose shape of an order returned from the Veeqo API. We use unknown-tolerant
// reads everywhere so renames or shape drift in Veeqo don't crash the page.
export type VeeqoOrder = Record<string, unknown> & {
  id?: string | number;
  number?: string;
  channel?: { id?: string | number; type_code?: string; name?: string };
  channel_id?: string | number;
  delivery_method?: { name?: string };
  // Veeqo exposes a small zoo of date fields. Names + meanings observed live:
  //   dispatch_date           — when the seller must ship out (THIS is what
  //                              Vladimir cares about for procurement urgency)
  //   expected_dispatch_date  — sometimes set, often null
  //   due_date                — deliver-by date (when customer expects it)
  //   deliver_by              — older alias, frequently null
  // We pick dispatch_date first and only fall back to delivery dates so the
  // "Ship by today / tomorrow" labels match what Veeqo's own UI shows.
  dispatch_date?: string;
  expected_dispatch_date?: string;
  due_date?: string;
  deliver_by?: string;
  created_at?: string;
  is_premium?: boolean;
  priority?: string;
  customer?: { full_name?: string; first_name?: string; last_name?: string };
  line_items?: VeeqoLineItem[];
  total_price?: number | string;
  subtotal_price?: number | string;
  currency_code?: string;
  currency?: string;
};

type VeeqoLineItem = {
  id?: string | number;
  remote_id?: string | number | null;
  sku?: string;
  quantity?: number;
  sellable?: VeeqoSellable;
};

type VeeqoSellable = {
  sku_code?: string;
  sku?: string;
  title?: string;
  product_title?: string;
  image_url?: string;
  main_image?: { src?: string; url?: string };
  product?: VeeqoProduct;
};

type VeeqoProduct = {
  id?: string | number;
  title?: string;
  name?: string;
  main_image_src?: string;
  main_image_url?: string;
  image_url?: string;
  images?: Array<{
    src?: string;
    url?: string;
    image_url?: string;
    src_thumbnail?: string;
  }>;
};

export type StillFrozenOrderResolution =
  | { ok: true; details: StillFrozenOrderDetails }
  | { ok: false; error: string };

export interface BuildProcurementCardsOptions {
  stillFrozenByOrderId?: ReadonlyMap<string, StillFrozenOrderResolution>;
  now?: Date;
}

export interface BuildProcurementCardsFromOrdersOptions {
  loadStillFrozenOrder?: (
    rawVeeqoOrder: unknown,
  ) => Promise<StillFrozenOrderDetails | null>;
  anchorAmazon?: boolean;
  bypassAmazonCache?: boolean;
  now?: Date;
}

// Try a long list of field paths Veeqo has been observed to use for product
// images across channels. First non-empty wins. Returning `null` means "no
// image found" — the UI shows a placeholder.
function pickImageUrl(li: VeeqoLineItem): string | null {
  const sellable = li.sellable ?? {};
  const product = sellable.product ?? {};
  const candidates: Array<unknown> = [
    sellable.image_url,
    sellable.main_image?.src,
    sellable.main_image?.url,
    product.main_image_src,
    product.main_image_url,
    product.image_url,
    product.images?.[0]?.src,
    product.images?.[0]?.url,
    product.images?.[0]?.image_url,
    product.images?.[0]?.src_thumbnail,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return null;
}

/**
 * Veeqo's `total_price` already includes shipping (it's the gross total the
 * customer paid). `subtotal_price` is the line-item subtotal pre-shipping
 * — used as fallback only if total_price is missing/zero.
 */
function pickOrderTotal(order: VeeqoOrder): number | null {
  const total = Number(order.total_price ?? 0);
  if (Number.isFinite(total) && total > 0) return total;
  const subtotal = Number(order.subtotal_price ?? 0);
  if (Number.isFinite(subtotal) && subtotal > 0) return subtotal;
  return null;
}

function pickCurrency(order: VeeqoOrder): string | null {
  return order.currency_code ?? order.currency ?? null;
}

function pickCustomerName(order: VeeqoOrder): string | null {
  const c = order.customer;
  if (!c) return null;
  if (typeof c.full_name === "string" && c.full_name.trim()) return c.full_name;
  const parts = [c.first_name, c.last_name].filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0
  );
  return parts.length > 0 ? parts.join(" ") : null;
}

// ── Anchor Amazon cards on LIVE buyer-facing Amazon.com catalog truth ──────
// Veeqo's cached `sellable` can drift to a stale/wrong product for a SKU (e.g.
// old "16 count White Castle Beef Hamburgers" title or outdated infographic
// photo when amazon.com/dp/{ASIN} already shows a 2-flavor cooler pack). For
// Amazon orders the buyer-facing Catalog Items API (2022-04-01) is the source
// of truth; any failure silently keeps the Veeqo values.

function veeqoAmazonStoreIndex(order: VeeqoOrder): number | null {
  return inferAmazonStoreIndex(order.channel?.name, order.channel?.type_code);
}

/** Override title + image on Amazon cards from live buyer-facing Amazon.com catalog. */
async function anchorAmazonCardsOnLiveListing(
  items: Array<{ card: ProcurementCard; storeIndex: number | null; asin?: string | null }>,
  opts: { bypassCache?: boolean } = {},
): Promise<void> {
  const lookups = items
    .filter((x) => x.card.sku || x.asin)
    .map((x) => ({
      storeIndex: x.storeIndex,
      sku: x.card.sku || null,
      asin: x.asin ?? null,
      asinSource: "veeqo" as const,
    }));
  if (lookups.length === 0) return;

  const resolved = await resolveLiveAmazonBuyerCatalog(lookups, {
    bypassCache: opts.bypassCache,
  });
  for (const { card, storeIndex, asin } of items) {
    const live = lookupLiveAmazonContent(resolved, {
      storeIndex,
      sku: card.sku || null,
      asin: asin ?? null,
      asinSource: "veeqo",
    });
    if (!live) continue;
    if (live.title) {
      const originalTitle = card.packSourceTitle ?? card.productTitle;
      if (originalTitle && originalTitle !== live.title) {
        // Always keep the order-line title as the input to both sync and AI
        // pack-size parsers so live display-title edits can never underbuy.
        card.packSourceTitle = originalTitle;
      }
      const orderPack = parsePackSize(originalTitle);
      const livePack = parsePackSize(live.title);
      const packDisagrees =
        (orderPack !== null && (livePack === null || orderPack.size !== livePack.size)) ||
        (orderPack === null && livePack !== null && livePack.size > 1);
      if (packDisagrees) {
        if (orderPack && card.packSize === undefined) {
          card.packSize = {
            size: orderPack.size,
            label: orderPack.label,
          };
        }
        card.packSizeWarning = orderPack
          ? livePack
            ? `Live Amazon listing says ${livePack.size}-pack, while the order line says ${orderPack.size}-pack — we follow the order (${orderPack.size}). Check the quantity.`
            : `Live Amazon listing omits pack size, while the order line says ${orderPack.size}-pack — we follow the order (${orderPack.size}). Check the quantity.`
          : `Live Amazon listing says ${livePack!.size}-pack, while the order line has no pack count — check the quantity.`;
      } else {
        // The Veeqo-drift warning compared two Veeqo titles; when the live
        // buyer-facing Amazon listing agrees on pack size it's no longer needed.
        card.packSizeWarning = null;
      }
      card.productTitle = live.title;
    }
    if (live.mainImageUrl) {
      card.productImageUrl = live.mainImageUrl;
    }
  }
}

/** An order Procurement could not turn into cards — shown as a banner. */
export interface ProcurementWarning {
  orderId: string;
  orderNumber: string;
  customerName: string | null;
  message: string;
}

export async function fetchProcurementCards(): Promise<ProcurementCard[]> {
  return (await fetchProcurementCardsWithWarnings()).cards;
}

/**
 * Resolve channel metadata (Still Frozen order details, optional Amazon live
 * listing enrichment) for an in-memory batch of Veeqo orders and build
 * Procurement cards + warnings.
 *
 * Non-Still-Frozen orders return `null` from `loadStillFrozenOrder` with zero
 * network calls. If `loadStillFrozenOrder` throws on a Still Frozen order,
 * only that order is hidden with a `ProcurementWarning` — other channels load
 * normally.
 */
export async function buildProcurementCardsFromOrders(
  allOrders: VeeqoOrder[],
  options: BuildProcurementCardsFromOrdersOptions = {},
): Promise<{
  cards: ProcurementCard[];
  warnings: ProcurementWarning[];
}> {
  const loadStillFrozen = options.loadStillFrozenOrder ?? getStillFrozenOrder;
  const stillFrozenByOrderId = new Map<string, StillFrozenOrderResolution>();

  const candidates = allOrders.filter((order) => {
    if (isHiddenVeeqoOrder(order)) return false;
    if (!shouldIncludeOrderInProcurement(order)) return false;
    if (isMalformedVeeqoOrder(order, ITEM_FIELDS)) return false;
    if (allLinesBoughtInNotes(order)) return false;
    return true;
  });

  await Promise.all(
    candidates.map(async (order) => {
      const orderId = String(order.id ?? "");
      if (!orderId) return;
      try {
        const details = await loadStillFrozen(order);
        if (details !== null) {
          stillFrozenByOrderId.set(orderId, { ok: true, details });
        }
      } catch (e: unknown) {
        const error = e instanceof Error ? e.message : String(e);
        stillFrozenByOrderId.set(orderId, { ok: false, error });
      }
    }),
  );

  const built = buildProcurementCards(allOrders, {
    stillFrozenByOrderId,
    now: options.now,
  });

  if (options.anchorAmazon) {
    await anchorAmazonCardsOnLiveListing(built.enrichable, {
      bypassCache: options.bypassAmazonCache,
    });
  }

  return { cards: built.cards, warnings: built.warnings };
}

export async function fetchProcurementCardsWithWarnings(
  opts: { bypassAmazonCache?: boolean } = {},
): Promise<{
  cards: ProcurementCard[];
  warnings: ProcurementWarning[];
  missingInVeeqo: MissingInVeeqoOrder[];
  missingInVeeqoError?: string;
}> {
  const allOrders: VeeqoOrder[] = [];
  let page = 1;

  while (true) {
    const orders = (await veeqoFetch(
      `/orders?status=awaiting_fulfillment&page_size=100&page=${page}`
    )) as VeeqoOrder[];
    if (!Array.isArray(orders) || orders.length === 0) break;
    allOrders.push(...orders);
    if (orders.length < 100) break;
    page++;
    if (page > 50) break; // safety cap
  }

  const [built, missing] = await Promise.all([
    buildProcurementCardsFromOrders(allOrders, {
      anchorAmazon: true,
      bypassAmazonCache: opts.bypassAmazonCache,
    }),
    stillFrozenMissingFromVeeqo(allOrders),
  ]);
  return { ...built, ...missing };
}

/**
 * Paid Still Frozen orders that Veeqo never imported. Procurement reads only
 * Veeqo, so without this check such an order is never bought. Best-effort:
 * an unavailable source becomes a warning, never a hidden failure.
 */
async function stillFrozenMissingFromVeeqo(awaiting: VeeqoOrder[]): Promise<{
  missingInVeeqo: MissingInVeeqoOrder[];
  missingInVeeqoError?: string;
}> {
  try {
    const candidates = missingImportCandidates(await readStillFrozenOpenOrders(), new Date())
      .filter(o => !veeqoHasOrder(awaiting, o.name));
    if (!candidates.length) return { missingInVeeqo: [] };
    // Confirm across every Veeqo status, so an order that Veeqo holds under
    // another status is never reported as missing.
    const earliest = Math.min(...candidates.map(o => Date.parse(o.createdAt!)));
    const anyStatus = await fetchOrdersInRange({
      createdAtMin: new Date(earliest - 6 * 3600_000).toISOString(),
      createdAtMax: new Date().toISOString(),
    });
    return {
      missingInVeeqo: candidates
        .filter(o => !veeqoHasOrder(anyStatus, o.name))
        .map(toMissingInVeeqo),
    };
  } catch (e) {
    console.warn("[procurement] Still Frozen import check failed:", e instanceof Error ? e.message : e);
    return { missingInVeeqo: [], missingInVeeqoError: "Still Frozen orders could not be checked against Veeqo. Refresh to retry." };
  }
}

/**
 * Pure part of the fetcher: orders → per-line cards + warnings.
 *
 * Guards against broken/incomplete data:
 *   - an order whose item list Veeqo sent unreadable gives NO cards (never a
 *     guessed product) and a warning instead;
 *   - a Still Frozen order whose Shopify details could not be loaded or whose
 *     lines do not match Shopify gives NO cards (never under-buying a
 *     multipack as 1 or exposing the virtual cooler) and a warning instead;
 *   - a line item id that shows up on two different orders is impossible in
 *     healthy data — those cards are dropped and both orders warned, so one
 *     "Bought" can never act on someone else's line.
 */
export function buildProcurementCards(
  allOrders: VeeqoOrder[],
  options: BuildProcurementCardsOptions = {},
): {
  cards: ProcurementCard[];
  warnings: ProcurementWarning[];
  enrichable: Array<{ card: ProcurementCard; storeIndex: number | null; asin?: string | null }>;
} {
  const cards: ProcurementCard[] = [];
  const warnings: ProcurementWarning[] = [];
  const enrichable: Array<{ card: ProcurementCard; storeIndex: number | null; asin?: string | null }> = [];

  for (const order of allOrders) {
    if (isHiddenVeeqoOrder(order)) continue;
    if (!shouldIncludeOrderInProcurement(order)) continue;

    if (isMalformedVeeqoOrder(order, ITEM_FIELDS)) {
      warnings.push({
        orderId: String(order.id ?? ""),
        orderNumber: order.number ?? String(order.id ?? ""),
        customerName: pickCustomerName(order),
        message: "Veeqo sent this order with an unreadable item list — its items are not shown. Check the order in Veeqo before buying.",
      });
      continue;
    }

    const orderId = String(order.id ?? "");
    const notes = getInternalNotes(order);
    const block = parseProcurementBlock(notes);
    const fromMike = hasTag(order as never, PROCUREMENT_TAGS.ORDERED_BY_MIKE);

    // ── Still Frozen Shopify channel branch ──────────────────────────────
    const sfResolution = options.stillFrozenByOrderId?.get(orderId);
    const isStillFrozen =
      isStillFrozenChannelOrder(order) || sfResolution !== undefined;

    if (isStillFrozen) {
      // Cancelled or fully refunded in Shopify: hide immediately without
      // waiting for Veeqo's copy to flip to `cancelled`.
      if (sfResolution?.ok && sfResolution.details.cancelled) {
        continue;
      }

      // Notes-only Placed: every procurable non-SF-DLV line is already bought
      // in [PROCUREMENT] notes; virtual cooler does not require `bought`.
      if (
        allLinesBoughtInNotes(
          order,
          sfResolution?.ok ? sfResolution.details : null,
        )
      ) {
        continue;
      }

      if (!sfResolution || !sfResolution.ok) {
        const reason = sfResolution ? sfResolution.error : "Still Frozen order details not loaded.";
        warnings.push({
          orderId,
          orderNumber: order.number ?? orderId,
          customerName: pickCustomerName(order),
          message: `Still Frozen order details unavailable (${reason}) — its items are hidden so the wrong pack quantity or delivery code is not bought. Refresh when Still Frozen is reachable.`,
        });
        continue;
      }

      const partitioned = partitionStillFrozenOrderLines(
        order.line_items ?? [],
        sfResolution.details,
      );
      if (!partitioned.ok) {
        warnings.push({
          orderId,
          orderNumber: order.number ?? orderId,
          customerName: pickCustomerName(order),
          message: `${partitioned.error} Its items are hidden until order lines match Still Frozen.`,
        });
        continue;
      }

      const details = sfResolution.details;
      for (const { rawLine: li, lineItemId, sfLine } of partitioned.procurable) {
        const status = block.items.get(lineItemId) ?? null;
        if (status?.kind === "bought") continue;

        const quantityOrdered = li.quantity ?? 0;
        const packSize = parseStillFrozenVariantPack(sfLine.variantTitle);
        const totalPhysical = quantityOrdered * (packSize?.size ?? 1);
        const remaining =
          status?.kind === "remain" ? status.remaining : totalPhysical;

        const sellable = li.sellable ?? {};
        const product = sellable.product ?? {};
        const lineTitle = sellable.product_title ?? sellable.title ?? null;
        const masterTitle = product.title ?? product.name ?? null;
        const productTitle =
          sfLine.title.trim() || lineTitle || masterTitle || "?";
        const sku =
          sfLine.sku.trim() || sellable.sku_code || sellable.sku || li.sku || "";

        const card: ProcurementCard = {
          lineItemId,
          orderId,
          orderNumber: order.number ?? orderId,
          channel:
            order.channel?.type_code ?? order.channel?.name ?? "shopify",
          storeName: order.channel?.name ?? "Still Frozen",
          customerName: pickCustomerName(order),
          productId: String(product.id ?? ""),
          productTitle,
          packSizeWarning: null,
          productImageUrl: pickImageUrl(li),
          sku,
          quantityOrdered,
          remaining,
          packSize,
          totalPhysical,
          status,
          fromMike,
          shipBy:
            details.shipDate ??
            pickProcurementShipBy(order, "still-frozen"),
          expectedDispatchDate: order.expected_dispatch_date ?? null,
          stillFrozen: buildProcurementStillFrozenInfo(
            details,
            sfLine,
            options.now,
          ),
          isPremium: Boolean(
            order.is_premium ?? order.priority === "premium",
          ),
          shippingMethod: order.delivery_method?.name ?? null,
          orderTotal: pickOrderTotal(order),
          currency: pickCurrency(order),
        };

        cards.push(card);
      }
      continue;
    }

    // ── All other channels (unchanged) ───────────────────────────────────
    for (const li of order.line_items ?? []) {
      const lineItemId = String(li.id ?? "");
      if (!lineItemId) continue;

      const status = block.items.get(lineItemId) ?? null;

      // Skip already-bought lines even if the Placed tag hasn't been set yet
      // (the action that sets the tag may have failed/be pending).
      if (status?.kind === "bought") continue;

      const quantityOrdered = li.quantity ?? 0;
      let remaining = quantityOrdered;
      if (status?.kind === "remain") remaining = status.remaining;

      const sellable = li.sellable ?? {};
      const product = sellable.product ?? {};

      // Prefer the ORDER-LINE title (what the customer actually bought — this
      // is what both Amazon and Veeqo's own order list show) over Veeqo's
      // shared product-MASTER record, which can drift stale. We hit a case
      // where the master read "2 Pack" while the live listing was "3 Pack",
      // so picking the master made the pack parser under-buy the multipack
      // (bought 2 of 3). See docs/wiki/procurement-title-source.md.
      const lineTitle = sellable.product_title ?? sellable.title ?? null;
      const masterTitle = product.title ?? product.name ?? null;
      const productTitle = lineTitle ?? masterTitle ?? "?";

      // Safety net: if the two titles disagree on parsed pack size, flag it so
      // the operator double-checks the buy quantity even if Veeqo drifts again.
      let packSizeWarning: string | null = null;
      if (lineTitle && masterTitle && lineTitle !== masterTitle) {
        const lineSize = parsePackSize(lineTitle)?.size ?? null;
        const masterSize = parsePackSize(masterTitle)?.size ?? null;
        if (lineSize !== null && masterSize !== null && lineSize !== masterSize) {
          packSizeWarning = `Veeqo catalog says ${masterSize}-pack, the order line says ${lineSize}-pack — we follow the order (${lineSize}). Check the quantity.`;
        }
      }

      const channelKey = order.channel?.type_code ?? order.channel?.name ?? "Unknown";
      const canonicalChannel = salesChannelKey(order.channel, order.channel_id) || channelKey;
      const card: ProcurementCard = {
        lineItemId,
        orderId,
        orderNumber: order.number ?? orderId,
        channel: channelKey,
        storeName: order.channel?.name ?? "Unknown",
        customerName: pickCustomerName(order),
        productId: String(product.id ?? ""),
        productTitle,
        packSizeWarning,
        productImageUrl: pickImageUrl(li),
        sku: sellable.sku_code ?? sellable.sku ?? "",
        quantityOrdered,
        remaining,
        status,
        fromMike,
        shipBy: pickProcurementShipBy(order, canonicalChannel),
        expectedDispatchDate: order.expected_dispatch_date ?? null,
        isPremium: Boolean(order.is_premium ?? order.priority === "premium"),
        shippingMethod: order.delivery_method?.name ?? null,
        orderTotal: pickOrderTotal(order),
        currency: pickCurrency(order),
      };

      cards.push(card);
    }
  }

  // Same line item id on two different orders → corrupted data.
  const ordersByLine = new Map<string, Set<string>>();
  for (const c of cards) {
    const set = ordersByLine.get(c.lineItemId) ?? new Set<string>();
    set.add(c.orderId);
    ordersByLine.set(c.lineItemId, set);
  }
  const clashing = new Set(
    [...ordersByLine].filter(([, ids]) => ids.size > 1).map(([li]) => li),
  );
  const kept: ProcurementCard[] = [];
  const warnedOrders = new Set<string>();
  for (const c of cards) {
    if (!clashing.has(c.lineItemId)) {
      kept.push(c);
      continue;
    }
    if (warnedOrders.has(c.orderId)) continue;
    warnedOrders.add(c.orderId);
    warnings.push({
      orderId: c.orderId,
      orderNumber: c.orderNumber,
      customerName: c.customerName,
      message: `Veeqo returned line ${c.lineItemId} on more than one order — the line is hidden so "Bought" cannot mark the wrong order. Check the order in Veeqo.`,
    });
  }

  const orderById = new Map(allOrders.map((o) => [String(o.id ?? ""), o]));
  for (const card of kept) {
    const order = orderById.get(card.orderId);
    if (!order) continue;
    // Use the same canonical Amazon channel classifier as Shipping Labels so
    // non-Amazon channels (e.g. Walmart SIRIUS or manual orders) never get
    // misclassified as Amazon.
    const isAmazon = isAmazonShippingChannel(
      salesChannelKey(order.channel, order.channel_id),
    );
    if (!isAmazon) continue;
    const storeIndex = veeqoAmazonStoreIndex(order);
    const matchedLine = (order.line_items ?? []).find(
      (li) => String(li.id ?? li.remote_id ?? "") === card.lineItemId,
    );
    const asin = extractAsinFromVeeqoSellable(matchedLine?.sellable);
    if (card.sku || asin) {
      enrichable.push({ card, storeIndex, asin });
    }
  }

  return { cards: kept, warnings, enrichable };
}
