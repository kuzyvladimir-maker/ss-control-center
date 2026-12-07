import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { prisma, prismaBulk } from "@/lib/prisma";
import {
  fetchAllOrders,
  getProduct,
  getShippingRates,
  getRatesForShipDate,
  getRatesForLaterShipDay,
  veeqoDateToLocal,
  getTodayNY,
  updateOrderDispatchDate,
  updateAllocationPackage,
  normalizeShipToName,
} from "@/lib/veeqo";
import { buildVeeqoItemTitle } from "@/lib/veeqo/item-title";
import {
  isVeeqoAuthError,
  VEEQO_KEY_REJECTED_MESSAGE,
} from "@/lib/veeqo/client";
import { fetchSkuRows, type SkuRow } from "@/lib/sku-database";
import {
  buildPackingSignature,
  requiresPackingProfile,
} from "@/lib/shipping/packing-signature";
import { computeLabelDate, nextMondayFrom } from "@/lib/shipping/dates";
import { resolveBoxDimensions } from "@/lib/shipping/box-presets";
import { findShippedPackage } from "@/lib/shipping/package-history";
import { resolveDeliveryBy, TIKTOK_DELIVERY_WINDOW_DAYS } from "@/lib/shipping/delivery-by";
import {
  isOwnOneDayShipByChannel,
  isTikTokShippingChannel,
  resolveShipBy,
} from "@/lib/shipping/ship-by";
import { salesChannelKey } from "@/lib/sales/channel-identity";
import { normalizeChannelKind } from "@/lib/shipping-label-files";
import { computeFedexWeight } from "@/lib/shipping/fedex-weight";
import { mergeMissingRates } from "@/lib/shipping/rate-pool-merge";
import {
  retryIfEmptyRates,
  hasRates,
  effectiveBuyWeightLbs,
  alignRateToReweightedQuote,
} from "@/lib/shipping/plan-quote-helpers";
import {
  isProcurementPlaced,
  procurementPlacedSource,
} from "@/lib/procurement/placed";
import { isStillFrozenChannelOrder } from "@/lib/procurement/still-frozen";
import { getStillFrozenOrder } from "@/lib/still-frozen/order";
// The rate-choosing rules themselves live in one shared module, so the merged-
// group quote (/api/shipping/merge/rates) runs the identical algorithm instead
// of leaving the operator to eyeball a price list.
import {
  selectBestRate,
  frozenMaxCalDays,
  chooseTodayOrMonday,
  type VeeqoRate,
} from "@/lib/shipping/rate-selection";
// Temperature-aware engine (topic 135). Runs alongside the summer profile:
// "shadow" shows what it WOULD pick + the saving without changing the buy;
// "live" makes the buy use it; "summer" disables it entirely (rollback).
import {
  getRateProfile,
  resolveOrderClass,
  parseTempClass,
  coolerSizeFromBox,
  getRouteWeather,
  buildShadowResult,
  selectTempAwareRate,
  ICE_WEIGHT_PER_PIECE_LB,
  type EngineSkipReason,
  type CoolerSize,
  iceMarker,
  type ShadowResult,
  type RateProfile,
  type TempClass,
} from "@/lib/shipping/temp-class";

// Planning quotes carriers for every ready order (pooled, but still several
// seconds each) — on a busy morning that is a long invocation by nature. Make
// the ceiling explicit rather than inheriting a platform default that could
// truncate the plan halfway and leave the page showing rates for only some
// rows.
export const maxDuration = 300;

// (The Veeqo rate shape and the rate-choosing rules now live in
//  @/lib/shipping/rate-selection — imported above.)

// Destination ZIP for the temperature-aware weather lookup — same shape the
// Frozen Analytics pipeline reads (deliver_to / shipping_address, zip /
// postcode / postal_code), first 5 digits.
function pickDestZip(order: {
  deliver_to?: { zip?: string; postcode?: string; postal_code?: string } | null;
  shipping_address?: { zip?: string; postcode?: string; postal_code?: string } | null;
}): string | null {
  const a = order.deliver_to ?? order.shipping_address ?? null;
  if (!a) return null;
  const raw = String(a.zip ?? a.postcode ?? a.postal_code ?? "");
  const m = raw.match(/\d{5}/);
  return m ? m[0] : null;
}

// ── Day info ──
function getDayInfo(today: string) {
  const d = new Date(today + "T12:00:00");
  const dow = d.getDay();
  const isWeekend = dow === 0 || dow === 6;

  const actualShipDay = new Date(d);
  if (dow === 0) actualShipDay.setDate(actualShipDay.getDate() + 1);
  else if (dow === 6) actualShipDay.setDate(actualShipDay.getDate() + 2);

  const dispatchTarget = new Date(d);
  if (dow === 6) dispatchTarget.setDate(dispatchTarget.getDate() + 2);
  else if (dow === 0) dispatchTarget.setDate(dispatchTarget.getDate() + 1);

  return {
    today,
    dow,
    dayName: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][dow],
    isWeekend,
    actualShipDay: actualShipDay.toISOString().split("T")[0],
    dispatchTarget: dispatchTarget.toISOString().split("T")[0],
    dispatchTargetFormatted: dispatchTarget.toLocaleDateString("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
    }),
  };
}

// Run `fn` over `items` with at most `poolSize` concurrent executions.
// Used to parallelize the per-order rate pre-warm below without firing all
// requests at Veeqo at once (it rate-limits bursts). Each worker pulls the
// next index until the list is drained.
async function mapPool<T>(
  items: T[],
  poolSize: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let idx = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(poolSize, 1), items.length) },
    async () => {
      while (idx < items.length) {
        const i = idx++;
        await fn(items[i]);
      }
    }
  );
  await Promise.all(workers);
}


// ── Main handler ──
export async function GET(request: NextRequest) {
  try {
    // Optional CSV filter — `?orderIds=…` re-runs plan formation only for
    // the listed Veeqo order ids. Used by the rebuilt Shipping Labels UI
    // when an individual card needs to be refreshed after the operator
    // resolves its classification / packing profile.
    const orderIdsParam = request.nextUrl?.searchParams.get("orderIds");
    const orderIdFilter = orderIdsParam
      ? new Set(
          orderIdsParam.split(",").map((s) => s.trim()).filter(Boolean)
        )
      : null;

    // Optional `?shipDate=YYYY-MM-DD` — the operator manually picked a
    // physical dispatch day (inline card picker / rate modal). When set we
    // quote EVERY filtered order at exactly that day (PUT dispatch → live
    // re-quote → restore) and SKIP the auto Monday-shift — they chose the
    // day, so we honour it and just recompute the best rate for it. Only
    // honoured alongside an orderIds filter (it's a per-card refresh, never
    // the full-dashboard pass). Absent ⇒ zero behaviour change.
    const shipDateParam = request.nextUrl?.searchParams.get("shipDate");
    const shipDateOverride =
      orderIdFilter && shipDateParam && /^\d{4}-\d{2}-\d{2}$/.test(shipDateParam)
        ? shipDateParam
        : null;

    const today = getTodayNY();
    const dayInfo = getDayInfo(today);
    const { isWeekend: weekend, actualShipDay, dispatchTarget } = dayInfo;
    const nowNY = new Date(
      new Date().toLocaleString("en-US", { timeZone: "America/New_York" })
    );
    const isAfterNoon = nowNY.getHours() >= 12;

    // Stage timings (owner 2026-10-26: "/shipping is very slow"): summed per
    // stage across all orders (parallel work adds up beyond wall time),
    // returned in debug.timing and logged.
    const tPlan = Date.now();
    const tStage: Record<string, number> = {};
    const timed = async <T,>(k: string, p: Promise<T>): Promise<T> => {
      const t = Date.now();
      try {
        return await p;
      } finally {
        tStage[k] = (tStage[k] ?? 0) + (Date.now() - t);
      }
    };
    // Rate-selection profile (topic 135). "summer" = the engine is OFF (pure
    // Master Prompt v3.5). Read once per pass (60s cached inside).
    const rateProfile: RateProfile = await getRateProfile(prisma);
    const tempEngineOn = rateProfile !== "summer";

    const orders = await timed("veeqo_orders", fetchAllOrders());

    let skuDatabase: SkuRow[] = [];
    // SKU data lives in the internal DB (SkuShippingData) since the
    // 2026-05-12 Google Sheets migration. A non-empty skuLoadError almost
    // always means a DB connectivity issue. Only the first-line SKU of each
    // order is ever read below, so fetch just those rows — the whole-table
    // pull took 39–41 s on a cold instance (2026-10-26).
    let skuLoadError: string | null = null;
    try {
      skuDatabase = await timed(
        "db_sku_database",
        fetchSkuRows(
          orders.map(
            (o: { line_items?: { sellable?: { sku_code?: string; sku?: string } }[] }) =>
              o.line_items?.[0]?.sellable?.sku_code || o.line_items?.[0]?.sellable?.sku || "",
          ),
        ),
      );
    } catch (e) {
      skuLoadError = e instanceof Error ? e.message : String(e);
      console.error("Failed to fetch SKU database:", e);
    }
    const skuConfigStatus = skuLoadError ? "load-failed" : "ok";

    // Pull pending FrozenRiskAlert rows for every order we're about to
    // quote, keyed by Veeqo order number — selectBestRate uses the
    // riskLevel to tighten the Frozen calendar-day cap from 3 to 2
    // when an order is `critical` (Master Prompt v3.4 §5). One round
    // trip up front beats N queries inside the loop. Multiple alerts
    // per order can exist (different ship dates); we keep the highest
    // riskLevel so the cap conservatively reflects the worst forecast.
    const orderNumbersForRisk: string[] = orders
      .map((o: { number?: string | number }) => String(o.number ?? "").trim())
      .filter(Boolean);
    const frozenRiskByOrderNumber = new Map<string, string>();
    if (orderNumbersForRisk.length > 0) {
      try {
        const alertRows = await prisma.frozenRiskAlert.findMany({
          where: {
            orderId: { in: orderNumbersForRisk },
            status: "pending",
          },
          select: { orderId: true, riskLevel: true },
        });
        // Rank order matches LEVEL_ORDER in src/lib/frozen-analytics/rules-engine.ts.
        const RANK: Record<string, number> = {
          ok: 0, low: 1, medium: 2, high: 3, critical: 4,
        };
        for (const row of alertRows) {
          const lv = (row.riskLevel ?? "").toLowerCase();
          const cur = frozenRiskByOrderNumber.get(row.orderId);
          if (!cur || (RANK[lv] ?? -1) > (RANK[cur] ?? -1)) {
            frozenRiskByOrderNumber.set(row.orderId, lv);
          }
        }
      } catch (e) {
        // Non-fatal — falls back to the standard ≤3-day cap.
        console.warn(
          "[plan] frozenRiskAlert lookup failed:",
          e instanceof Error ? e.message : e,
        );
      }
    }

    // Debug
    const debug = {
      totalFromVeeqo: orders.length,
      today,
      dispatchTarget,
      dayName: dayInfo.dayName,
      isWeekend: weekend,
      isAfterNoon,
      skuCount: skuDatabase.length,
      skuLoadError,
      skuConfigStatus,
      filters: {
        afterPlacedTag: 0,
        afterDispatchDate: 0,
        afterChannel: 0,
        afterWalmartWeekend: 0,
        afterDuplicateCheck: 0,
      },
      sampleOrders: orders.slice(0, 5).map(
        (o: {
          number: string;
          dispatch_date: string;
          tags: { name: string }[];
          channel: { name: string; type_code: string };
          status: string;
          employee_notes: string;
        }) => ({
          number: o.number,
          dispatch_date_raw: o.dispatch_date,
          dispatch_date_converted: o.dispatch_date
            ? veeqoDateToLocal(o.dispatch_date)
            : null,
          tags: (o.tags || []).map((t: { name: string }) => t.name),
          channel: o.channel?.name || "unknown",
          channelType: o.channel?.type_code || "unknown",
          status: o.status,
          hasPlacedTag: (o.tags || []).some(
            (t: { name: string }) => t.name === "Placed"
          ),
          placedSource: procurementPlacedSource(o),
          hasLabelPurchased: (o.employee_notes || "").includes(
            "Label Purchased"
          ),
        })
      ),
    };

    const planItems: Array<{
      orderNumber: string; orderId: string; channel: string;
      channelKind: string; product: string;
      sku: string; qty: number; productType: string; _productId: number | null;
      weight: number | null; boxSize: string | null; budgetMax: number | null;
      carrier: string | null; service: string | null; price: number | null;
      edd: string | null; deliveryBy: string;
      // v3.3 dual-date model (§0.1):
      //   labelDate         = date Amazon sees on the printed label
      //   physicalShipDate  = day warehouse hands package to carrier
      //   shipDateTrickApplied = true when these two diverge (Frozen
      //     Monday-shift) — used by UI to flag the card and by buy
      //     flow to know the dispatch_date dance is needed.
      // `actualShipDay` is kept around for backward-compat with the
      // existing DB column + readers; new code should prefer
      // `physicalShipDate`.
      labelDate: string;
      physicalShipDate: string;
      shipDateTrickApplied: boolean;
      actualShipDay: string;
      notes: string | null; status: string;
      allocationId: string | null; carrierId: string | null;
      remoteShipmentId: string | null; serviceType: string | null;
      subCarrierId: string | null; serviceCarrier: string | null;
      totalNetCharge: string | null; baseRate: string | null;
      // Temperature-aware engine (topic 135). `tempClass` is the resolved
      // class shown as the card chip; `shadow` is what the new logic would do
      // + the saving (present whenever the engine is on and the order is cold).
      tempClass: string | null;
      tempClassSource: string | null;
      walmartColdConflict: boolean;
      shadow: ShadowResult | null;
      // Set only when Veeqo ignored the ship day: the pickup day the carrier's
      // (unchanged) EDDs really count from. The card measures "N days" from it
      // and flags the quote instead of us moving the carrier's date.
      quoteAnchorDay: string | null;
      // Why the temperature engine did NOT run for a cold order (null when it
      // ran, or for Dry). Shown on the card instead of a generic message.
      engineSkip: EngineSkipReason | null;
    }> = [];

    // ── Pre-warm rate quotes in parallel ──────────────────────────────────
    // The dominant per-order latency in the loop below is the sequential
    // `getShippingRates` round-trip — with N ready orders that was N calls in
    // series (the source of the "shipping page is slow" lag). Fetch them
    // concurrently up front, keyed by allocationId, so the loop reads from
    // this cache instead of awaiting. Purely an optimization: the loop falls
    // back to a direct fetch on any cache miss, so the result is identical
    // even if these gates ever drift from the loop's. The Frozen Monday-shift
    // refetch is deliberately NOT cached — it mutates dispatch_date first and
    // must quote live.
    // Memoize Still Frozen Shopify lookups per request so both the prewarm/ship-by
    // gate (customer-scheduled shipDate) and the cancellation check reuse one call.
    const sfOrderPromises = new Map<
      string,
      Promise<Awaited<ReturnType<typeof getStillFrozenOrder>>>
    >();
    const loadStillFrozenOrder = (order: (typeof orders)[number]) => {
      const key = String(order.id);
      let p = sfOrderPromises.get(key);
      if (!p) {
        p = timed("still_frozen_order", getStillFrozenOrder(order));
        sfOrderPromises.set(key, p);
      }
      return p;
    };

    const ratesByAlloc = new Map<
      string,
      Awaited<ReturnType<typeof getShippingRates>>
    >();
    {
      const warmAllocIds = new Set<string>();
      for (const order of orders) {
        if (orderIdFilter && !orderIdFilter.has(String(order.id))) continue;
        const ct = (order.channel?.type_code || "").toLowerCase();
        if (ct === "walmart") continue; // Walmart quotes via its own path
        const placed =
          isProcurementPlaced(order) ||
          (ct === "shopify" && !isStillFrozenChannelOrder(order));
        if (!placed) continue;
        const warmChannel =
          salesChannelKey(order.channel, order.channel_id) || ct;
        let warmShipBy: string | null;
        if (isStillFrozenChannelOrder(order)) {
          let sfScheduled: string | null = null;
          try {
            sfScheduled = (await loadStillFrozenOrder(order))?.shipDate ?? null;
          } catch {
            // Fail closed later inside the main loop; do not drop warmup blindly.
          }
          warmShipBy = sfScheduled ?? resolveShipBy(order, warmChannel).shipBy;
        } else if (isOwnOneDayShipByChannel(warmChannel)) {
          warmShipBy = resolveShipBy(order, warmChannel).shipBy;
        } else {
          warmShipBy = order.dispatch_date
            ? veeqoDateToLocal(order.dispatch_date)
            : null;
        }
        if (!orderIdFilter && (!warmShipBy || warmShipBy !== dispatchTarget))
          continue;
        if (String(order.status ?? "").toLowerCase() === "shipped") continue;
        const allocId = order.allocations?.[0]?.id;
        if (allocId) warmAllocIds.add(String(allocId));
      }
      await mapPool([...warmAllocIds], 6, async (id) => {
        try {
          ratesByAlloc.set(id, await getShippingRates(id));
        } catch {
          // Leave uncached — the loop's direct fetch re-runs it and surfaces
          // the real error in context.
        }
      });
    }

    // Process orders concurrently. Each order now ALWAYS runs the Frozen
    // Monday re-quote (mutate dispatch_date → re-quote → restore, ~1.5s of
    // Veeqo round-trips), so a sequential loop would stack that per Frozen
    // row and make the page crawl. A bounded pool overlaps them. Safe to
    // parallelize: the only cross-order writes are `planItems.push` (order-
    // independent — the response is keyed by orderNumber) and the atomic
    // `debug.filters.*++` counters; selectBestRate no longer uses a module
    // global, and each order mutates only its OWN allocation/dispatch_date.
    // Kept modest (5) to stay under Veeqo's burst rate-limit given the extra
    // dispatch-date writes the Monday dance adds on top of the dim push.
    const PLAN_LOOP_CONCURRENCY = 5;
    await mapPool(orders, PLAN_LOOP_CONCURRENCY, async (order) => {
      // When the caller passed an explicit orderIds filter, only process
      // those rows (lets the UI cheap-refresh a single card).
      if (orderIdFilter && !orderIdFilter.has(String(order.id))) return;

      // Shopify channels are third-party clients (NAN health and similar)
      // whose products live in our warehouse — they skip the supplier-
      // procurement workflow, so the Placed tag never gets set on them
      // and the dashboard treats them as Placed implicitly. Mirror that
      // here so /api/shipping/plan also rate-quotes them without the gate.
      const planChannelType = (order.channel?.type_code || "").toLowerCase();
      // Still Frozen is bought per order, so it keeps the Placed gate
      // (owner, 2026-12-01); NAN Health stock already sits in our warehouse.
      const planIsShopify =
        planChannelType === "shopify" && !isStillFrozenChannelOrder(order);
      // Tag OR all-lines-bought notes block — same rule as the dashboard
      // and Procurement (src/lib/procurement/placed.ts).
      const hasPlaced = isProcurementPlaced(order);
      if (!hasPlaced && !planIsShopify) return;
      debug.filters.afterPlacedTag++;

      const planChannelKey =
        salesChannelKey(order.channel, order.channel_id) || planChannelType;
      let sfPrefetched: Awaited<ReturnType<typeof getStillFrozenOrder>> = null;
      let sfPrefetchError: unknown = null;
      let shipBy: string | null;
      if (isStillFrozenChannelOrder(order)) {
        try {
          sfPrefetched = await loadStillFrozenOrder(order);
        } catch (e) {
          sfPrefetchError = e;
        }
        shipBy =
          sfPrefetched?.shipDate ?? resolveShipBy(order, planChannelKey).shipBy;
      } else if (isOwnOneDayShipByChannel(planChannelKey)) {
        shipBy = resolveShipBy(order, planChannelKey).shipBy;
      } else {
        shipBy = order.dispatch_date
          ? veeqoDateToLocal(order.dispatch_date)
          : null;
      }
      // The orderIds filter overrides the "today only" gate so refreshes
      // work for orders that aren't on today's dispatch date (e.g. a card
      // the operator just changed packing for). If Still Frozen lookup failed,
      // keep the order so the fail-closed error handler below reports it.
      if (!orderIdFilter && !sfPrefetchError && (!shipBy || shipBy !== dispatchTarget)) return;
      debug.filters.afterDispatchDate++;

      const channel = order.channel?.name || "";
      const channelType = (order.channel?.type_code || "").toLowerCase();
      // Veeqo-merged orders get channel.name = "Merged Orders" and
      // channel.type_code = "direct" — but the underlying source orders are
      // always Amazon (Walmart orders can't be merged in Veeqo), and we buy
      // labels for them through the same Amazon Buy Shipping path. Treat
      // the merge bucket as Amazon-equivalent.
      const isMergedAmazon = channel === "Merged Orders";
      const isAmazon = channelType === "amazon" || isMergedAmazon;
      const isWalmart = channelType === "walmart";
      const isTikTok = isTikTokShippingChannel(planChannelKey);
      // Still Frozen is our own cold-chain store: its orders are packed and
      // rate-picked exactly like frozen Amazon orders (owner, 2026-12-01) —
      // our catalog box/weight, date-anchored quotes, the temperature engine.
      // Only the Amazon-specific parts stay Amazon-only (marketplace deadline,
      // Monday shift: a Still Frozen customer is waiting for the parcel).
      const isStillFrozen = !isAmazon && !isWalmart && isStillFrozenChannelOrder(order);
      const ownColdChain = isAmazon || isStillFrozen;
      // Everything else (eBay, TikTok, Shopify, Etsy, direct…) rate-shops
      // through Veeqo just like Amazon — same /shipping/rates endpoint,
      // same selectBestRate logic. We default to the Amazon-style path
      // for them so a new marketplace works out of the box without a
      // dedicated branch here. (Walmart still uses its own /walmart/rates
      // flow because Buy-with-Walmart bypasses Veeqo entirely.)
      if (!channelType && !isMergedAmazon) {
        // No channel info at all — skip (defensive; in practice every
        // Veeqo order has a channel).
        return;
      }
      debug.filters.afterChannel++;

      if (isWalmart && weekend) return;
      debug.filters.afterWalmartWeekend++;

      // Duplicate-purchase guard: trust Veeqo's order.status, NOT the
      // "Label Purchased" employee note. The note is append-only in
      // Veeqo (see veeqo-api-quirks §3), so a cancelled-and-refunded
      // label still leaves the note in place — using the note made
      // cancelled orders permanently invisible to /plan. Veeqo's status
      // is set to "shipped" on label purchase and reverts to
      // "awaiting_fulfillment" when the label is cancelled — exactly
      // the signal we want.
      const orderStatus = String(order.status ?? "").toLowerCase();
      if (orderStatus === "shipped") return;
      debug.filters.afterDuplicateCheck++;

      // Skip Still Frozen orders already cancelled/refunded in Shopify even if
      // Veeqo's copy is still awaiting_fulfillment. Fail closed if Shopify
      // cannot be reached so a cancelled order is never rated as ready to buy.
      let stillFrozenDetails: Awaited<ReturnType<typeof getStillFrozenOrder>> = null;
      let stillFrozenLookupError: string | null = null;
      if (isStillFrozen) {
        try {
          if (sfPrefetchError) throw sfPrefetchError;
          stillFrozenDetails = sfPrefetched ?? (await loadStillFrozenOrder(order));
          if (stillFrozenDetails?.cancelled) return;
        } catch (e) {
          console.warn(
            `[plan] ${order.number} Still Frozen order lookup failed:`,
            e instanceof Error ? e.message : e,
          );
          stillFrozenLookupError =
            "Could not verify Still Frozen order status in Shopify. Refresh and try again.";
        }
      }

      // ── Product type ──
      let productType = "Unknown";
      let stopReason: string | null = stillFrozenLookupError;
      // Veeqo tags of the first line's product (re-used by the class resolver)
      // and whether the only problem is "no Frozen/Dry tag" — live mode
      // resolves that to FROZEN instead of stopping (owner, 2026-10-23).
      let firstLineTags: string[] = [];
      let missingTagStop = false;
      // Lines that carry a temperature. The Still Frozen delivery line
      // (SF-DLV-…: cooler + gel ice) is a service line with no class of its
      // own, so it must not decide the order's type.
      const classLineItems: typeof order.line_items = isStillFrozen
        ? (order.line_items ?? []).filter(
            (li: { sellable?: { sku_code?: string; sku?: string } }) =>
              !/^SF-DLV-/i.test(String(li?.sellable?.sku_code ?? li?.sellable?.sku ?? "").trim()),
          )
        : order.line_items ?? [];
      const productId: number | null =
        classLineItems?.[0]?.sellable?.product?.id || null;

      if (isWalmart) {
        productType = "Dry";
      } else {
        // Check local override first (set via "Set Frozen/Dry" button)
        let localOverride: string | null = null;
        if (productId) {
          const override = await timed("db_type_override", prisma.productTypeOverride.findUnique({
            where: { productId },
          }));
          if (override) localOverride = override.type;
        }

        if (localOverride) {
          productType = localOverride;
        } else {
          try {
            if (productId) {
              const product = await timed("veeqo_product", getProduct(productId));
              const tagNames = (product.tags || []).map(
                (t: { name?: string } | string) =>
                  (typeof t === "string" ? t : t.name || "").toLowerCase()
              );
              firstLineTags = tagNames;
              if (tagNames.some((t: string) => t.includes("frozen"))) {
                productType = "Frozen";
              } else if (
                tagNames.some((t: string) => parseTempClass(t) === "CHILLED")
              ) {
                // chilled / refrigerated is cold chain everywhere the old
                // Frozen/Dry type is read (owner, 2026-10-23): it must never
                // fall into the "Missing Frozen/Dry tag" stop below.
                productType = "Frozen";
              } else if (tagNames.some((t: string) => t.includes("dry"))) {
                productType = "Dry";
              } else if (!ownColdChain) {
                // TikTok / eBay / Shopify / direct — these channels only
                // sell Dry goods (supplements, accessories) in this op;
                // the Frozen/Dry classification gate exists for Amazon's
                // food-safety 3-day rule and isn't meaningful here. Default
                // to Dry instead of stopping the plan; the operator can
                // still flip to Frozen manually via Set Frozen/Dry if a
                // frozen item ever ships on these channels.
                productType = "Dry";
              } else {
                stopReason = `Missing Frozen/Dry tag (tags: ${tagNames.join(", ") || "none"})`;
                missingTagStop = true;
              }
            } else if (!isAmazon) {
              // Non-Amazon order with no product_id resolved (Veeqo
              // sometimes returns eBay/TikTok line_items in a different
              // shape) — still safe to assume Dry.
              productType = "Dry";
            } else {
              stopReason = "No product_id in line_items";
            }
          } catch (e) {
            stopReason = `Could not fetch product tags: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
      }

      // ── Temperature class (topic 135) ──
      // Resolve the order's class (strictest across lines) when the engine is
      // on. The MANUAL SkuTemperatureClass per SKU wins; lines without one fall
      // back to the Frozen/Dry productType just computed. Walmart → DRY, with a
      // conflict flag if a cold SKU slipped onto a Walmart order.
      let tempClass: string | null = null;
      let tempClassSource: string | null = null;
      let walmartColdConflict = false;
      if (tempEngineOn) {
        try {
          // Every line gets ITS OWN legacy override and tags — the old code
          // read only line 1, so a dry item listed first shipped a frozen box
          // as Dry. Line 1's tags were already fetched above.
          type ClassLine = {
            sellable?: {
              sku_code?: string;
              sku?: string;
              product_id?: number;
              product?: { id?: number };
            };
          };
          const rawLines: ClassLine[] = classLineItems ?? [];
          const lineProductIds = rawLines.map(
            (li) => li?.sellable?.product?.id ?? li?.sellable?.product_id ?? null,
          );
          const ids = [
            ...new Set(lineProductIds.filter((x): x is number => typeof x === "number")),
          ];
          const legacyByProduct = new Map<number, string>();
          if (ids.length > 0) {
            const rows = await timed("db_type_override", prisma.productTypeOverride.findMany({
              where: { productId: { in: ids } },
              select: { productId: true, type: true },
            }));
            for (const r of rows) legacyByProduct.set(r.productId, r.type);
          }
          const classInput = await Promise.all(
            (rawLines.length ? rawLines : [{} as ClassLine]).map(async (li, i) => {
              const pid = lineProductIds[i] ?? null;
              const legacy = pid != null ? legacyByProduct.get(pid) ?? null : null;
              let tags: string[] = i === 0 ? firstLineTags : [];
              if (i > 0 && !legacy && pid != null && !isWalmart) {
                try {
                  const p = await timed("veeqo_product", getProduct(pid));
                  tags = (p.tags || []).map((t: { name?: string } | string) =>
                    (typeof t === "string" ? t : t.name || "").toLowerCase(),
                  );
                } catch {
                  /* unknown → resolver falls back to FROZEN (strict) */
                }
              }
              return {
                sku: String(li?.sellable?.sku_code ?? li?.sellable?.sku ?? ""),
                legacyType: legacy,
                tags,
              };
            }),
          );
          const oc = await timed("temp_class", resolveOrderClass(prisma as never, classInput, {
            isWalmart,
          }));
          tempClass = oc.tempClass;
          // "default" = some line had no class at all → the card says
          // "type unknown → treated as Frozen" (owner, 2026-10-23).
          tempClassSource =
            oc.perLine.find((l) => l.source === "manual")?.source ??
            (oc.unknownAny ? "default" : oc.perLine[0]?.source ?? null);
          walmartColdConflict = oc.walmartColdConflict;
          // LIVE only: the resolved class drives the buy. Strictest line wins
          // (a mixed order with any cold item is cold chain), a manual DRY
          // makes it Dry, and an untagged SKU is FROZEN instead of a stop.
          // Shadow/summer keep the old first-line Frozen/Dry type untouched.
          // Still Frozen takes the strictest class in every profile: a dry
          // item listed first must never ship a frozen box on a Dry rate.
          if ((rateProfile === "live" || isStillFrozen) && !isWalmart) {
            productType = oc.tempClass === "DRY" ? "Dry" : "Frozen";
            if (missingTagStop) {
              stopReason = null;
              missingTagStop = false;
            }
          }
        } catch (e) {
          console.warn(
            `[temp-class] ${order.number} class resolve failed:`,
            e instanceof Error ? e.message : e,
          );
        }
      }

      // Engine off ("summer") reads only the first line. For a mixed Still
      // Frozen order that is not enough: any other line that is not tagged dry
      // makes the whole box cold chain.
      if (isStillFrozen && !tempEngineOn && productType === "Dry") {
        for (const li of (classLineItems ?? []).slice(1)) {
          const pid = li?.sellable?.product?.id ?? li?.sellable?.product_id ?? null;
          let dry = false;
          try {
            const p = pid != null ? await timed("veeqo_product", getProduct(pid)) : null;
            dry = (p?.tags || []).some((t: { name?: string } | string) =>
              parseTempClass(typeof t === "string" ? t : t.name || "") === "DRY");
          } catch {
            /* unknown → cold chain */
          }
          if (!dry) {
            productType = "Frozen";
            break;
          }
        }
      }

      // ── SKU lookup OR PackingProfile lookup for multi-item orders ──
      //
      // Single-line + qty=1 → use SkuShippingData (per-SKU box+weight).
      // Multi-line OR qty>1  → use PackingProfile keyed by composition
      //                        signature. Profile is set up once by the
      //                        operator via /api/shipping/packing-profile.
      const orderLines: Array<{
        sku: string;
        quantity: number;
        fallbackId: number | null;
      }> = (order.line_items ?? [])
        .map(
          (li: {
            sellable?: {
              sku_code?: string;
              sku?: string;
              id?: number;
              product_id?: number;
              product?: { id?: number };
            };
            quantity?: number;
          }) => ({
            sku: String(li?.sellable?.sku_code ?? li?.sellable?.sku ?? ""),
            quantity: Number(li?.quantity ?? 1),
            // Same fallback the dashboard uses (sellable.product.id ??
            // product_id ?? sellable.id) so SKU-less Shopify/eBay lines key on
            // a stable id and match the saved packing profile.
            fallbackId:
              (typeof li?.sellable?.product?.id === "number"
                ? li.sellable.product.id
                : typeof li?.sellable?.product_id === "number"
                  ? li.sellable.product_id
                  : typeof li?.sellable?.id === "number"
                    ? li.sellable.id
                    : null),
          }),
        )
        // Keep a line if it has EITHER a SKU or a fallback id — dropping
        // SKU-less lines here made requiresPackingProfile() see an empty list.
        .filter(
          (i: { sku: string; quantity: number; fallbackId: number | null }) =>
            i.sku || i.fallbackId != null,
        );

      const firstSku =
        order.line_items?.[0]?.sellable?.sku_code ||
        order.line_items?.[0]?.sellable?.sku ||
        "";
      let skuWeight: number | null = null;
      let skuBoxSize: string | null = null;
      // Same sku / title / qty strings the plan row stores below, so a past
      // bought row of this order shape matches exactly.
      const historySku = (order.line_items ?? [])
        .map((li: { sellable?: { sku_code?: string; sku?: string } }) =>
          li?.sellable?.sku_code || li?.sellable?.sku || "")
        .join("; ");
      const historyProduct = (order.line_items ?? [])
        .map((li: { sellable: unknown }) => buildVeeqoItemTitle(li.sellable as never))
        .join("; ");
      const historyQty =
        (order.line_items ?? []).reduce(
          (sum: number, li: { quantity: number }) => sum + li.quantity,
          0,
        ) || 1;
      const shippedPackageFor = async () => {
        try {
          return await findShippedPackage(prisma as never, {
            sku: historySku,
            product: historyProduct,
            qty: historyQty,
          });
        } catch (e) {
          console.warn(`[plan] ${order.number} package history lookup failed:`, e instanceof Error ? e.message : e);
          return null;
        }
      };

      if (requiresPackingProfile(orderLines)) {
        const signature = buildPackingSignature(orderLines);
        const profile = await timed("db_packing", prisma.packingProfile.findUnique({
          where: { signature },
        }));
        // No profile yet → reuse the box/weight of a label we already
        // bought for this exact composition (see package-history.ts), and
        // save it as the profile so the next order doesn't need the lookup.
        const shipped = profile ? null : await timed("db_package_history", shippedPackageFor());
        if (!profile && shipped) {
          skuWeight = shipped.weight;
          skuBoxSize = shipped.boxSize;
          try {
            await prisma.packingProfile.create({
              data: {
                signature,
                description: historyProduct,
                boxSize: shipped.boxSize,
                weight: shipped.weight,
                // FedEx One Rate declared weight, +20% (fedex-weight.ts).
                weightFedex: computeFedexWeight(shipped.weight),
                itemCount: orderLines.length,
                totalQty: historyQty,
                source: "history",
              },
            });
          } catch (e) {
            console.warn(`[plan] ${order.number} history profile save failed:`, e instanceof Error ? e.message : e);
          }
        } else if (!profile) {
          stopReason = `Multi-item order — no PackingProfile for "${signature}"`;
        } else {
          skuWeight = profile.weight;
          skuBoxSize = profile.boxSize;
        }
      } else {
        let skuData = skuDatabase.find((r) => r.sku === firstSku) || null;
        // Empty / incomplete catalog row (thousands were created blank by the
        // COGS identify script) → reuse the package of a label we already
        // bought for this SKU or this exact listing title, and write it back
        // so the SKU is complete from now on. Amazon only: other channels
        // quote from the package already set in Veeqo.
        if (!stopReason && ownColdChain && !skuData?.hasCompleteData) {
          const shipped = await timed("db_package_history", shippedPackageFor());
          const dims = shipped ? resolveBoxDimensions(shipped.boxSize) : null;
          if (shipped && dims) {
            skuData = {
              ...(skuData ?? {
                sku: firstSku,
                productTitle: historyProduct,
                marketplace: isStillFrozen ? "Still Frozen" : "Amazon",
                category: "",
                weightFedex: null,
              }),
              weight: skuData?.weight ?? shipped.weight,
              length: skuData?.length ?? dims.length,
              width: skuData?.width ?? dims.width,
              height: skuData?.height ?? dims.height,
              hasCompleteData: true,
            };
            if (firstSku) {
              try {
                await prisma.skuShippingData.upsert({
                  where: { sku: firstSku },
                  create: {
                    sku: firstSku,
                    productTitle: historyProduct || null,
                    marketplace: isStillFrozen ? "Still Frozen" : "Amazon",
                    weight: skuData.weight,
                    length: skuData.length,
                    width: skuData.width,
                    height: skuData.height,
                    // FedEx One Rate declared weight, +20% (fedex-weight.ts).
                    weightFedex: computeFedexWeight(skuData.weight ?? shipped.weight),
                    notes: `Package from shipped order ${shipped.fromOrder}`,
                    source: "history",
                  },
                  update: {
                    weight: skuData.weight,
                    length: skuData.length,
                    width: skuData.width,
                    height: skuData.height,
                  },
                });
              } catch (e) {
                console.warn(`[plan] ${order.number} history SKU save failed:`, e instanceof Error ? e.message : e);
              }
            }
          }
        }
        // For Amazon orders our local SkuShippingData is the source of
        // truth — we push those dims to Veeqo and quote from them, so
        // missing data here is genuinely a blocker.
        //
        // For eBay/TikTok/Shopify/Etsy/direct, Vladimir packs in Veeqo's
        // own UI (the allocation_package field on the Veeqo allocation).
        // The Veeqo screenshot for order 02-14738-90816 confirms this:
        // package is 2 lbs / 1x1x1 in Veeqo, and a full slate of carrier
        // rates is available — but our local SkuShippingData has no row
        // for this SKU, so the old "SKU not in SKU Database" stop fired
        // and the row never got a rate.
        //
        // Fix: skip the missing-SKU stop for non-Amazon channels. We
        // still use skuData when it exists (to optionally re-push the
        // allocation_package below), but never block on its absence —
        // Veeqo's existing package is fine.
        if (!stopReason && !skuData && ownColdChain) {
          stopReason = `SKU ${firstSku} not in SKU Database`;
        } else if (!stopReason && skuData && !skuData.hasCompleteData && ownColdChain) {
          stopReason = `SKU ${firstSku}: missing weight/dimensions`;
        } else if (skuData) {
          skuWeight = skuData.weight;
          if (skuData.length && skuData.width && skuData.height) {
            skuBoxSize = `${skuData.length}x${skuData.width}x${skuData.height}`;
          }
        }
      }

      // v3.3 §0.1 — derive labelDate per-order from shipBy + cutoff UP FRONT so
      // post-cutoff orders with slack (shipBy > today after 15:00 ET) quote on
      // their real next-business-day ship date instead of quoting Friday and
      // stamping Monday onto the result (2026-11-27).
      const labelDate = computeLabelDate(shipBy ?? actualShipDay);
      const baseShipDay = labelDate > actualShipDay ? labelDate : actualShipDay;
      const effectiveShipDay = shipDateOverride || baseShipDay;

      // due_date is the Amazon-promised deliver-by deadline; on TikTok
      // Veeqo ignores dispatch_date on custom_integration, so due_date holds
      // Ship-By (rts_sla_time), never Deliver-By. Anchor TikTok's 7-day Ground
      // window on the same effectiveShipDay used to select rates.
      const resolvedDeliveryBy = resolveDeliveryBy({
        dueDate: order.due_date,
        dispatchDate: order.dispatch_date,
        shipDay: isTikTok ? effectiveShipDay : actualShipDay,
        enforcedDeadline: isAmazon || isWalmart,
        dueDateIsShipBy: isTikTok,
        windowDays: isTikTok ? TIKTOK_DELIVERY_WINDOW_DAYS : undefined,
      });
      let deliveryBy = resolvedDeliveryBy.deliveryBy;
      // Still Frozen: the arrival date the customer picked at checkout is the
      // delivery deadline. Without one there is no promise date, and the frozen
      // transit cap alone limits the pick.
      if (isStillFrozen && !stopReason) {
        const arrival = stillFrozenDetails?.arrivalDate;
        // Kept even when it can no longer be met: no rate then passes and
        // the card says so, instead of quietly recommending a late one.
        if (arrival) deliveryBy = arrival;
      }
      const allocationId = order.allocations?.[0]?.id;

      // Normalize a malformed ShipTo before quoting. Amazon B2B / DC orders pack
      // "Surname, Company - Location - RoutingCode" into the name field, which
      // the carrier rejects ("Provided ShipTo address is invalid…") so the order
      // can neither quote nor buy. normalizeShipToName splits the surname out,
      // moves the overflow to `company`, strips phone extensions, and persists
      // the fix to Veeqo (so the old /shipping/rates endpoint + buy flow read a
      // valid address too). Idempotent + no network call when already clean, so
      // it's safe to run for every order. Skipped for Walmart (bought via
      // Walmart's own API, not Veeqo). Best-effort: a failure just leaves the
      // original error to surface as before.
      if (!isWalmart && allocationId && order.deliver_to?.id) {
        try {
          const fixed = await timed("veeqo_ship_to_fix", normalizeShipToName(order));
          if (fixed)
            console.log(
              `[plan] ${order.number} ShipTo normalized (name="${order.deliver_to.first_name} ${order.deliver_to.last_name}", company="${order.deliver_to.company ?? ""}")`,
            );
        } catch (e) {
          console.warn(
            `[plan] ${order.number} ShipTo normalize failed:`,
            e instanceof Error ? e.message : e,
          );
        }
      }

      // ── Get rates & select best ──
      let selectedRate: VeeqoRate | null = null;
      let shipDateNote: string | null = null;
      let frozenRateDebug: string | null = null;
      // Temperature-aware engine output for this order (topic 135).
      let shadow: ShadowResult | null = null;
      // Pickup day the carrier's EDDs count from, set only when Veeqo ignored
      // the ship day (else the EDDs are for the ship day itself).
      let quoteAnchorDay: string | null = null;
      let engineSkip: EngineSkipReason | null = null;
      // LIVE only: extra gel-ice pieces the picked transit needs. Added to the
      // label weight (≈1 lb each) and carried to the warehouse note as
      // "[ice +N]" in the plan notes; the buy route reads it from there.
      let liveIceExtra = 0;
      // LIVE + forecast: what the Monday-shift needs to re-run the weather
      // engine for a Monday ship day (owner 2026-10-25: the shift must work in
      // Live, with the weather/ice table, measured from the real ship day).
      let liveEngineCtx: {
        coolerSize: CoolerSize;
        destZip: string;
        tempClass: TempClass;
      } | null = null;

      // Per-order diagnostic for non-Amazon-non-Walmart paths. We log
      // every gate the order passes/fails so we can see in Vercel logs
      // exactly why an eBay/TikTok/Shopify row stays at "loading…" or
      // "Awaiting rate". The Amazon path is well-trodden and already
      // logged via [frozen-rate].
      const isAlt = !isAmazon && !isWalmart;
      if (isAlt) {
        console.log(
          `[plan-alt] order=${order.number} channelType=${channelType} ` +
            `allocationId=${allocationId ?? "none"} stopReason=${stopReason ?? "none"} ` +
            `skuWeight=${skuWeight ?? "null"} skuBoxSize=${skuBoxSize ?? "null"} ` +
            `productType=${productType}`,
        );
      }

      // Push OUR catalog dims (SkuShippingData / PackingProfile) into the
      // Veeqo allocation_package before quoting — for EVERY Veeqo channel,
      // Amazon included.
      //
      // This used to be gated on `isAlt` (non-Amazon only), on the
      // assumption that "Veeqo's native Amazon integration supplies dims
      // automatically". That assumption is WRONG and was the root cause of
      // labels printing at the wrong weight/box (e.g. card showed 10lbs /
      // 12×12×10 but the UPS label came out 7lbs / 10×8×6 — Veeqo's empty-
      // package default). The operator sets the package size in OUR catalog
      // and Veeqo must be told it for ANY channel; Amazon's own declared
      // dims are irrelevant to the label we buy. The quote below uses
      // `from_allocation_package=true`, so the rate (and thus the bought
      // label) only matches the card when we push first. Best-effort: a
      // push failure doesn't stop the quote.
      //
      // Walmart-via-Walmart orders have no Veeqo allocationId, so the
      // `allocationId` guard skips them automatically (they're rate-shopped
      // + bought through Walmart's own API).
      if (
        !stopReason &&
        allocationId &&
        skuWeight != null &&
        skuBoxSize
      ) {
        // resolveBoxDimensions handles BOTH "LxWxH" AND named presets ("XL",
        // "M", …). The old raw regex only matched "LxWxH", so a named box like
        // "XL" silently skipped the push and the order quoted against Veeqo's
        // stale package — e.g. 112-0136653 (32lb XL) quoted as a tiny 10×8×6
        // box, surfacing a bogus $17.78 FedEx 2Day One Rate flat price.
        const dims = resolveBoxDimensions(skuBoxSize);
        if (dims) {
          try {
            await timed("veeqo_package_put", updateAllocationPackage(allocationId, {
              weightLbs: skuWeight,
              lengthIn: dims.length,
              widthIn: dims.width,
              heightIn: dims.height,
            }));
            console.log(
              `[plan] ${order.number} allocation_package pushed: ${dims.length}x${dims.width}x${dims.height} ${skuWeight}lbs`,
            );
          } catch (e) {
            console.warn(
              `[plan] ${order.number} allocation_package push FAILED:`,
              e instanceof Error ? e.message : e,
            );
          }
        } else {
          console.warn(
            `[plan] ${order.number} skuBoxSize="${skuBoxSize}" not resolvable to dims — skipping package push`,
          );
        }
      }

      // For a shipDate override on the OLD path we move dispatch_date and
      // restore it in the finally below; the new Rate Shopping API needs no
      // such mutation.
      const overrideOrigDispatch: string | undefined =
        shipDateOverride && !stopReason && allocationId
          ? order.dispatch_date
          : undefined;
      if (!stopReason && allocationId) {
        try {
          // Frozen risk lookup — null when no alert / not Frozen, so
          // selectBestRate's default ≤3-day cap applies.
          const frozenRiskLevel =
            frozenRiskByOrderNumber.get(String(order.number)) ?? null;
          const effectiveDayName = getDayInfo(effectiveShipDay).dayName;

          // Frozen Amazon quotes through the NEW Rate Shopping API
          // (getRatesForShipDate → POST /shipping/api/v1/rates) so EDDs are
          // anchored to the real physical ship day via `preferred_shipment_date`
          // — the lever the old /shipping/rates endpoint lacks. See
          // MASTER_PROMPT_v3.5 §7 + wiki/veeqo-rate-shopping-api.md. Everything
          // else keeps the old allocation-rates path (Dry needs no date
          // anchoring; non-Amazon packs dims in Veeqo).
          const useNewRateApi = productType === "Frozen" && ownColdChain;
          // Parcel for the new API, built from OUR catalog dims (lbs → oz).
          // resolveBoxDimensions handles named presets ("XL") too — without it a
          // named box fell through to the stale-allocation fallback and mispriced
          // the rate (see 112-0136653).
          const newApiParcel = (() => {
            if (skuWeight == null || !skuBoxSize) return undefined;
            const d = resolveBoxDimensions(skuBoxSize);
            return d
              ? {
                  weightOz: skuWeight * 16,
                  lengthIn: d.length,
                  widthIn: d.width,
                  heightIn: d.height,
                }
              : undefined;
          })();

          let rates: VeeqoRate[];
          // True when Veeqo ignored a FUTURE ship day (weekend load / manual
          // override) and the EDDs below are projected, not quoted.
          let shipDayProjected = false;
          // The Rate Shopping API quote alone, before any allocation-pool rows
          // are merged in. The Monday anchor check compares EDDs against it:
          // pool rows count from the order's Veeqo dispatch_date, not the ship
          // day, and would make an ignored Monday date look "honoured".
          let v1QuotedRates: VeeqoRate[] = [];
          // Veeqo sometimes answers 200 with an EMPTY list and the full list a
          // second later (2026-11-27: valid orders stopped with "0 rates
          // checked") — retry an empty answer before believing it.
          const onEmptyRetry = (attempt: number, delayMs: number) =>
            console.warn(
              `[plan] ${order.number} Veeqo returned 0 rates — retry ${attempt} in ${delayMs}ms`,
            );
          if (useNewRateApi) {
            if (effectiveShipDay > today) {
              const resp = await timed("veeqo_rates", retryIfEmptyRates(
                () =>
                  getRatesForLaterShipDay(
                    order,
                    effectiveShipDay,
                    today,
                    newApiParcel,
                  ),
                { onRetry: onEmptyRetry },
              ));
              rates = resp.available as unknown as VeeqoRate[];
              v1QuotedRates = rates;
              shipDayProjected = !resp.anchorHonored;
              if (shipDayProjected) quoteAnchorDay = resp.quoteAnchorYmd;
            } else {
              const resp = await timed("veeqo_rates", retryIfEmptyRates(
                () =>
                  getRatesForShipDate(
                    order,
                    `${effectiveShipDay}T16:00:00Z`,
                    newApiParcel,
                  ),
                { onRetry: onEmptyRetry },
              ));
              rates = resp.available as unknown as VeeqoRate[];
              v1QuotedRates = rates;
              // Ship today: once 11:00 ET (the 16:00Z anchor) has passed, the
              // quote drops EVERY FedEx service, while Veeqo's allocation pool
              // still offers them (114-2900934-1081853, 2026-11-20) — and the
              // buy re-quotes against that same pool. Append the services the
              // quote left out, exactly like /api/shipping/rates does. Fetched
              // FRESH, not from the pre-warm cache: the cache was filled before
              // the allocation_package push above, so its prices could be for
              // Veeqo's old package. Best-effort: a pool failure keeps the quote.
              try {
                const pool = await timed(
                  "veeqo_rates_pool",
                  getShippingRates(String(allocationId)),
                );
                const poolRates = (pool?.available ?? []) as VeeqoRate[];
                if (poolRates.length > 0) {
                  rates = mergeMissingRates(rates, poolRates);
                }
              } catch (e) {
                console.warn(
                  `[plan] ${order.number} allocation-pool merge skipped:`,
                  e instanceof Error ? e.message : e,
                );
              }
            }
          } else {
            if (shipDateOverride) {
              try {
                await updateOrderDispatchDate(
                  order.id,
                  `${shipDateOverride}T06:59:59.000Z`,
                );
                await new Promise((r) => setTimeout(r, 800));
              } catch (e) {
                console.warn(
                  `[plan] shipDate override dispatch PUT failed for ${order.id}:`,
                  e instanceof Error ? e.message : e,
                );
              }
            }
            // Pre-warmed answer when it has rates; an empty (or missing) one is
            // re-fetched with the empty-list retry instead of being trusted.
            const cached = shipDateOverride
              ? undefined
              : ratesByAlloc.get(String(allocationId));
            const ratesResponse =
              cached && hasRates(cached)
                ? cached
                : await retryIfEmptyRates(
                    () => getShippingRates(String(allocationId)),
                    { onRetry: onEmptyRetry },
                  );
            rates = ratesResponse?.available || [];
          }

          if (isAlt) {
            console.log(
              `[plan-alt] ${order.number} rates returned: ${rates.length}` +
                (rates.length > 0
                  ? ` (sample: ${rates.slice(0, 3).map((r) => `${r.sub_carrier_id}/${r.title}/$${r.total_net_charge}`).join(" | ")})`
                  : " — EMPTY → row will stay at 'Awaiting rate'"),
            );
          }

          // Veeqo ignored the ship day → its EDDs are UNCHANGED carrier dates for
          // pickup `quoteAnchorDay`. Measure transit (the food-safety cap) from
          // that day — the carrier's real transit — and pull the deadline in by
          // the same gap so the later ship day still delivers on time. The
          // carrier's date itself is never moved (owner rule, 2026-10-25).
          const selShipDay = quoteAnchorDay ?? effectiveShipDay;
          const selDeliveryBy = quoteAnchorDay
            ? (() => {
                const gap = Math.round(
                  (Date.parse(`${effectiveShipDay}T00:00:00Z`) -
                    Date.parse(`${quoteAnchorDay}T00:00:00Z`)) /
                    86_400_000,
                );
                const d = new Date(`${deliveryBy}T00:00:00Z`);
                d.setUTCDate(d.getUTCDate() - Math.max(0, gap));
                return d.toISOString().slice(0, 10);
              })()
            : deliveryBy;
          const todaySel = selectBestRate(
            rates,
            productType,
            selDeliveryBy,
            selShipDay,
            effectiveDayName,
            isAfterNoon,
            frozenRiskLevel,
          );
          selectedRate = todaySel.rate;
          if (productType === "Frozen" && todaySel.diagnostic) {
            frozenRateDebug = `today: ${todaySel.diagnostic}`;
          }
          if (shipDayProjected) {
            frozenRateDebug = [
              frozenRateDebug,
              `QUOTE NOT FOR SHIP DAY: Veeqo ignored ship date ${effectiveShipDay}; carrier EDDs are for pickup ${quoteAnchorDay} (unchanged)`,
            ]
              .filter(Boolean)
              .join(" | ");
          }

          // ── Temperature-aware engine (topic 135) ──
          // Compute the weather-driven pick for cold orders on the SAME rate
          // list. In "shadow" it only annotates the card (purchase unchanged);
          // in "live" it replaces the pick. DRY needs no weather. No forecast
          // or no cooler size → we leave the summer pick alone.
          const coldClass = tempClass === "FROZEN" || tempClass === "CHILLED";
          if (tempEngineOn && coldClass) {
            engineSkip = !ownColdChain
              ? "not_amazon"
              : !skuBoxSize
                ? "no_box"
                : !coolerSizeFromBox(skuBoxSize)
                  ? "box_unrecognized"
                  : !pickDestZip(order)
                    ? "no_zip"
                    : rates.length === 0
                      ? "no_rates"
                      : null;
          }
          if (
            tempEngineOn &&
            ownColdChain &&
            coldClass &&
            skuBoxSize &&
            rates.length > 0
          ) {
            const coolerSize = coolerSizeFromBox(skuBoxSize);
            const destZip = pickDestZip(order);
            if (coolerSize && destZip) {
              try {
                // Weather is for the PHYSICAL travel dates → effectiveShipDay.
                // Transit + deadline use the same anchor as selectBestRate
                // above: when Veeqo ignored the ship day, the carrier's EDDs
                // count from `quoteAnchorDay`, so transit is measured from
                // there against the pulled-in deadline (selShipDay /
                // selDeliveryBy). Measuring from effectiveShipDay made a
                // projected quote look a day or more shorter than it is.
                const weather = await timed("weather", getRouteWeather(destZip, effectiveShipDay));
                shadow = {
                  ...buildShadowResult({
                    rates,
                    tempClass: tempClass as TempClass,
                    size: coolerSize,
                    deliveryBy: selDeliveryBy,
                    shipDay: selShipDay,
                    weather,
                    summerRate: selectedRate,
                    summerCapDays: frozenMaxCalDays(frozenRiskLevel),
                  }),
                  // For the card's engine line (origin → destination temps).
                  destCity: weather.destCity,
                  destState: weather.destState,
                  destMaxC: weather.destMaxC,
                };
                if (rateProfile === "live" && !shadow.noForecast) {
                  // Live: buy the temperature-aware pick. The Monday-shift below
                  // then compares it with a Monday pick made by the SAME engine.
                  const liveSel = selectTempAwareRate({
                    rates,
                    tempClass: tempClass as TempClass,
                    size: coolerSize,
                    deliveryBy: selDeliveryBy,
                    shipDay: selShipDay,
                    weather,
                    summerCapDays: frozenMaxCalDays(frozenRiskLevel),
                  });
                  liveEngineCtx = {
                    coolerSize,
                    destZip,
                    tempClass: tempClass as TempClass,
                  };
                  if (liveSel.rate) {
                    selectedRate = liveSel.rate;
                    // The ice-extended day is always the cell's top day, so
                    // extra ice is needed exactly when the pick uses it.
                    const pickedDays = Math.round(
                      (Date.parse(veeqoDateToLocal(liveSel.rate.delivery_promise_date)) -
                        Date.parse(selShipDay)) /
                        86_400_000,
                    );
                    liveIceExtra =
                      liveSel.extraIce > 0 && pickedDays >= liveSel.allowedDays
                        ? liveSel.extraIce
                        : 0;
                    frozenRateDebug =
                      `live: ${liveSel.diagnostic}` +
                      (liveIceExtra > 0 ? ` ${iceMarker(liveIceExtra)}` : "");
                  }
                }
              } catch (e) {
                engineSkip = "error";
                console.warn(
                  `[temp-class] ${order.number} shadow compute failed:`,
                  e instanceof Error ? e.message : e,
                );
              }
            }
          }

          // Surface a stopReason for non-Amazon orders whose rate quote
          // came back empty, so the UI shows "stopped: Veeqo returned 0
          // rates" instead of "Awaiting rate" forever. Without this the
          // operator has no way to tell whether the row is mid-load or
          // genuinely blocked.
          if (isAlt && !selectedRate) {
            if (rates.length === 0) {
              stopReason =
                `Veeqo returned 0 rates — most likely no allocation_package` +
                ` configured. Check Veeqo allocation ${allocationId}.`;
            } else {
              stopReason =
                `${rates.length} rate(s) available but none passed the` +
                ` deadline/type filter (deliveryBy=${deliveryBy}, type=${productType}).`;
            }
            console.warn(
              `[plan-alt] ${order.number} → ${stopReason}`,
            );
          }

          // ── Ship Date Trick (Frozen only — Master Prompt v3.5) ──────────
          //
          // Quote next Monday through the SAME new Rate Shopping API (real
          // date-anchored EDDs via preferred_shipment_date — NO dispatch_date
          // mutation, no 800ms waits, no restore). Then per v3.5: take Monday
          // ONLY when today has no valid rate, OR Monday is more than
          // MONDAY_SHIFT_MIN_SAVING_PCT cheaper than today. The physical ship
          // day is invisible to Amazon (labelDate stays today), so this is a
          // pure savings decision.
          //   * monDeadlineDays >= 1 — Monday must still beat the deadline.
          //   * dayInfo.dayName !== "Mon" — today IS Monday → "next Monday" is a
          //     full week out, don't shift.
          // From the real ship day, not "today": planning on Sunday for a
          // Monday ship day must not look at the Monday a week later.
          const nextMonday = nextMondayFrom(effectiveShipDay);
          const monDeadlineDays = nextMonday
            ? Math.round(
                (new Date(deliveryBy + "T00:00:00").getTime() -
                  new Date(nextMonday + "T00:00:00").getTime()) /
                  86_400_000
              )
            : -1;
          const tryMonday =
            !shipDateOverride &&
            productType === "Frozen" &&
            isAmazon &&
            monDeadlineDays >= 1 &&
            dayInfo.dayName !== "Mon" &&
            // Already shipping on a Monday → nothing to shift to.
            new Date(`${effectiveShipDay}T12:00:00`).getDay() !== 1;

          if (tryMonday) {
            try {
              // Verified quote: if Veeqo ignores the Monday date (proven
              // 2026-10-06 — identical EDDs for any preferred_shipment_date),
              // the "Monday" EDDs are really "shipped today" and transit from
              // Monday comes out absurdly short (Ground Saver FL→WA "1 day").
              // Never auto-shift on a projected quote — ship today instead.
              // Retry empty responses (same Veeqo 200-empty flicker) and never
              // pass an empty `v1QuotedRates` array as base evidence.
              const mondayResp = await timed(
                "veeqo_rates_monday",
                retryIfEmptyRates(
                  () =>
                    getRatesForLaterShipDay(
                      order,
                      nextMonday,
                      effectiveShipDay,
                      newApiParcel,
                      shipDayProjected || v1QuotedRates.length === 0
                        ? undefined
                        : (v1QuotedRates as never),
                    ),
                  { onRetry: onEmptyRetry },
                ),
              );
              if (!mondayResp.anchorHonored) {
                throw new Error(
                  "Veeqo ignored the Monday ship date — no honest Monday EDDs, shipping today",
                );
              }
              const mondayRates = mondayResp.available as unknown as VeeqoRate[];
              // Live: the Monday option goes through the SAME weather/ice engine
              // (Monday weather, transit measured from Monday). Summer/shadow:
              // the v3.5 rule as before.
              let mondaySel: { rate: VeeqoRate | null; diagnostic: string | null };
              let mondayIceExtra = 0;
              if (liveEngineCtx) {
                const monWeather = await timed("weather", getRouteWeather(
                  liveEngineCtx.destZip,
                  nextMonday,
                ));
                const ms = selectTempAwareRate({
                  rates: mondayRates,
                  tempClass: liveEngineCtx.tempClass,
                  size: liveEngineCtx.coolerSize,
                  deliveryBy,
                  shipDay: nextMonday,
                  weather: monWeather,
                  summerCapDays: frozenMaxCalDays(frozenRiskLevel),
                });
                if (ms.rate) {
                  const monDays = Math.round(
                    (Date.parse(veeqoDateToLocal(ms.rate.delivery_promise_date)) -
                      Date.parse(nextMonday)) /
                      86_400_000,
                  );
                  mondayIceExtra =
                    ms.extraIce > 0 && monDays >= ms.allowedDays ? ms.extraIce : 0;
                }
                mondaySel = { rate: ms.rate, diagnostic: ms.diagnostic };
              } else {
                mondaySel = selectBestRate(
                  mondayRates,
                  productType,
                  deliveryBy,
                  nextMonday,
                  "Mon",
                  false,
                  frozenRiskLevel,
                );
              }
              const mondayPick = mondaySel.rate;
              // The today-vs-Monday comparison itself lives in
              // @/lib/shipping/rate-selection so the merged-group quote makes
              // the same call on the same evidence.
              const { takeMonday, reason: switchReason } = chooseTodayOrMonday({
                todayPick: selectedRate,
                mondayPick,
                todayShipDay: effectiveShipDay,
                mondayShipDay: nextMonday,
              });

              if (takeMonday && mondayPick) {
                selectedRate = mondayPick;
                if (liveEngineCtx) liveIceExtra = mondayIceExtra;
                if (mondaySel.diagnostic)
                  frozenRateDebug =
                    `mon: ${mondaySel.diagnostic}` +
                    (liveEngineCtx && mondayIceExtra > 0
                      ? ` ${iceMarker(mondayIceExtra)}`
                      : "");
                shipDateNote = `Shifted to Mon ${nextMonday}: ${switchReason}`;
              }
            } catch (e) {
              // Trick failed — keep today's pick. The new API doesn't mutate the
              // order, so there is nothing to restore.
              frozenRateDebug = [
                frozenRateDebug,
                `Monday-shift skipped: ${e instanceof Error ? e.message : e}`,
              ]
                .filter(Boolean)
                .join(" | ");
              console.warn(
                "Ship Date Trick (rate-shopping API) failed for order",
                order.id,
                e instanceof Error ? e.message : e,
              );
            }
          }

          // ── Price at the weight the BUY will push ──────────────────────
          // The quote above used the catalog weight. The buy pushes a heavier
          // package before it re-quotes — + extra gel ice (Live engine), then
          // ×1.20 for FedEx One Rate — and its price guard refused labels whose
          // live price came out above the card: 112-1171076-0579460 ($15.88 →
          // $17.52), 113-8220504-0305829 ($27.78 → $32.61), 2026-11-27. So
          // re-quote the PICKED service once at that weight for the final ship
          // day and save its price. Only the price moves, never the service;
          // any failure / missing service keeps the original pick (a ship-today
          // re-quote after 11:00 ET has no FedEx at all — that's fine). The card
          // weight stays catalog + ice; the buy adds the One Rate +20% itself.
          if (useNewRateApi && selectedRate && skuWeight != null && newApiParcel) {
            const buyWeightLbs = effectiveBuyWeightLbs({
              baseWeightLbs: skuWeight,
              liveIceExtra,
              serviceTitle: selectedRate.title,
            });
            if (buyWeightLbs > skuWeight) {
              const finalShipDay =
                shipDateNote && nextMonday ? nextMonday : effectiveShipDay;
              try {
                const reResp = await timed("veeqo_rates_buy_weight", getRatesForShipDate(
                  order,
                  `${finalShipDay}T16:00:00Z`,
                  { ...newApiParcel, weightOz: buyWeightLbs * 16 },
                ));
                const aligned = alignRateToReweightedQuote(
                  selectedRate,
                  (reResp.available ?? []) as unknown as VeeqoRate[],
                );
                if (aligned.changed) {
                  console.log(
                    `[plan] ${order.number} "${selectedRate.title}" re-priced at buy weight ` +
                      `${buyWeightLbs}lbs: $${selectedRate.total_net_charge} → $${aligned.rate.total_net_charge}`,
                  );
                  selectedRate = aligned.rate;
                } else {
                  console.warn(
                    `[plan] ${order.number} buy-weight re-quote kept original price: ${aligned.reason}`,
                  );
                }
              } catch (e) {
                console.warn(
                  `[plan] ${order.number} buy-weight re-quote failed, keeping original price:`,
                  e instanceof Error ? e.message : e,
                );
              }
            }
          }

          if (!selectedRate && !stopReason) {
            // Two distinct "no rate" reasons — surface the right one so
            // the operator can act (Frozen needs different action than
            // Dry — typically manual Veeqo purchase with a deadline
            // override, vs no carrier serves at all).
            if (productType === "Frozen") {
              // Count rates that DO meet deadline so we can tell apart
              // "no rate at all" from "no rate within 3 cal days".
              const meetingDeadline = rates.filter((r) => {
                const eddLocal = veeqoDateToLocal(r.delivery_promise_date);
                const eddDate = new Date(eddLocal + "T00:00:00");
                return eddDate <= new Date(deliveryBy + "T23:59:59");
              }).length;
              const maxCalDays = frozenMaxCalDays(frozenRiskLevel);
              const riskTag =
                maxCalDays === 2 ? " — risk=CRITICAL tightens cap to 2 days" : "";
              stopReason =
                meetingDeadline > 0
                  ? `Frozen — none of ${meetingDeadline}/${rates.length} on-time rates deliver within ${maxCalDays} calendar days (food safety)${riskTag}. Monday-shift trick also didn't help.`
                  : `No rate where EDD ≤ Delivery By (${deliveryBy}). ${rates.length} rates checked.`;
            } else {
              // Dry: no carrier delivers by the deadline. Spell out the
              // soonest available delivery + how many days late it is, so the
              // operator instantly sees the situation (often a rural ZIP or a
              // PO Box that only USPS serves) and knows the order CAN still
              // ship — just late — via a manual rate pick. Beats the old
              // cryptic "No rate where EDD ≤ …" that read like a hard failure.
              const soonest = rates
                .map((r) => veeqoDateToLocal(r.delivery_promise_date))
                .filter((d): d is string => !!d)
                .sort()[0];
              if (soonest) {
                const lateDays = Math.round(
                  (new Date(soonest + "T00:00:00").getTime() -
                    new Date(deliveryBy + "T00:00:00").getTime()) /
                    86_400_000,
                );
                stopReason =
                  `No on-time rate — deadline ${deliveryBy}, soonest delivery ${soonest}` +
                  (lateDays > 0
                    ? ` (${lateDays} day${lateDays === 1 ? "" : "s"} late)`
                    : "") +
                  `. ${rates.length} rates checked. Pick a rate to ship anyway.`;
              } else {
                stopReason = `No rate where EDD ≤ Delivery By (${deliveryBy}). ${rates.length} rates checked.`;
              }
            }
          }
        } catch (e) {
          stopReason = `Rates error: ${e instanceof Error ? e.message : String(e)}`;
        } finally {
          // Restore the dispatch_date we moved for a shipDate override. The
          // real dispatch is re-applied at purchase time in /api/shipping/buy
          // from the plan item's physicalShipDate, so Veeqo state must be left
          // unchanged here.
          if (shipDateOverride && overrideOrigDispatch) {
            try {
              await updateOrderDispatchDate(order.id, overrideOrigDispatch);
            } catch (e) {
              console.error(
                `CRITICAL: failed to restore dispatch_date after shipDate override on ${order.id} — left at ${shipDateOverride}. Original: ${overrideOrigDispatch}`,
                e
              );
            }
          }
        }
      } else if (!stopReason && !allocationId) {
        stopReason = "No allocation_id on order";
      }

      // ── Build plan row ──
      const sku =
        order.line_items
          ?.map(
            (li: { sellable: { sku_code?: string; sku?: string } }) =>
              li.sellable.sku_code || li.sellable.sku || ""
          )
          .join("; ") || "";
      // Full name incl. the variant half ("2-Pack Bundle") — see
      // src/lib/veeqo/item-title.ts.
      const product =
        order.line_items
          ?.map((li: { sellable: unknown }) =>
            buildVeeqoItemTitle(li.sellable as never)
          )
          .join("; ") || "";
      const qty =
        order.line_items?.reduce(
          (sum: number, li: { quantity: number }) => sum + li.quantity,
          0
        ) || 1;

      // v3.3 §0.1 — labelDate was computed up front from shipBy + cutoff.
      // For now we keep the legacy actualShipDay calculation in
      // parallel for the storage column; physicalShipDate is the
      // truth for new readers. shipDateTrickApplied tells the UI to
      // flag the card and the buy flow to do the dispatch-date dance.
      const autoTrick = Boolean(shipDateNote); // auto Monday-shift fired
      // A manual ship-date override sets the physical ship day directly; the
      // label date stays the Amazon-facing date so LSR isn't affected.
      const physicalShipDate = shipDateOverride
        ? shipDateOverride
        : autoTrick
          ? nextMondayFrom(labelDate)
          : labelDate;
      const legacyActualShipDay = shipDateOverride
        ? shipDateOverride
        : autoTrick
          ? nextMondayFrom(baseShipDay)
          : baseShipDay;
      // Drive the dual-date UI chip + the buy-time dispatch dance whenever the
      // physical day differs from the label date — auto-shift OR manual override.
      const trickFired = autoTrick || physicalShipDate !== labelDate;

      planItems.push({
        orderNumber: order.number,
        orderId: String(order.id),
        channel,
        channelKind: normalizeChannelKind(channelType),
        product,
        sku,
        qty,
        productType,
        _productId: productId, // Not saved to DB, used in response
        weight:
          skuWeight != null && liveIceExtra > 0
            ? skuWeight + liveIceExtra * ICE_WEIGHT_PER_PIECE_LB
            : skuWeight,
        boxSize: skuBoxSize,
        budgetMax: null,
        // Map Veeqo rate fields to our display/purchase fields
        carrier: selectedRate?.sub_carrier_id || null, // "UPS", "FEDEX", "USPS"
        service: selectedRate?.title || null, // "UPS® Ground", "FedEx 2Day"
        price: selectedRate
          ? parseFloat(selectedRate.total_net_charge)
          : null,
        edd: selectedRate
          ? veeqoDateToLocal(selectedRate.delivery_promise_date)
          : null,
        deliveryBy,
        labelDate,
        physicalShipDate,
        shipDateTrickApplied: trickFired,
        actualShipDay: legacyActualShipDay,
        notes:
          stopReason ||
          [shipDateNote, frozenRateDebug].filter(Boolean).join(" | ") ||
          null,
        status: stopReason ? "stop" : "pending",
        // Purchase payload fields (actual Veeqo field names)
        allocationId: allocationId ? String(allocationId) : null,
        carrierId: selectedRate?.carrier || null, // "amazon_shipping_v2"
        remoteShipmentId: selectedRate?.remote_shipment_id || null,
        serviceType: selectedRate?.name || null, // full service identifier
        subCarrierId: selectedRate?.sub_carrier_id || null, // "UPS"
        serviceCarrier: selectedRate?.service_carrier || null, // "ups"
        totalNetCharge: selectedRate?.total_net_charge || null,
        baseRate: selectedRate?.base_rate || null,
        tempClass,
        tempClassSource,
        walmartColdConflict,
        shadow,
        quoteAnchorDay,
        engineSkip,
      });
    });

    // ── Already-bought rows: show what was ACTUALLY bought ──────────────
    // Bought orders stay visible in the list (operator wants to see the
    // tracking + what was purchased). But the loop above re-quotes them
    // live, so the row would drift to whatever rate is cheapest NOW —
    // showing e.g. "UPS Ground Saver" on a row whose label is actually
    // "UPS Ground". Overlay the carrier/service/price/edd persisted on the
    // most-recent bought plan item for each order so the row reflects the
    // real purchase. Display-only: the purchase identifiers are untouched,
    // and bought orders aren't selectable for buying anyway.
    const orderNumbersForPlan = planItems
      .map((i) => i.orderNumber)
      .filter((n): n is string => !!n);
    if (orderNumbersForPlan.length > 0) {
      const boughtRecords = await timed("db_bought_overlay", prisma.shippingPlanItem.findMany({
        where: { orderNumber: { in: orderNumbersForPlan }, status: "bought" },
        orderBy: { updatedAt: "desc" },
      }));
      const boughtByOrder = new Map<string, (typeof boughtRecords)[number]>();
      for (const b of boughtRecords) {
        if (!boughtByOrder.has(b.orderNumber)) boughtByOrder.set(b.orderNumber, b);
      }
      for (const item of planItems) {
        const b = boughtByOrder.get(item.orderNumber);
        if (!b) continue;
        if (b.carrier != null) item.carrier = b.carrier;
        if (b.service != null) item.service = b.service;
        if (b.price != null) item.price = b.price;
        if (b.edd != null) item.edd = b.edd;
      }
    }

    // Save plan. The draft row and its items are written as separate
    // single-statement inserts, not one nested create: a nested create runs
    // inside a transaction, and during Turso's us-east-1 incident
    // (2026-10-26) every transaction hung while plain statements went
    // through in ~50 ms — the whole page lost its rates over one INSERT.
    // A draft plan is rebuilt on every refresh, so atomicity buys nothing.
    //
    // Later the same day Turso's WRITES stalled instead (one INSERT 11–21 s or
    // a 502, reads fine) and eleven inserts in a row ran past the deadline:
    // plan 500, no rates on the page. Now the inserts run in parallel on their
    // own clients (prismaBulk), each with an id chosen here, so an insert whose
    // outcome is unknown is looked up by that id and re-sent only if it didn't
    // land — never a duplicate row.
    const tSave = Date.now();
    const insertOnce = async <T,>(
      create: () => Promise<T>,
      read: () => Promise<T | null>,
    ): Promise<T> => {
      try {
        return await create();
      } catch (e) {
        const landed = await read().catch(() => null);
        if (landed) return landed;
        console.warn(
          "[plan] draft insert failed, re-sending once:",
          e instanceof Error ? e.message.split("\n").pop() : e,
        );
        return await create();
      }
    };
    const planId = randomUUID();
    const planRow = await insertOnce(
      () =>
        prismaBulk.shippingPlan.create({
          data: { id: planId, date: today, status: "draft" },
        }),
      () => prismaBulk.shippingPlan.findUnique({ where: { id: planId } }),
    );
    const planItemRows = await Promise.all(
      planItems.map((item) => {
        const id = randomUUID();
        return insertOnce(
          () =>
            prismaBulk.shippingPlanItem.create({
              data: {
                id,
                planId: planRow.id,
                orderNumber: item.orderNumber,
                orderId: item.orderId,
                channel: item.channel,
                channelKind: item.channelKind,
                product: item.product,
                sku: item.sku,
                qty: item.qty,
                productType: item.productType,
                weight: item.weight,
                boxSize: item.boxSize,
                budgetMax: item.budgetMax,
                carrier: item.carrier,
                service: item.service,
                price: item.price,
                edd: item.edd,
                deliveryBy: item.deliveryBy,
                labelDate: item.labelDate,
                physicalShipDate: item.physicalShipDate,
                actualShipDay: item.actualShipDay,
                notes: item.notes,
                status: item.status,
                allocationId: item.allocationId,
                carrierId: item.carrierId,
                remoteShipmentId: item.remoteShipmentId,
                serviceType: item.serviceType,
                subCarrierId: item.subCarrierId,
                serviceCarrier: item.serviceCarrier,
                totalNetCharge: item.totalNetCharge,
                baseRate: item.baseRate,
              },
            }),
          () => prismaBulk.shippingPlanItem.findUnique({ where: { id } }),
        );
      }),
    );
    const plan = { ...planRow, items: planItemRows };
    tStage.db_save = Date.now() - tSave;

    const readyCount = plan.items.filter(
      (i) => i.status === "pending"
    ).length;
    const stopCount = plan.items.filter(
      (i) => i.status === "stop"
    ).length;

    // Enrich DB items with fields not persisted to DB:
    //   _productId          — used by UI for Frozen/Dry classify flow
    //   shipDateTrickApplied — derived (labelDate != physicalShipDate)
    //                          but we surface it explicitly so the
    //                          client doesn't have to recompute it
    //   datesMatch          — convenience inverse for cards that only
    //                         care about the "trick applied" badge
    const enrichedItems = plan.items.map((dbItem) => {
      const src = planItems.find(
        (p) => p.orderNumber === dbItem.orderNumber
      );
      const datesMatch =
        !!dbItem.labelDate &&
        !!dbItem.physicalShipDate &&
        dbItem.labelDate === dbItem.physicalShipDate;
      return {
        ...dbItem,
        _productId: src?._productId || null,
        shipDateTrickApplied: src?.shipDateTrickApplied ?? !datesMatch,
        datesMatch,
        // Not persisted — computed this pass. Without these the card never
        // saw the temperature class, the shadow block or the engine line.
        tempClass: src?.tempClass ?? null,
        tempClassSource: src?.tempClassSource ?? null,
        walmartColdConflict: src?.walmartColdConflict ?? false,
        shadow: src?.shadow ?? null,
        quoteAnchorDay: src?.quoteAnchorDay ?? null,
        engineSkip: src?.engineSkip ?? null,
        // Lets the card say "engine is off (Summer)" instead of nothing.
        rateProfile,
      };
    });

    const timing = { ...tStage, total: Date.now() - tPlan };
    console.log(`[timing] /api/shipping/plan ${JSON.stringify(timing)} orders=${plan.items.length}`);
    return NextResponse.json({
      timing,
      planId: plan.id,
      date: today,
      dispatchDate: dispatchTarget,
      dispatchDateFormatted: dayInfo.dispatchTargetFormatted,
      isWeekend: weekend,
      dayName: dayInfo.dayName,
      orders: enrichedItems,
      total: plan.items.length,
      readyCount,
      stopCount,
      debug,
    });
  } catch (error) {
    console.error("Shipping plan error:", error);
    if (isVeeqoAuthError(error)) {
      return NextResponse.json(
        { error: VEEQO_KEY_REJECTED_MESSAGE },
        { status: 502 }
      );
    }
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to generate shipping plan",
      },
      { status: 500 }
    );
  }
}
