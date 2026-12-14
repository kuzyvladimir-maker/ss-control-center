import { fillOverviewTypes, productTag } from "@/lib/dashboard/fulfilment-types";
import { fulfilmentOverview } from "@/lib/dashboard/fulfilment";
import { shippingGiftDetails } from "@/lib/shipping/still-frozen-label";
import { salesChannelKey } from "@/lib/sales/channel-identity";
import { resolveTikTokStoreFromVeeqoOrder, tiktokStoreConfig } from "@/lib/tiktok/stores";
import { readStillFrozenOpenOrders } from "@/lib/still-frozen/order";
import {
  applyStillFrozenLineClasses,
  applyStillFrozenSchedule,
  buildMissingStillFrozenOrders,
  nonCancelledStillFrozenOrderNumbers,
  normalizeOrderNumKey,
  recomputeStoreBreakdown,
  recomputeTimeBuckets,
} from "@/lib/shipping/still-frozen-reconcile";
/**
 * GET /api/shipping/dashboard
 *
 * Live snapshot powering the new Shipping Labels operations page. Hits
 * Veeqo for all awaiting_fulfillment orders, classifies each into one of
 * { ready_to_buy, need_attention, waiting_placed, bought } and bins them
 * into time buckets (overdue / today / tomorrow / dayafter / later).
 *
 * Intentionally avoids the heavy rate-fetch and plan-formation path —
 * those run via /api/shipping/plan when the operator actually wants to
 * see prices for a specific subset.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { type NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  fetchAllOrders,
  fetchStillFrozenVeeqoOrders,
  getProduct,
  isVeeqoAuthError,
  VEEQO_KEY_REJECTED_MESSAGE,
} from "@/lib/veeqo/client";
import { buildVeeqoItemTitle } from "@/lib/veeqo/item-title";
import { getWalmartClient } from "@/lib/walmart/client";
import { WalmartOrdersApi } from "@/lib/walmart/orders";
import {
  buildPackingSignature,
  requiresPackingProfile,
  type OrderLineItem,
} from "@/lib/shipping/packing-signature";
import { utcToPacificYMD, todayPacific } from "@/lib/shipping/dates";
import { bucketForYmd } from "@/lib/shipping/own-deadline";
import {
  isAmazonShippingChannel,
  isTikTokShippingChannel,
  resolveShipBy,
} from "@/lib/shipping/ship-by";
import { cardItemClass } from "@/lib/shipping/temp-class/card-class";
import { isMalformedVeeqoOrder, ITEM_FIELDS } from "@/lib/veeqo/normalize";
import {
  isProcurementPlaced,
  procurementPlacedSource,
} from "@/lib/procurement/placed";
import {
  extractAsinFromVeeqoSellable,
  inferAmazonStoreIndex,
  lookupLiveAmazonContent,
  resolveLiveAmazonBuyerCatalog,
  type LiveAmazonLookupItem,
} from "@/lib/amazon/live-buyer-catalog";

// Placed = the Veeqo `Placed` tag OR a [PROCUREMENT] notes block that marks
// every line bought — the same rule Procurement uses to hide the order. See
// src/lib/procurement/placed.ts for why the tag alone is not enough.
function isPlaced(o: any): boolean {
  return isProcurementPlaced(o);
}

// Authoritative signal: Veeqo's `order.status`. When a label is bought
// Veeqo flips it to "shipped"; when the operator cancels the label in
// Veeqo it flips back to "awaiting_fulfillment" — exactly the signal we
// need so cancelled orders reappear in the dashboard.
//
// Previous implementation checked `employee_notes` for the literal
// "Label Purchased" token. That token is append-only (Veeqo notes are
// never deleted, see [veeqo-api-quirks §3](docs/wiki/veeqo-api-quirks.md))
// so a cancelled-and-refunded label still leaves the order tagged as
// "bought" forever from our app's perspective. Switched 2026-05-14.
function isBought(o: any): boolean {
  return String(o?.status ?? "").toLowerCase() === "shipped";
}

function isFrozenWalmart(channelName: string | undefined, type: string | null) {
  if (!channelName) return false;
  return (
    channelName.toLowerCase().includes("walmart") && type === "Frozen"
  );
}

function isMixedOrder(items: Array<{ knownType: string | null }>): boolean {
  const types = items
    .map((i) => i.knownType)
    .filter((t): t is string => t === "Frozen" || t === "Dry");
  if (types.length < 2) return false;
  return new Set(types).size > 1;
}

async function walmartShippingState(veeqoOrders: any[], mark: (stage: string, start: number) => void) {
  // Walmart orders come into Veeqo under store names like "SIRIUS TRADING
  // INTERNATIONAL LLC" (NOT "Walmart"), and their Veeqo order `number` is
  // the Walmart customerOrderId. Map customerOrderId → purchaseOrderId here
  // so the UI can route Walmart rows to the Walmart-direct rate/buy flow
  // (and skip Veeqo) — channel-name matching is unreliable.
  //
  // Also map customerOrderId → Walmart status. Walmart-direct buy + ship
  // bypasses Veeqo, so the Veeqo order stays at `awaiting_fulfillment`
  // forever even after we've already marked the PO Shipped on Walmart.
  // We use the DB-cached status (orders-walmart-light cron refreshes
  // every 2h) to prune Shipped rows from the dashboard at the source —
  // otherwise the sidebar count diverges from the page count by exactly
  // the number of Walmart-direct-Shipped rows.
  const orderNumbers = veeqoOrders.map((o) => String(o.number ?? o.id));
  const walmartPoByCustomer = new Map<string, string>();
  const walmartShippedCustomerIds = new Set<string>();
  const tWm = Date.now();
  if (orderNumbers.length > 0) {
    const wmRows = await prisma.walmartOrder.findMany({
      where: { customerOrderId: { in: orderNumbers } },
      select: {
        customerOrderId: true,
        purchaseOrderId: true,
        status: true,
      },
    });
    for (const r of wmRows) {
      walmartPoByCustomer.set(r.customerOrderId, r.purchaseOrderId);
      if (r.status === "Shipped") walmartShippedCustomerIds.add(r.customerOrderId);
    }
  }

  // On-demand Walmart PO resolution. The walmartOrder table is filled by a
  // 2-hourly cron, so a brand-new Walmart order sits in Veeqo (channel
  // type_code = "walmart") for minutes before it lands in our table. Until
  // then `isWalmart` was false → the row was treated as a Veeqo order, shown
  // a Veeqo rate, and the buy got refused server-side ("bought via Walmart,
  // not Veeqo") — unbuyable BOTH ways. So for any walmart-channel order we
  // don't yet have a PO for, look it up straight from Walmart and cache it
  // (so the next load + the cron don't re-fetch). Bounded + fully non-fatal:
  // a lookup failure just leaves the order as before.
  mark("db_walmart_orders", tWm);
  const tWmLookup = Date.now();
  const unresolvedWalmart = veeqoOrders.filter(
    (o) =>
      (o.channel?.type_code ?? "").toLowerCase() === "walmart" &&
      !walmartPoByCustomer.has(String(o.number ?? o.id)),
  );
  if (unresolvedWalmart.length > 0) {
    try {
      const wmApi = new WalmartOrdersApi(getWalmartClient(1));
      const POOL = 6; // cap concurrency so a burst of new orders can't hammer Walmart
      for (let i = 0; i < unresolvedWalmart.length; i += POOL) {
        await Promise.all(
          unresolvedWalmart.slice(i, i + POOL).map(async (o) => {
            const custId = String(o.number ?? o.id);
            try {
              const page = await wmApi.getAllOrders({ customerOrderId: custId });
              const wmOrder =
                page.orders.find((w) => w.customerOrderId === custId) ??
                page.orders[0];
              if (!wmOrder?.purchaseOrderId) return;
              walmartPoByCustomer.set(custId, wmOrder.purchaseOrderId);
              if (wmOrder.status === "Shipped")
                walmartShippedCustomerIds.add(custId);
              // Cache so subsequent loads hit the DB, not Walmart.
              const ship = wmOrder.shippingInfo?.postalAddress;
              await prisma.walmartOrder
                .upsert({
                  where: { purchaseOrderId: wmOrder.purchaseOrderId },
                  create: {
                    purchaseOrderId: wmOrder.purchaseOrderId,
                    customerOrderId: wmOrder.customerOrderId,
                    customerEmailId: wmOrder.customerEmailId,
                    storeIndex: 1,
                    status: wmOrder.status,
                    shipNodeType: wmOrder.shipNodeType,
                    orderType: wmOrder.orderType,
                    orderDate: wmOrder.orderDate,
                    estimatedShipDate: wmOrder.shippingInfo?.estimatedShipDate,
                    estimatedDeliveryDate:
                      wmOrder.shippingInfo?.estimatedDeliveryDate,
                    orderTotal: wmOrder.orderTotal,
                    currency: wmOrder.currency || "USD",
                    shipCity: ship?.city,
                    shipState: ship?.state,
                    shipZip: ship?.postalCode,
                    shipCountry: ship?.country,
                    numberOfItems: wmOrder.orderLines.reduce(
                      (s, l) => s + (l.orderedQty || 0),
                      0,
                    ),
                    rawData: JSON.stringify(wmOrder.raw),
                  },
                  update: {
                    customerOrderId: wmOrder.customerOrderId,
                    status: wmOrder.status,
                    rawData: JSON.stringify(wmOrder.raw),
                  },
                })
                .catch(() => {
                  /* cache write is best-effort; in-memory map already set */
                });
            } catch (e) {
              console.warn(
                `[dashboard] Walmart PO lookup failed for ${custId}:`,
                e instanceof Error ? e.message : e,
              );
            }
          }),
        );
      }
    } catch (e) {
      console.warn(
        "[dashboard] on-demand Walmart PO resolution skipped:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  mark("walmart_po_lookup", tWmLookup);
  return { walmartPoByCustomer, walmartShippedCustomerIds };
}

export async function GET(request?: NextRequest) {
  try {
    const refreshedAt = new Date().toISOString();
    // Stage timings (owner 2026-10-26: "/shipping is very slow"): returned in
    // the Server-Timing header and logged, so slow loads show WHERE they wait.
    const t0 = Date.now();
    const timing: Record<string, number> = {};
    const mark = (k: string, since: number) => (timing[k] = Date.now() - since);
    const tStores = Date.now();
    const tSfOpen = Date.now();
    let stillFrozenOpenOrdersOk = false;
    const [stores, veeqoOrders, stillFrozenOpenOrders] = await Promise.all([
      prisma.store.findMany({
        where: { active: true },
        select: { id: true, name: true, storeIndex: true },
      }).then(rows => { mark("db_stores", tStores); return rows; }),
      fetchAllOrders("awaiting_fulfillment").then(rows => { mark("veeqo_orders", t0); return rows; }),
      readStillFrozenOpenOrders()
        .then(rows => { stillFrozenOpenOrdersOk = true; mark("sf_open_orders", tSfOpen); return rows; })
        .catch((e) => {
          console.warn("[dashboard] Still Frozen open orders lookup skipped:", e instanceof Error ? e.message : e);
          mark("sf_open_orders", tSfOpen);
          return [];
        }),
    ]);
    const openSfOrderKeys = new Set(
      stillFrozenOpenOrders
        .filter((sf) => !sf.details.cancelled)
        .map((sf) => normalizeOrderNumKey(sf.name))
        .filter(Boolean),
    );
    // Map Veeqo channel name → our internal Store.
    const channelToStore = (channelName: string | undefined) => {
      if (!channelName) return null;
      const low = channelName.toLowerCase();
      return (
        stores.find((s) => low.includes(s.name.toLowerCase())) ??
        // Fallback: match the first word
        stores.find((s) =>
          low.includes((s.name.split(/\s+/)[0] ?? "").toLowerCase())
        ) ??
        null
      );
    };

    // Veeqo's imported dispatch date may lag an Amazon promise change.
    // Match the open Amazon rows by their marketplace order ID in one query.
    const amazonOrderIds = [...new Set(veeqoOrders
      .filter(o => o.number && isAmazonShippingChannel(salesChannelKey(o.channel, o.channel_id)))
      .map(o => String(o.number)))];
    const amazonDeadlines = amazonOrderIds.length
      ? await prisma.amazonOrder.findMany({
          where: { amazonOrderId: { in: amazonOrderIds }, latestShipDate: { not: null } },
          select: { amazonOrderId: true, latestShipDate: true },
        })
      : [];
    const amazonShipBy = new Map(amazonDeadlines.map(o => [o.amazonOrderId, o.latestShipDate]));
    const todayYmd = todayPacific();

    const bypassAmazonCache = request?.nextUrl.searchParams.get("fresh") === "1";

    if (request?.nextUrl.searchParams.get("view") === "overview") {
      const { walmartShippedCustomerIds } = await walmartShippingState(veeqoOrders, mark);
      let activeOrders = veeqoOrders;
      // Check every Still Frozen order not confirmed in the live open-orders
      // list (or all of them if the open-orders list itself failed), so a
      // Shopify outage on one endpoint never disables cancellation filtering.
      const suspectedCancelled = veeqoOrders.filter((o) =>
        salesChannelKey(o.channel, o.channel_id) === "still-frozen" &&
        (!stillFrozenOpenOrdersOk ||
          !openSfOrderKeys.has(normalizeOrderNumKey(String(o.number ?? o.id)))),
      );
      if (suspectedCancelled.length > 0) {
        const cancelledIds = new Set<string>();
        await Promise.all(suspectedCancelled.map(async (o) => {
          const { stillFrozenCancelled } = await shippingGiftDetails(o, { skipCache: true });
          if (stillFrozenCancelled) cancelledIds.add(String(o.id));
        }));
        if (cancelledIds.size > 0) {
          activeOrders = veeqoOrders.filter((o) => !cancelledIds.has(String(o.id)));
        }
      }
      const overview = fulfilmentOverview(activeOrders, walmartShippedCustomerIds, channelToStore, amazonShipBy);
      const orderByVeeqoId = new Map(activeOrders.map((o) => [String(o.id), o]));
      const overviewAmazonLookups: Array<{ rowIndex: number; lookup: LiveAmazonLookupItem }> = [];
      overview.rows.forEach((row, rowIndex) => {
        if (row.marketplace !== "Amazon") return;
        const ord = orderByVeeqoId.get(row.veeqoId);
        const firstSellable = ord?.line_items?.[0]?.sellable;
        const sku = String(firstSellable?.sku_code ?? firstSellable?.sku ?? "").trim();
        const asin = extractAsinFromVeeqoSellable(firstSellable);
        if (!sku && !asin) return;
        const storeIdx =
          row.storeIndex ??
          inferAmazonStoreIndex(ord?.channel?.name ?? ord?.channel_name, ord?.channel?.type_code);
        overviewAmazonLookups.push({
          rowIndex,
          lookup: { storeIndex: storeIdx, sku: sku || null, asin, asinSource: "veeqo" },
        });
      });
      const [, liveOverviewCatalog] = await Promise.all([
        fillOverviewTypes(overview, activeOrders),
        overviewAmazonLookups.length > 0
          ? resolveLiveAmazonBuyerCatalog(
              overviewAmazonLookups.map((x) => x.lookup),
              { bypassCache: bypassAmazonCache },
            )
          : Promise.resolve(new Map()),
      ]);
      for (const { rowIndex, lookup } of overviewAmazonLookups) {
        const live = lookupLiveAmazonContent(liveOverviewCatalog, lookup);
        if (live?.title) {
          overview.rows[rowIndex].productName = live.title;
        }
      }
      return NextResponse.json(overview, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    // ── Bulk-fetch the tagged Veeqo products to figure out Frozen/Dry tags
    // without N requests. Dedupe by productId.
    const productIds = new Set<number>();
    for (const o of veeqoOrders) {
      for (const li of o.line_items ?? []) {
        const pid =
          li?.sellable?.product?.id ??
          li?.sellable?.product_id ??
          li?.sellable?.id;
        if (typeof pid === "number") productIds.add(pid);
      }
    }
    const idList = [...productIds];

    // Prisma ProductTypeOverride lookup — fast single query.
    const tOverrides = Date.now();
    const overrides = idList.length
      ? await prisma.productTypeOverride.findMany({
          where: { productId: { in: idList } },
        })
      : [];
    const overrideByPid = new Map(overrides.map((o) => [o.productId, o.type]));
    mark("db_overrides", tOverrides);

    // Fetch Veeqo product details for products without an override. Veeqo
    // rate-limits aggressively, so cap at 5 in flight — but as a SLIDING
    // window (workers drain a shared index) rather than fixed batches, so one
    // slow call no longer stalls the other 4 in its batch. Started here but
    // NOT awaited: it runs concurrently with the PackingProfile/SKU DB work and
    // the Walmart-PO resolution below, and is awaited once just before the
    // orders loop that actually reads `veeqoProductType` (line ~475). Cuts the
    // dashboard's network wall-clock from probe+walmart to roughly max(...).
    const idsToProbe = idList.filter((pid) => !overrideByPid.has(pid));
    const veeqoProductType = new Map<number, "Frozen" | "Dry" | null>();
    const PROBE_CONCURRENCY = 5;
    const productProbeDone = (async () => {
      let next = 0;
      const worker = async () => {
        while (next < idsToProbe.length) {
          const pid = idsToProbe[next++];
          try {
            const product: any = await getProduct(pid);
            veeqoProductType.set(pid, productTag(product?.tags));
          } catch {
            veeqoProductType.set(pid, null);
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(PROBE_CONCURRENCY, idsToProbe.length) },
          worker,
        ),
      );
    })();

    const productType = (pid: number | undefined): "Frozen" | "Dry" | null => {
      if (pid == null) return null;
      const o = overrideByPid.get(pid);
      if (o === "Frozen" || o === "Dry") return o;
      return veeqoProductType.get(pid) ?? null;
    };

    // ── Bulk-fetch PackingProfile rows for every signature we'll need.
    type LiteItem = {
      sku: string;
      asin: string | null;
      productId: number | null;
      productTitle: string;
      quantity: number;
      imageUrl: string | null;
    };
    // Veeqo's image URL lives in a different field per channel. Same multi-
    // path lookup as src/lib/veeqo/orders-procurement.ts:pickImageUrl. First
    // non-empty string wins.
    const pickImage = (li: any): string | null => {
      const s = li?.sellable ?? {};
      const p = s.product ?? {};
      const candidates: Array<unknown> = [
        s.image_url,
        s.main_image?.src,
        s.main_image?.url,
        p.main_image_src,
        p.main_image_url,
        p.image_url,
        p.images?.[0]?.src,
        p.images?.[0]?.url,
        p.images?.[0]?.image_url,
        p.images?.[0]?.src_thumbnail,
      ];
      for (const c of candidates) {
        if (typeof c === "string" && c.trim()) return c;
      }
      return null;
    };
    const orderItems = new Map<number | string, LiteItem[]>();
    const signatures = new Set<string>();
    const amazonLookupItems: LiveAmazonLookupItem[] = [];
    for (const o of veeqoOrders) {
      const chName: string = o.channel?.name ?? o.channel_name ?? "";
      const isAmazonOrder = isAmazonShippingChannel(salesChannelKey(o.channel, o.channel_id));
      const amzStoreIndex = isAmazonOrder
        ? (channelToStore(chName)?.storeIndex ?? inferAmazonStoreIndex(chName, o.channel?.type_code))
        : null;
      const items: LiteItem[] = (o.line_items ?? [])
        .map((li: any) => {
          const sellable = li?.sellable ?? {};
          const sku = String(sellable?.sku_code ?? sellable?.sku ?? "");
          const asin = isAmazonOrder ? extractAsinFromVeeqoSellable(sellable) : null;
          const productId =
            typeof sellable?.product?.id === "number"
              ? sellable.product.id
              : typeof sellable?.product_id === "number"
                ? sellable.product_id
                : typeof sellable?.id === "number"
                  ? sellable.id
                  : null;
          return {
            sku,
            asin,
            productId,
            // Veeqo keeps the pack size ("2-Pack Bundle") in the VARIANT
            // half of the name, so the master title alone would hide it.
            productTitle: buildVeeqoItemTitle(sellable) || sku,
            quantity: Number(li?.quantity ?? 1),
            imageUrl: pickImage(li),
          };
        })
        // Keep the line as long as it has a recognisable identity. SKU is
        // the cleanest key, but eBay listings often have NO SKU (Veeqo
        // shows "SKU: -" for them) — falling back to productId / title
        // keeps the row visible with image + name instead of dropping it
        // out of the dashboard entirely.
        .filter(
          (i: LiteItem) => i.sku || i.productId != null || i.productTitle,
        );
      orderItems.set(o.id, items);
      if (isAmazonOrder) {
        for (const it of items) {
          if (it.sku || it.asin) {
            amazonLookupItems.push({
              storeIndex: amzStoreIndex,
              sku: it.sku || null,
              asin: it.asin,
              asinSource: "veeqo",
            });
          }
        }
      }
      if (requiresPackingProfile(items)) {
        signatures.add(
          buildPackingSignature(
            items.map((i: LiteItem): OrderLineItem => ({
              sku: i.sku,
              quantity: i.quantity,
              fallbackId: i.productId,
            }))
          )
        );
      }
    }
    // Resolve live buyer-facing Amazon.com titles & MAIN images in parallel
    // with DB + Walmart + Veeqo product-tag probes so stale Veeqo photos/titles
    // never show up on Shipping Labels cards.
    const tAmazonCatalog = Date.now();
    const amazonCatalogDone = resolveLiveAmazonBuyerCatalog(amazonLookupItems, {
      bypassCache: bypassAmazonCache,
    }).then((map) => {
      mark("amazon_live_catalog", tAmazonCatalog);
      return map;
    });
    const tPacking = Date.now();
    const packingProfiles = signatures.size
      ? await prisma.packingProfile.findMany({
          where: { signature: { in: [...signatures] } },
        })
      : [];
    const profileBySig = new Set(packingProfiles.map((p) => p.signature));
    mark("db_packing", tPacking);

    // ── Lookup SKU rows so we know which orders are missing SKU data.
    const skuList = new Set<string>();
    for (const items of orderItems.values()) {
      for (const i of items) skuList.add(i.sku);
    }
    // Only membership is needed (skuByCode.has below), so select just the sku
    // column and build a Set — avoids materializing every column of every row.
    const tSku = Date.now();
    const skuRows = skuList.size
      ? await prisma.skuShippingData.findMany({
          where: { sku: { in: [...skuList] } },
          select: { sku: true },
        })
      : [];
    const skuByCode = new Set(skuRows.map((r) => r.sku));
    mark("db_sku", tSku);

    // ── Per-order classification + assembly ─────────────────────────────
    const { walmartPoByCustomer, walmartShippedCustomerIds } = await walmartShippingState(veeqoOrders, mark);
    // Ensure the Veeqo product-type probe (kicked off above, overlapping the
    // DB + Walmart work) has finished before the loop reads veeqoProductType.
    const tProbe = Date.now();
    await productProbeDone;
    mark("veeqo_product_probe_wait", tProbe);

    // Manual temperature class per SKU (topic 135). One batch read; the
    // manual class wins over the Veeqo tag on the card, exactly as in the
    // plan. A missing table / read error just leaves the old tag labels.
    const manualClassBySku = new Map<string, string>();
    const tTemp = Date.now();
    try {
      const allSkus = [
        ...new Set(
          [...orderItems.values()]
            .flat()
            .map((i) => (i.sku ?? "").trim())
            .filter(Boolean),
        ),
      ];
      if (allSkus.length > 0) {
        const rows = await prisma.skuTemperatureClass.findMany({
          where: { sku: { in: allSkus } },
          select: { sku: true, class: true },
        });
        for (const r of rows) manualClassBySku.set(r.sku, r.class);
      }
    } catch (e) {
      console.warn(
        "[dashboard] SkuTemperatureClass read failed:",
        e instanceof Error ? e.message : e,
      );
    }
    mark("db_temp_class", tTemp);

    const liveAmazonCatalog = await amazonCatalogDone;

    const orders = [];
    for (const o of veeqoOrders) {
      // Prune Walmart-direct rows that are already Shipped on Walmart's
      // side. Veeqo keeps them at `awaiting_fulfillment` (Walmart-direct
      // buy/ship bypasses Veeqo), so without this prune they keep
      // showing in the dashboard list AND inflate the sidebar count by
      // exactly the Walmart-Shipped delta. The DB status is refreshed
      // every 2h by orders-walmart-light.
      const veeqoNum = String(o.number ?? o.id);
      if (walmartShippedCustomerIds.has(veeqoNum)) continue;

      const channelName: string = o.channel?.name ?? o.channel_name ?? "";
      const channelKey = salesChannelKey(o.channel, o.channel_id);
      const tiktokStore = channelKey === "tiktok" ? resolveTikTokStoreFromVeeqoOrder(o) : null;
      // Non-Prisma channels (Still Frozen, NAN Health, TikTok Shop stores) must
      // never fall through to Prisma `channelToStore` first-word matching — e.g.
      // "Sirius TikTok" would otherwise collide with Walmart "SIRIUS TRADING…".
      const isNonPrismaChannel =
        channelKey === "still-frozen" || channelKey === "nan-health" || channelKey === "tiktok";
      const store = isNonPrismaChannel ? null : channelToStore(channelName);
      // Avoid collapsing unrelated non-Amazon channels (Still Frozen vs NAN Health
      // vs Salutem TikTok vs Sirius TikTok) into a single bucket.
      const storeId =
        store?.id ??
        (tiktokStore
          ? tiktokStoreConfig(tiktokStore).storeFilterId
          : channelKey === "still-frozen" || channelKey === "nan-health" || channelKey === "tiktok"
            ? channelKey
            : channelKey
              ? `channel:${channelKey}`
              : "unknown");
      const storeName =
        store?.name ??
        (tiktokStore
          ? tiktokStoreConfig(tiktokStore).shortName
          : channelKey === "still-frozen"
            ? "Still Frozen"
            : channelKey === "nan-health"
              ? "NAN Health"
              : channelKey === "tiktok"
                ? "TikTok Shop"
                : channelName || "Unknown");

      const { shipBy, estimated } = resolveShipBy(
        o, channelKey, amazonShipBy.get(veeqoNum),
      );
      const bucket = shipBy ? bucketForYmd(shipBy, todayYmd) : null;

      // Walmart-channel orders are always treated as Dry — Vladimir's
      // Walmart catalog has no frozen SKUs, the plan endpoint mirrors
      // this rule when picking rates, and the dashboard should match so
      // the Frozen/Dry/Untyped tabs don't show phantom "Untyped" rows
      // just because no operator ever tagged the Veeqo product.
      const walmartChannelForType =
        ((o.channel?.type_code as string | undefined) ?? "").toLowerCase() ===
        "walmart";

      const isAmazonOrder = isAmazonShippingChannel(channelKey);
      const amzStoreIndex = isAmazonOrder
        ? (store?.storeIndex ?? inferAmazonStoreIndex(channelName, o.channel?.type_code))
        : null;
      const items = orderItems.get(o.id) ?? [];
      const itemsWithType = items.map((i) => {
        const tagType = walmartChannelForType
          ? "Dry"
          : productType(i.productId ?? undefined);
        // Walmart stays Dry whatever the class (cold is forbidden there).
        const cls = cardItemClass({
          tagType,
          isWalmart: walmartChannelForType,
          sku: i.sku,
          manualBySku: manualClassBySku,
        });
        const live = isAmazonOrder
          ? lookupLiveAmazonContent(liveAmazonCatalog, {
              storeIndex: amzStoreIndex,
              sku: i.sku || null,
              asin: i.asin,
            })
          : null;
        return {
          sku: i.sku,
          productId: i.productId,
          productTitle: live?.title || i.productTitle,
          quantity: i.quantity,
          imageUrl: live?.mainImageUrl || i.imageUrl,
          knownType: cls.knownType,
          tempClass: cls.tempClass,
        };
      });

      // ── State classification ──
      let state: "bought" | "waiting_placed" | "need_attention" | "ready_to_buy";
      let needAttentionReason:
        | "no_type"
        | "mixed_order"
        | "frozen_walmart"
        | "no_packing"
        | "no_sku"
        | "budget"
        | "no_service"
        | "no_items"
        | null = null;

      const reqsProfile = requiresPackingProfile(
        items.map((i) => ({ sku: i.sku, quantity: i.quantity }))
      );
      const sig = reqsProfile
        ? buildPackingSignature(
            items.map((i) => ({
              sku: i.sku,
              quantity: i.quantity,
              fallbackId: i.productId,
            }))
          )
        : "";

      // Shopify channels are third-party clients (NAN health and similar)
      // whose products are already in our warehouse — they don't go
      // through the supplier-procurement workflow at all, so the Placed
      // gate is meaningless for them. Treat as Placed implicitly so the
      // rate row + Buy button appear immediately without an extra click.
      //
      // Walmart channels ALSO go through procurement (Vladimir confirmed
      // 2026-06-05): he procures bundled food items for Walmart-channel
      // orders the same way he does for Amazon. The earlier "Walmart
      // bypass" — added when we thought buying via Walmart's API meant
      // skipping procurement — let operators buy shipping labels for
      // orders whose items were never sourced. Removed; Walmart now
      // respects the Placed gate like every other own-brand channel.
      const orderTypeCodeForGate = (o.channel?.type_code as string | undefined)
        ?.toLowerCase() ?? "";
      // Unchanged on purpose: every Shopify channel (NAN Health and Still
      // Frozen) keeps skipping the gate, same as /api/shipping/plan.
      // Still Frozen is the exception (owner, 2026-12-01): its goods are never
      // in stock and are bought per order, so it waits for Placed like Amazon.
      const skipPlacedGate =
        orderTypeCodeForGate === "shopify" && channelKey !== "still-frozen";

      if (isBought(o)) {
        state = "bought";
      } else if (!isPlaced(o) && !skipPlacedGate) {
        state = "waiting_placed";
      } else {
        // Has Placed — needs to pass several gates.
        // `noType` is the "missing Frozen/Dry classification" gate. We
        // only enforce it on Amazon orders — that's the channel where the
        // 3-day food-safety rule matters. TikTok/eBay/Shopify in this op
        // ship Dry goods only (supplements, accessories), and the plan
        // endpoint mirrors this by defaulting their productType to Dry.
        //
        // Anchor the "is this Amazon?" decision on Veeqo's `type_code`
        // (already captured as orderTypeCodeForGate above) rather than
        // on the channel NAME — channel names can be operator-set
        // strings like "AMZ eBay" (an eBay listing under an AMZ
        // Commerce account) which would match a `.startsWith("amz")`
        // check and falsely flag every untagged eBay item as
        // need_attention=no_type. Merged Orders in Veeqo get
        // type_code="direct" but the underlying sources are Amazon,
        // so include that bucket too.
        const isAmazonOrder =
          orderTypeCodeForGate === "amazon" ||
          (channelName || "").toLowerCase() === "merged orders";
        const noType =
          isAmazonOrder && itemsWithType.some((i) => !i.knownType);
        const mixed = isMixedOrder(itemsWithType);
        const frozenWalmart = itemsWithType.some((i) =>
          isFrozenWalmart(channelName, i.knownType)
        );
        // Per-SKU SkuShippingData is only consulted when the order is
        // single-line single-qty (no PackingProfile required). For
        // multi-item orders the PackingProfile covers box+weight, so a
        // missing per-SKU row is fine — don't flag no_sku in that case.
        //
        // Also Amazon-only: for eBay/TikTok/Shopify/Etsy/direct, Vladimir
        // sets the package in Veeqo's own UI (allocation_package on the
        // allocation) and rates come from Veeqo against THAT package —
        // our SkuShippingData is unused for those channels. Flagging
        // no_sku on a non-Amazon row would falsely block a row Veeqo
        // can already quote.
        const needsProfileMissing =
          reqsProfile && !profileBySig.has(sig);
        const missingSku =
          isAmazonOrder &&
          !reqsProfile &&
          items.some((i) => !skuByCode.has(i.sku));

        // No readable items (Veeqo sent a broken item list, 2026-11-17) —
        // never "ready to buy": a label bought now would have no product
        // behind it and a guessed weight.
        const noItems =
          items.length === 0 || isMalformedVeeqoOrder(o, ITEM_FIELDS);

        if (noItems) {
          state = "need_attention";
          needAttentionReason = "no_items";
        } else if (frozenWalmart) {
          state = "need_attention";
          needAttentionReason = "frozen_walmart";
        } else if (mixed) {
          state = "need_attention";
          needAttentionReason = "mixed_order";
        } else if (noType) {
          state = "need_attention";
          needAttentionReason = "no_type";
        } else if (needsProfileMissing) {
          state = "need_attention";
          needAttentionReason = "no_packing";
        } else if (missingSku) {
          state = "need_attention";
          needAttentionReason = "no_sku";
        } else {
          state = "ready_to_buy";
        }
      }

      // Money fields Veeqo already gave us on each order. Cheap, no extra
      // API call needed — surface them so the row is informative without
      // touching /api/shipping/plan.
      const orderTotal =
        Number(o.total_price ?? o.subtotal_price ?? 0) || 0;
      const customerPaidShipping = Number(o.delivery_cost ?? 0) || 0;
      // The shipping speed the buyer actually selected/paid for, straight
      // from Veeqo's `delivery_method.name` ("Standard", "Expedited",
      // "Second Day", "Next Day", "FREE Economy", …). Shown next to the
      // customer-paid-shipping amount so the operator can see at a glance
      // when a customer bought a faster tier than Standard and the label
      // must match that promise. Null when Veeqo didn't carry one.
      const customerShippingService =
        (o.delivery_method?.name as string | undefined)?.trim() || null;

      // Shipping address — name/city/state — pulled from deliver_to so the
      // operator can sanity-check the destination on the row without
      // opening Veeqo. The row CHIP still shows only name/city/state (a
      // street address there would dox the order without helping any
      // decision), but street + ZIP now travel with the payload because
      // the page's smart search matches against them: looking an order up
      // by its ZIP or street is one of the things the operator does.
      const dt = o.deliver_to ?? {};
      const firstName = String(dt.first_name ?? "").trim();
      const lastName = String(dt.last_name ?? "").trim();
      const customerName =
        [firstName, lastName].filter(Boolean).join(" ") || null;
      const city = String(dt.city ?? "").trim() || null;
      const stateCode = String(dt.state ?? "").trim() || null;
      const shipToZip = String(dt.zip ?? "").trim() || null;
      const shipToAddress =
        [dt.address1, dt.address2]
          .map((p: unknown) => (typeof p === "string" ? p.trim() : ""))
          .filter(Boolean)
          .join(" ") || null;

      orders.push({
        orderId: String(o.id),
        orderNumber: String(o.number ?? o.id),
        storeId,
        storeName,
        channel: channelName || null,
        shipBy,
        shipByEstimated: estimated,
        timeBucket: bucket,
        // The Amazon/Walmart deliver-by deadline lives on Veeqo's `due_date`
        // (same field /api/shipping/plan reads). The other candidate names
        // we tried before (`deliver_no_later_than`, `expected_delivery_date`)
        // aren't populated, so the row showed "—" for every order.
        //
        // MUST be Pacific-normalized, exactly like `shipBy` above and like
        // the plan route's rate engine (`veeqoDateToLocal` = utcToPacificYMD).
        // Veeqo encodes the deadline as END-OF-DAY PACIFIC stored as next-day
        // `T06:59:59Z` (e.g. due "2026-06-17T06:59:59Z" = the Jun 16 PT
        // deadline). Sending the raw ISO let the UI string-slice it to the
        // UTC date (Jun 17) — a day LATER than the real deadline — so the
        // on-time/late badge compared a UTC-sliced deadline against the
        // Pacific EDD and read "on time" for orders that are actually late.
        // Normalizing here makes the displayed deadline identical to the one
        // the rate engine enforces.
        deliverBy: (() => {
          // TikTok stores its Ship-By SLA (`rts_sla_time`) in `due_date`, NOT a
          // delivery promise — treating it as `deliverBy` flags Ground labels as
          // "late by 5-6 days" on the card UI even when shipped ahead of Ship-By.
          const raw = isTikTokShippingChannel(channelKey)
            ? (o.deliver_no_later_than ?? o.expected_delivery_date ?? null)
            : (o.due_date ??
               o.deliver_no_later_than ??
               o.expected_delivery_date ??
               null);
          return raw ? utcToPacificYMD(raw) : null;
        })(),
        state,
        needAttentionReason,
        // "tag" | "notes" | null — which procurement signal made it Placed.
        // "notes" means the Veeqo tag is missing but every line is bought.
        placedVia: procurementPlacedSource(o),
        items: itemsWithType,
        packingSignature: reqsProfile ? sig : null,
        packingProfileFound: reqsProfile ? profileBySig.has(sig) : null,
        orderTotal,
        customerPaidShipping,
        customerShippingService,
        currency: o.currency_code ?? "USD",
        // Canonical sales channel key from @/lib/sales/channel-identity:
        // "amazon", "still-frozen", "nan-health", "walmart", "ebay",
        // "tiktok", "shopify" (unknown Shopify), "direct" (Merged), etc.
        channelKind: channelKey || null,
        tiktokStore,
        sourceSystem: "veeqo" as const,
        shopifyOrderId: null as string | null,
        shopifyFinancialStatus: null as string | null,
        shopifyFulfillmentStatus: null as string | null,
        shopifyRiskLevel: null as string | null,
        customerName,
        city,
        shipToState: stateCode,
        shipToZip,
        shipToAddress,
        // Buyer email — never rendered on the row, carried so the search
        // box can find an order by the address the customer wrote from.
        customerEmail:
          (typeof o.customer?.email === "string" && o.customer.email.trim()) ||
          (typeof dt.email === "string" && dt.email.trim()) ||
          null,
        // Walmart-direct flow markers (null/false for Amazon orders).
        isWalmart: walmartPoByCustomer.has(String(o.number ?? o.id)),
        walmartPurchaseOrderId:
          walmartPoByCustomer.get(String(o.number ?? o.id)) ?? null,
      });
    }

    const rawOrdersById = new Map(veeqoOrders.map((order) => [String(order.id), order]));
    const enrichedWithCancelled = await Promise.all(orders.map(async (order) => {
      const skipCache =
        order.channelKind === "still-frozen" &&
        (!stillFrozenOpenOrdersOk || !openSfOrderKeys.has(normalizeOrderNumKey(order.orderNumber)));
      const { stillFrozenLines, stillFrozenCancelled, ...gift } = await shippingGiftDetails(
        rawOrdersById.get(order.orderId),
        { skipCache },
      );
      if (stillFrozenCancelled) return null;
      // Fail closed: if Shopify cannot confirm a Still Frozen order's live
      // state, hold it out of ready_to_buy until Shopify is reachable.
      const heldForLookup =
        order.channelKind === "still-frozen" &&
        gift.stillFrozenUnavailable &&
        order.state === "ready_to_buy";
      // Untagged Still Frozen lines take their class from the product's
      // canon temp (Shopify custom.temp; the catalog has frozen AND chilled); SF-DLV is a service
      // line. Channel membership alone never sets a temperature.
      const items = order.channelKind === "still-frozen" && stillFrozenLines
        ? applyStillFrozenLineClasses(order.items, stillFrozenLines)
        : order.items;
      return applyStillFrozenSchedule(
        {
          ...order,
          ...gift,
          items,
          ...(heldForLookup ? { state: "need_attention" as const } : {}),
        },
        todayYmd,
      );
    }));
    const enrichedOrders = enrichedWithCancelled.filter(
      (order): order is NonNullable<typeof order> => order !== null,
    );

    // Reconcile open Still Frozen Shopify orders missing from Veeqo without
    // duplicating orders already present in Veeqo — including orders already
    // shipped in Veeqo whose tracking has not yet synced back to Shopify
    // (e.g. #1005 when Shopify fulfillment permissions are pending).
    const existingSfOrderNumbers = new Set(
      enrichedOrders
        .filter((o) => o.channelKind === "still-frozen")
        .map((o) => normalizeOrderNumKey(o.orderNumber)),
    );
    let missingSfOrders: ReturnType<typeof buildMissingStillFrozenOrders> = [];
    const unconfirmedSfOpen = stillFrozenOpenOrders.filter((sf) => {
      const key = normalizeOrderNumKey(sf.name);
      return Boolean(key) && !existingSfOrderNumbers.has(key);
    });
    if (unconfirmedSfOpen.length > 0) {
      const tSfVeeqo = Date.now();
      try {
        const allSfVeeqo = await fetchStillFrozenVeeqoOrders();
        for (const key of nonCancelledStillFrozenOrderNumbers(allSfVeeqo)) {
          existingSfOrderNumbers.add(key);
        }
        missingSfOrders = buildMissingStillFrozenOrders(
          stillFrozenOpenOrders,
          existingSfOrderNumbers,
          todayYmd,
        );
      } catch (e) {
        // Fail safe: if we cannot verify non-awaiting Veeqo statuses, skip
        // injecting shopify_only cards so already-shipped orders never bounce
        // back into the active Shipping queue as Awaiting Veeqo sync.
        console.warn(
          "[dashboard] Still Frozen all-status Veeqo check failed; skipping missing_in_veeqo reconciliation:",
          e instanceof Error ? e.message : e,
        );
      } finally {
        mark("sf_veeqo_all_status", tSfVeeqo);
      }
    }

    const allOrders = [...missingSfOrders, ...enrichedOrders];
    const finalTimeBuckets = recomputeTimeBuckets(allOrders);
    const storeBreakdown = recomputeStoreBreakdown(allOrders);

    mark("total", t0);
    console.log(`[timing] /api/shipping/dashboard ${JSON.stringify(timing)} orders=${allOrders.length} sfMissing=${missingSfOrders.length}`);
    const serverTiming = Object.entries(timing)
      .map(([k, v]) => `${k};dur=${v}`)
      .join(", ");
    return NextResponse.json({
      timing,
      refreshedAt,
      storeBreakdown,
      timeBuckets: finalTimeBuckets,
      orders: allOrders,
      // Commit the server runs — the page reloads itself when its own bundle
      // is older (see next.config.ts NEXT_PUBLIC_BUILD_SHA).
      buildSha: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    }, { headers: { "Server-Timing": serverTiming } });
  } catch (err) {
    console.error("[api/shipping/dashboard]", err);
    if (isVeeqoAuthError(err)) {
      return NextResponse.json(
        { error: VEEQO_KEY_REJECTED_MESSAGE },
        { status: 502 }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "dashboard failed" },
      { status: 500 }
    );
  }
}
