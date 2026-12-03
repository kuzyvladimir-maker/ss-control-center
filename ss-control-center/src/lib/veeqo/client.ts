import {
  addBusinessDaysYmd,
  effectiveBusinessDay,
  pickupGapBusinessDays,
  todayNY,
  utcToPacificYMD,
} from "@/lib/shipping/dates";
import { normTitle } from "@/lib/shipping/requote-match";
import { withoutHiddenOrders } from "./hidden-orders";
import {
  normalizeVeeqoResponse,
  repairMalformedOrders,
  STILL_FROZEN_DIRECT_CHANNEL_ID,
  STILL_FROZEN_SHOPIFY_CHANNEL_ID,
} from "./normalize";

const VEEQO_API_KEY = process.env.VEEQO_API_KEY!;
const VEEQO_BASE_URL = process.env.VEEQO_BASE_URL || "https://api.veeqo.com";

// Transient HTTP statuses worth retrying — Veeqo intermittently throws these
// under load (429 rate-limit; 500/502/503/504 gateway/overload blips). A single
// such blip on ANY of the dozens of GETs the shipping plan fires used to abort
// the whole page with "Veeqo API error …", which is exactly the "error popped
// up → I reloaded → it worked" the operator reported. Retrying idempotent reads
// makes those self-heal instead of surfacing to the UI.
const VEEQO_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const VEEQO_MAX_ATTEMPTS = 4;
// 0.5 s → 1.5 s → 4.5 s (+ jitter). A Veeqo gateway blip outlasted the old
// 0.3/0.6/1.2 s ladder (502 on /procurement, 2026-10-26 14:01 ET).
const veeqoBackoff = (attempt: number) =>
  new Promise((r) => setTimeout(r, 500 * 3 ** attempt + Math.random() * 300));

// Veeqo's gateway answers 5xx with a full HTML error page. That text ended up
// verbatim in a red /procurement banner — keep the status, drop the page.
function veeqoErrorText(status: number, body: string): string {
  if (/^\s*<(!doctype|html)/i.test(body)) {
    return status >= 500 || status === 429
      ? "Veeqo is temporarily unavailable, try again"
      : "Veeqo returned an HTML page instead of data";
  }
  return body.length > 500 ? `${body.slice(0, 500)}…` : body;
}

/** A Veeqo failure that may clear on its own: 429/5xx or a network error. */
export function isVeeqoTransientError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (/Veeqo API error (429|500|502|503|504)\b/.test(e.message)) return true;
  return e.name === "TypeError" || e.name === "AbortError" || e.name === "TimeoutError";
}

export const VEEQO_KEY_REJECTED_MESSAGE =
  "Veeqo API key rejected — обновите VEEQO_API_KEY в Vercel";

export function isVeeqoAuthError(e: unknown): boolean {
  return (
    e instanceof Error && /Veeqo API error (401|403)\b/.test(e.message)
  );
}

export async function veeqoFetch(
  path: string,
  options?: RequestInit,
  // A POST that only READS (the rate quote) may opt in to retries. Never pass
  // this for anything that buys, writes or appends.
  // noRepair: internal — the single re-read of a broken order must not
  // trigger another re-read.
  opts?: { readOnlyPost?: boolean; noRepair?: boolean },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- callers have always received the untyped JSON body
): Promise<any> {
  // Only RETRY idempotent reads. GET/HEAD can be safely re-sent; a POST to
  // /shipping/shipments (label purchase) MUST NOT be — a transient error there
  // might mean "label already bought", so re-sending could buy a SECOND label.
  // PUTs (dispatch date / allocation package) are technically idempotent but we
  // keep the conservative GET/HEAD-only rule so the buy POST is never in scope.
  const method = (options?.method || "GET").toUpperCase();
  const canRetry =
    method === "GET" ||
    method === "HEAD" ||
    (method === "POST" && opts?.readOnlyPost === true);
  const maxAttempts = canRetry ? VEEQO_MAX_ATTEMPTS : 1;

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${VEEQO_BASE_URL}${path}`, {
        ...options,
        headers: {
          "x-api-key": VEEQO_API_KEY,
          "Content-Type": "application/json",
          ...options?.headers,
        },
      });
    } catch (e) {
      // Network-level failure (DNS / connection reset / TLS / fetch timeout).
      // Transient by nature — retry idempotent reads, otherwise rethrow.
      lastErr = e;
      if (canRetry && attempt < maxAttempts - 1) {
        await veeqoBackoff(attempt);
        continue;
      }
      throw e;
    }

    if (!res.ok) {
      const text = await res.text();
      const err = new Error(
        `Veeqo API error ${res.status}: ${veeqoErrorText(res.status, text)}`,
      );
      // Retry transient statuses on idempotent reads with exponential backoff
      // (veeqoBackoff). Non-transient (400/401/403/404/422) or non-idempotent
      // calls throw immediately — no point masking a real client/validation
      // error behind retries.
      if (
        canRetry &&
        VEEQO_RETRY_STATUSES.has(res.status) &&
        attempt < maxAttempts - 1
      ) {
        lastErr = err;
        await veeqoBackoff(attempt);
        continue;
      }
      throw err;
    }

    // Some endpoints (e.g. /bulk_tagging) return 204 / empty body on success.
    // res.json() would throw "Unexpected end of JSON input" on those.
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    // One order with a non-array line_items took down every order screen
    // (2026-11-17) — see normalize.ts. A broken order is never "recovered" by
    // guessing; it is re-read once (Veeqo flapped between the broken and the
    // normal body) and stays marked `_veeqoMalformed` if still broken.
    const normalized = normalizeVeeqoResponse(path, parsed);
    if (method === "GET" && !opts?.noRepair) {
      return repairMalformedOrders(normalized, async (id) => {
        await new Promise((r) => setTimeout(r, 600));
        return veeqoFetch(`/orders/${id}`, undefined, { noRepair: true });
      });
    }
    return normalized;
  }
  // Exhausted all attempts on a transient condition.
  throw lastErr ?? new Error("Veeqo API error: request failed");
}

// Fetch all orders with pagination
export async function fetchAllOrders(status = "awaiting_fulfillment") {
  const allOrders = [];
  let page = 1;
  while (true) {
    const orders = await veeqoFetch(
      `/orders?status=${status}&page_size=100&page=${page}`
    );
    if (!orders || orders.length === 0) break;
    allOrders.push(...orders);
    page++;
  }
  return withoutHiddenOrders(allOrders);
}

/**
 * Free-text order search across EVERY order status.
 *
 * `GET /orders` takes a `query` parameter documented as "Free text search"
 * (https://developers.veeqo.com/api/operations/list-all-orders/). The
 * `status` parameter is deliberately OMITTED here: passing it restricts
 * the result to that one status, and this search exists precisely so the
 * operator can find an order that already shipped, was cancelled or
 * refunded — the statuses the shipping dashboard never loads.
 *
 * Used by /api/shipping/search. Errors are the caller's to swallow: the
 * search endpoint merges this with our own DB and must still answer when
 * Veeqo is throttled or down.
 */
export async function searchOrders(
  query: string,
  opts?: { pageSize?: number },
): Promise<unknown[]> {
  const q = query.trim();
  if (!q) return [];
  const pageSize = Math.min(Math.max(opts?.pageSize ?? 25, 1), 100);
  const res = await veeqoFetch(
    `/orders?page_size=${pageSize}&query=${encodeURIComponent(q)}`,
  );
  return Array.isArray(res) ? withoutHiddenOrders(res) : [];
}

/**
 * Fetch Veeqo orders created within a UTC date range, with parallel
 * pagination for speed. Used by Sales Overview to pull non-cached
 * channels (eBay / TikTok / Shopify / direct / Merged) — Amazon and
 * Walmart already live in our local DB so the caller filters them
 * out post-hoc with `channel.type_code`.
 *
 * Pagination strategy: page_size=200 (Veeqo max) and fire `batchSize`
 * pages at a time. We continue fetching batches as long as the LAST
 * page in the batch came back full — when any page returns < 200 we
 * know we've reached the tail and stop. This keeps the total wall-
 * clock close to `(totalPages / batchSize) * pageLatency` instead of
 * `totalPages * pageLatency`.
 */
async function veeqoFetchWithRetry(
  path: string,
  attempts = 4,
): Promise<unknown> {
  // Veeqo's docs don't publish a hard QPS but empirically the API
  // throws 429 when we run 5+ parallel /orders pages in a tight loop.
  // Exponential backoff (250ms → 500ms → 1s → 2s) recovers cleanly on
  // every 429 we've seen so far; the 4th attempt almost always wins.
  let lastErr: unknown = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await veeqoFetch(path);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/\b429\b/.test(msg)) throw e;
      lastErr = e;
      const delay = 250 * 2 ** i + Math.random() * 150;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

/**
 * Fetch Veeqo orders created within a UTC date range, with parallel
 * pagination for speed. Used by Sales Overview to pull non-cached
 * channels (eBay / TikTok / Shopify / direct / Merged / Etsy) —
 * Amazon and Walmart already live in our local DB so the caller
 * filters them out post-hoc with `channel.type_code`.
 *
 * Pagination strategy: page_size=200 (Veeqo max) and fire `batchSize`
 * pages at a time. The default batchSize=2 is deliberately
 * conservative — earlier 5-way batches were getting 429-throttled in
 * production. Per-page retries with backoff in veeqoFetchWithRetry
 * absorb the occasional rate-limit hit.
 */
export async function fetchOrdersInRange(opts: {
  /** ISO 8601 inclusive start, e.g. "2026-05-01T00:00:00Z" */
  createdAtMin: string;
  /** ISO 8601 inclusive end, e.g. "2026-06-04T23:59:59Z" */
  createdAtMax: string;
  /** Parallel pages per batch. Default 2 — Veeqo 429s anything higher. */
  batchSize?: number;
  /** Hard cap on total orders pulled — defensive guard so a bad
   *  query (e.g. multi-year range) can't run forever. Default 50_000. */
  maxOrders?: number;
}): Promise<unknown[]> {
  const PAGE_SIZE = 200;
  const batch = opts.batchSize ?? 2;
  const cap = opts.maxOrders ?? 50_000;
  const all: unknown[] = [];
  const baseQs =
    `page_size=${PAGE_SIZE}` +
    `&created_at_min=${encodeURIComponent(opts.createdAtMin)}` +
    `&created_at_max=${encodeURIComponent(opts.createdAtMax)}`;
  let page = 1;
  while (all.length < cap) {
    const pages = Array.from({ length: batch }, (_, i) => page + i);
    const results = await Promise.all(
      pages.map((p) =>
        veeqoFetchWithRetry(`/orders?${baseQs}&page=${p}`).then(
          (r) => (Array.isArray(r) ? r : []) as unknown[],
        ),
      ),
    );
    let anyFull = false;
    for (const chunk of results) {
      all.push(...chunk);
      if (chunk.length === PAGE_SIZE) anyFull = true;
    }
    if (!anyFull || results[results.length - 1].length < PAGE_SIZE) break;
    page += batch;
  }
  return withoutHiddenOrders(all).slice(0, cap);
}

/**
 * Fetch all Still Frozen orders across BOTH Veeqo stores (native Shopify store
 * 1212612 and internal direct store 1281567) in EVERY status (awaiting,
 * shipped, delivered, cancelled, etc.).
 *
 * Used by /api/shipping/dashboard when an open Shopify Still Frozen order is
 * absent from `awaiting_fulfillment` — e.g. already shipped in Veeqo while
 * Shopify tracking sync is pending — so it is never resurrected as a phantom
 * "Awaiting Veeqo sync" card.
 */
export async function fetchStillFrozenVeeqoOrders(): Promise<
  Array<Record<string, unknown>>
> {
  const PAGE_SIZE = 100;
  const MAX_PAGES = 200;
  const channels = [
    STILL_FROZEN_SHOPIFY_CHANNEL_ID,
    STILL_FROZEN_DIRECT_CHANNEL_ID,
  ];
  const perChannel = await Promise.all(
    channels.map(async (channelId) => {
      const collected: Array<Record<string, unknown>> = [];
      let page = 1;
      while (page <= MAX_PAGES) {
        const res = await veeqoFetchWithRetry(
          `/orders?channel_ids[]=${channelId}&page_size=${PAGE_SIZE}&page=${page}`,
        );
        if (!Array.isArray(res)) {
          throw new Error("Veeqo Still Frozen order list unavailable");
        }
        const rows = res as Array<Record<string, unknown>>;
        // After normalizeVeeqoResponse, both Still Frozen channels carry the
        // canonical Shopify channel id (1212612). Guard against Veeqo ignoring
        // the channel_ids[] filter.
        for (const row of rows) {
          const ch = row?.channel as Record<string, unknown> | undefined;
          const normalizedId = String(ch?.id ?? row?.channel_id ?? "");
          if (normalizedId !== String(STILL_FROZEN_SHOPIFY_CHANNEL_ID)) {
            throw new Error("Veeqo ignored the Still Frozen channel filter");
          }
          collected.push(row);
        }
        if (rows.length < PAGE_SIZE) break;
        page++;
      }
      return collected;
    }),
  );
  return withoutHiddenOrders(perChannel.flat());
}

// Get product details (for tags)
export async function getProduct(productId: number) {
  return veeqoFetch(`/products/${productId}`);
}

// Get shipping rates for an allocation (OLD endpoint — no ship-date parameter,
// EDDs are a fixed "ship now" estimate). Kept for Dry + as a fallback.
export async function getShippingRates(
  allocationId: string,
  opts?: { fromAllocationPackage?: boolean; includeUnavailable?: boolean },
) {
  const params = new URLSearchParams();
  if (opts?.fromAllocationPackage !== false) {
    params.set("from_allocation_package", "true");
  }
  if (opts?.includeUnavailable) {
    params.set("format_with_unavailable_rates", "true");
  }
  const qs = params.toString();
  return veeqoFetch(`/shipping/rates/${allocationId}${qs ? `?${qs}` : ""}`);
}

// ── NEW Rate Shopping API — re-quotes EDDs by ship date ─────────────────────
// `POST /shipping/api/v1/rates` accepts `preferred_shipment_date`, which is the
// ONLY lever that re-anchors carrier EDDs to a chosen physical ship day. This
// is exactly what Veeqo's web UI uses when you change the "Ship Date" dropdown.
// The old GET endpoint above has NO date parameter, which is why the Frozen
// Monday-shift trick never really worked. Full discovery + proof:
// docs/wiki/veeqo-rate-shopping-api.md (verified live 2026-06-12).
//
// We normalize the (differently-named) response fields back onto the SAME shape
// the old code consumes (delivery_promise_date / total_net_charge / title /
// sub_carrier_id / name / shipping_service_options) so selectBestRate and the
// buy flow read rates identically regardless of which endpoint produced them.

export interface VeeqoNormalizedRate {
  carrier: string; // "amazon_shipping_v2" (used as carrierId on buy)
  name: string; // unique per-rate id (new: rate_id) — match on this to buy
  title: string; // display service name (new: service_name)
  short_title: string;
  total_net_charge: string; // price (new: total_charge)
  base_rate: string;
  delivery_promise_date: string; // EDD (new: delivery_estimate)
  sub_carrier_id: string; // "UPS" | "FEDEX" | "USPS" (new: carrier_id)
  service_carrier: string; // "ups" | "fedex" | "usps"
  remote_shipment_id: string;
  service_id: string;
  shipping_service_options: unknown;
  [key: string]: unknown;
}

function normalizeV1Quote(q: Record<string, unknown>): VeeqoNormalizedRate {
  const s = (v: unknown) => (v == null ? "" : String(v));
  return {
    carrier: "amazon_shipping_v2",
    name: s(q.rate_id),
    title: s(q.service_name),
    short_title: s(q.service_name),
    total_net_charge: s(q.total_charge),
    base_rate: s(q.base_rate ?? q.total_charge),
    delivery_promise_date: s(q.delivery_estimate),
    sub_carrier_id: s(q.carrier_id).toUpperCase(),
    service_carrier: s(q.service_carrier),
    remote_shipment_id: s(q.remote_shipment_id ?? ""),
    service_id: s(q.service_id ?? ""),
    shipping_service_options: q.shipping_service_options ?? null,
    rate_id: s(q.rate_id),
  };
}

interface RateShopParcel {
  weightOz: number;
  // Dimensions are optional: when absent (a SKU with a known weight but no box)
  // the quote falls back to the allocation_package dims via the `?? pkg.*`
  // chain below. weight-only is still far better than no parcel at all.
  lengthIn?: number;
  widthIn?: number;
  heightIn?: number;
}

/**
 * Quote carrier rates for a SPECIFIC physical ship date via the new Rate
 * Shopping API. `order` is the full Veeqo order object (needs deliver_to,
 * allocations[0].warehouse, line_items[].remote_id, number, due_date).
 * `preferredShipmentDate` is an ISO 8601 datetime (the physical ship day).
 * `parcel` overrides the package dims (lbs→oz handled by caller); when omitted
 * we fall back to the allocation's total_weight + allocation_package.
 *
 * Returns `{ available: VeeqoNormalizedRate[] }` to mirror getShippingRates so
 * callers swap endpoints without reshaping. Throws on a hard API error.
 */
export async function getRatesForShipDate(
  order: Record<string, any>,
  preferredShipmentDate: string,
  parcel?: RateShopParcel
): Promise<{ available: VeeqoNormalizedRate[] }> {
  const alloc = order.allocations?.[0];
  const wh = alloc?.warehouse ?? {};
  const to = order.deliver_to ?? {};
  const pkg = alloc?.allocation_package ?? {};

  const toAddress = {
    name: `${to.first_name ?? ""} ${to.last_name ?? ""}`.trim() || to.company || "Customer",
    // Pass company explicitly so a B2B/DC recipient's business + routing code
    // still rides on the label even after normalizeShipToName moves it out of
    // the name field.
    company: to.company || undefined,
    // Clean the phone (drop "ext."/letters) — Amazon Shipping rejects an
    // extension-bearing number as an invalid ShipTo. Email falls back to the
    // order's customer email (Amazon supplies an anonymized marketplace
    // address) since deliver_to.email is usually null on Amazon orders.
    phone: cleanPhone(to.phone),
    email: to.email || order.customer?.email || undefined,
    line1: to.address1,
    line2: to.address2 || undefined,
    town: to.city,
    postcode: to.zip,
    country_code: to.country || "US",
    county: to.state || undefined,
  };
  const fromAddress = {
    name: wh.name || wh.trading_name || "Warehouse",
    company: wh.trading_name || wh.name || undefined,
    phone: wh.phone || undefined,
    line1: wh.address_line_1 || wh.address1,
    line2: wh.address_line_2 || undefined,
    town: wh.city,
    postcode: wh.post_code || wh.postcode || wh.zip,
    country_code: wh.country || "US",
    county: wh.region || wh.state || undefined,
  };

  const weightOz = parcel?.weightOz ?? alloc?.total_weight ?? 16;
  const parcels = [
    {
      weight: weightOz,
      weight_unit: "oz",
      length: parcel?.lengthIn ?? pkg.depth ?? undefined,
      width: parcel?.widthIn ?? pkg.width ?? undefined,
      height: parcel?.heightIn ?? pkg.height ?? undefined,
      dimension_unit: "in",
    },
  ];

  // Amazon Buy Shipping needs the marketplace line ids; any other channel is
  // quoted on Veeqo's own carrier accounts and Veeqo rejects `channel_items`-less
  // Amazon quotes, so the flag must follow the order's real channel.
  const channelType = String(order.channel?.type_code ?? "").toLowerCase();
  const isAmazonOrder = channelType === "amazon" || order.channel?.name === "Merged Orders";
  const channelItems = (order.line_items ?? [])
    .map((li: any) => ({
      remote_id: String(li?.remote_id ?? li?.id ?? ""),
      quantity: Number(li?.quantity ?? 1),
    }))
    .filter((ci: { remote_id: string }) => ci.remote_id);

  const body = {
    to_address: toAddress,
    from_address: fromAddress,
    parcels,
    customer_reference: order.number,
    is_amazon_order: isAmazonOrder,
    due_date: order.due_date || undefined,
    preferred_shipment_date: preferredShipmentDate,
    channel_items: isAmazonOrder ? channelItems : undefined,
    include_unavailable_quotes: false,
  };

  // A quote buys nothing, so a 429/5xx is retried like a GET — the plan
  // quotes up to 10 orders at once and Veeqo throttles bursts.
  const resp = await veeqoFetch(
    `/shipping/api/v1/rates`,
    { method: "POST", body: JSON.stringify(body) },
    { readOnlyPost: true },
  );

  const quotes: unknown[] = resp?.quotes ?? resp?.rates ?? resp?.available ?? [];
  const available = (Array.isArray(quotes) ? quotes : []).map((q) =>
    normalizeV1Quote(q as Record<string, unknown>)
  );
  return { available };
}

/**
 * Quote for a LATER physical ship day — but verify Veeqo actually honoured
 * `preferred_shipment_date`.
 *
 * Proven live 2026-10-06 (order 112-2383265-9469867, ship-by 10/6): Veeqo
 * returned byte-identical EDDs for preferred dates 10/6, 10/7, 10/9 and 10/13.
 * The date was silently ignored, so every EDD was still "shipped today", while
 * our code measured transit from the later day. Result: UPS Ground Saver
 * Florida→Washington, really 8 days, showed "EDD 10/14 · 1 day" from 10/13 and
 * passed the frozen ≤3-day gate. Food-safety bug.
 *
 * We quote `baseYmd` (today) and `laterYmd`. If no common service's EDD moved,
 * the anchor was ignored → `anchorHonored: false`. The EDDs are returned
 * UNCHANGED (owner rule 2026-10-25: never move a carrier date) with
 * `quoteAnchorYmd` = the pickup day they really count from, so callers measure
 * transit from there and flag the quote instead of shifting it.
 */
function countMovedEdd(
  a: VeeqoNormalizedRate[],
  b: VeeqoNormalizedRate[],
): { common: number; moved: number } {
  const eddA = new Map(
    a.map((r) => [normTitle(r.title), r.delivery_promise_date]),
  );
  let common = 0;
  let moved = 0;
  for (const r of b) {
    const prev = eddA.get(normTitle(r.title));
    if (prev == null) continue;
    common++;
    if (utcToPacificYMD(prev) !== utcToPacificYMD(r.delivery_promise_date)) {
      moved++;
    }
  }
  return { common, moved };
}

export async function getRatesForLaterShipDay(
  order: Record<string, any>,
  laterYmd: string,
  baseYmd: string,
  parcel?: RateShopParcel,
  baseRates?: VeeqoNormalizedRate[],
): Promise<{
  available: VeeqoNormalizedRate[];
  anchorHonored: boolean;
  /** The pickup day the returned EDDs actually count from: `laterYmd` when
   *  Veeqo honoured it, else the next business day on/after `baseYmd`. */
  quoteAnchorYmd: string;
}> {
  const later = await getRatesForShipDate(order, `${laterYmd}T16:00:00Z`, parcel);
  if (later.available.length === 0) {
    return {
      available: [],
      anchorHonored: false,
      quoteAnchorYmd: effectiveBusinessDay(baseYmd),
    };
  }
  // Gap in carrier PICKUP days, not calendar days: a Sunday/holiday "today"
  // quote already counts from the next business day, so identical EDDs for
  // Sun vs Mon are correct (topic 135, 2026-10-25).
  const gapDays = pickupGapBusinessDays(baseYmd, laterYmd);
  if (gapDays <= 0) {
    return { available: later.available, anchorHonored: true, quoteAnchorYmd: laterYmd };
  }

  // An empty cached array is NOT usable evidence — re-fetch baseYmd if empty.
  const base =
    baseRates && baseRates.length > 0
      ? baseRates
      : (await getRatesForShipDate(order, `${baseYmd}T16:00:00Z`, parcel)).available;
  const vsBase = countMovedEdd(base, later.available);
  if (vsBase.common > 0 && vsBase.moved > 0) {
    return { available: later.available, anchorHonored: true, quoteAnchorYmd: laterYmd };
  }

  // Late-day Friday trap (2026-11-27): once today's 16:00Z (11:00 ET) anchor or
  // carrier pickup cutoff has passed, the `baseYmd` quote can come back empty
  // OR already rolled forward to Monday pickup (so Fri vs Mon EDDs match even
  // though Veeqo DOES honour preferred_shipment_date). Before refusing the
  // Monday shift, probe `laterYmd + 1 business day` (e.g. Mon vs Tue): if EDDs
  // shift between two future business days, the anchor is genuinely honoured;
  // if they still don't move, Veeqo really is ignoring the date (2026-10-06).
  const probeYmd = addBusinessDaysYmd(laterYmd, 1);
  try {
    const probe = await getRatesForShipDate(order, `${probeYmd}T16:00:00Z`, parcel);
    const vsProbe = countMovedEdd(later.available, probe.available);
    if (vsProbe.common > 0 && vsProbe.moved > 0) {
      return { available: later.available, anchorHonored: true, quoteAnchorYmd: laterYmd };
    }
  } catch (e) {
    console.warn(
      `[veeqo] later-day probe ${probeYmd} failed for order ${order.number}:`,
      e instanceof Error ? e.message : e,
    );
  }

  // Owner rule (2026-10-25): the carrier's EDD is NEVER moved. The quote is
  // returned exactly as Veeqo gave it, flagged as counting from the earlier
  // pickup day; callers measure transit from `quoteAnchorYmd` and must not
  // auto-pick it as a "cheaper later day".
  console.warn(
    `[veeqo] preferred_shipment_date ${laterYmd} IGNORED for order ${order.number} — EDDs are for pickup ${effectiveBusinessDay(baseYmd)}, left unchanged`,
  );
  return {
    available: later.available,
    anchorHonored: false,
    quoteAnchorYmd: effectiveBusinessDay(baseYmd),
  };
}

// Extract Value-Added-Service flags from a Veeqo rate object so the
// matching `/shipping/shipments` POST can echo them back. Veeqo's
// Amazon Shipping V2 errors with INVALID_VALUE_ADDED_SERVICES when the
// request VAS set doesn't match what the chosen rate offered.
//
// Confirmed Veeqo shape (verified from production diagnostic 2026-05-14):
//   rate.shipping_service_options = [
//     { key: "value_added_service__VAS_GROUP_ID_CONFIRMATION",
//       type: "select",
//       values: [{ value: "DELIVERY_CONFIRMATION", label, price, currency }, …] },
//     { key: "liability_amount",  // non-VAS option — skipped
//       type: "number",
//       validation: {min,max}, default: null },
//     …
//   ]
//
// Master rule (from Jackie's experience, confirmed by Vladimir 2026-05-14):
//   shipping_service_options === null  →  send NO VAS field at all.
//     This is how FedEx Ground Economy (SmartPost) works — the carrier
//     doesn't support VAS, so even sending `NO_CONFIRMATION` triggers
//     INVALID_VALUE_ADDED_SERVICES. Don't include the field.
//   shipping_service_options === array →  emit one key per offered VAS
//     group, picking a value from each group's `values` array.
//
// Per-group value choice:
//   1. If any value starts with "NO_" (NO_CONFIRMATION / NO_SIGNATURE) →
//      pick it (least intrusive, almost always free).
//   2. Otherwise pick the cheapest value (price 0 if available) — this
//      is what USPS Ground Advantage requires: only DELIVERY_CONFIRMATION
//      is offered, price 0, and it's effectively mandatory.
export function extractVasFromRate(
  rate: Record<string, unknown>
): Record<string, string> {
  const vas: Record<string, string> = {};

  const options = rate.shipping_service_options;
  // null options → send no VAS at all. Carriers like FedEx SmartPost
  // don't accept the field; sending it (even with a "safe" value)
  // returns INVALID_VALUE_ADDED_SERVICES.
  if (options === null) return vas;

  if (Array.isArray(options)) {
    for (const opt of options) {
      if (!opt || typeof opt !== "object") continue;
      const obj = opt as Record<string, unknown>;
      const key = typeof obj.key === "string" ? obj.key : "";
      if (!key.startsWith("value_added_service__")) continue;

      const rawValues = obj.values;
      if (!Array.isArray(rawValues) || rawValues.length === 0) continue;

      // Normalise each value entry into { value, price }.
      type Norm = { value: string; price: number };
      const parsed: Norm[] = [];
      for (const v of rawValues) {
        if (typeof v === "string" && v) {
          parsed.push({ value: v, price: 0 });
          continue;
        }
        if (v && typeof v === "object") {
          const vo = v as Record<string, unknown>;
          const val =
            typeof vo.value === "string"
              ? vo.value
              : typeof vo.id === "string"
                ? vo.id
                : null;
          if (!val) continue;
          const price =
            typeof vo.price === "number"
              ? vo.price
              : typeof vo.price === "string"
                ? parseFloat(vo.price) || 0
                : 0;
          parsed.push({ value: val, price });
        }
      }
      if (parsed.length === 0) continue;

      const noOpt = parsed.find((p) =>
        p.value.toUpperCase().startsWith("NO_")
      );
      const chosen =
        noOpt ?? parsed.reduce((a, b) => (a.price <= b.price ? a : b));
      vas[key] = chosen.value;
    }
  }

  // Legacy fallback: pre-flattened keys directly on the rate object.
  // Kept in case any carrier uses the older shape.
  for (const [key, value] of Object.entries(rate)) {
    if (
      key.startsWith("value_added_service__") &&
      typeof value === "string" &&
      !(key in vas)
    ) {
      vas[key] = value;
    }
  }

  return vas;
}

// Buy a shipping label. `vas` is passed in from the buy endpoint after
// it re-fetches the live rate and runs `extractVasFromRate` — we don't
// hardcode per-carrier here so the function works for any carrier
// without code edits when Veeqo changes its VAS contract.
export async function buyShippingLabel(payload: {
  allocationId: string;
  carrierId: string;
  remoteShipmentId: string;
  serviceType: string;
  subCarrierId: string;
  serviceCarrier: string;
  totalNetCharge: string;
  baseRate: string;
  vas?: Record<string, string>;
}) {
  const shipment: Record<string, unknown> = {
    allocation_id: payload.allocationId,
    carrier_id: payload.carrierId,
    remote_shipment_id: payload.remoteShipmentId,
    service_type: payload.serviceType,
    notify_customer: false,
    sub_carrier_id: payload.subCarrierId,
    service_carrier: payload.serviceCarrier,
    payment_method_id: null,
    total_net_charge: payload.totalNetCharge,
    base_rate: payload.baseRate,
    ...(payload.vas ?? {}),
  };

  // The OUTER `carrier` field is Veeqo's "shipping integration" name (e.g.
  // "amazon_shipping_v2"). The selected rate's `rate.carrier` IS that
  // integration name — we already pass it through as payload.carrierId —
  // so reuse it here instead of hardcoding amazon_shipping_v2. Hardcoding
  // broke every non-Amazon channel buy (eBay/TikTok/Shopify): Veeqo would
  // reject the POST because the integration name in the body didn't match
  // the carrier_id on the shipment.
  return veeqoFetch("/shipping/shipments", {
    method: "POST",
    body: JSON.stringify({ carrier: payload.carrierId, shipment }),
  });
}

/**
 * Record a shipment that already exists, without buying a label.
 *
 * This is Veeqo's documented `POST /shipments`: "records a fulfilment in Veeqo
 * — including orders shipped outside of Veeqo — without purchasing a label".
 * We hand it a tracking number we already own and it pushes the fulfilment to
 * the integrated store (`update_remote_order`), through the same channel
 * integration that ships every order today.
 *
 * This is how a merged group's tracking reaches the sibling orders. It mirrors
 * exactly what Veeqo does internally when you merge in their UI: verified
 * 2026-07-31 on order #P-1988529619, where the paid parent shipment carried a
 * $10.30 charge and each original order got a zero-cost shipment with the SAME
 * tracking number half a second later.
 *
 * `carrierId` defaults to Veeqo's built-in "Other" (3) for a carrier they
 * aren't integrated with. Pass the real carrier id when we have it — their own
 * merge mirrors use the real one, not "Other".
 *
 * NOT retried on an unknown outcome. A second call here would mark the same
 * order shipped twice and could push a duplicate fulfilment to the marketplace;
 * the caller reads state back instead.
 */
export async function createManualShipment(payload: {
  orderId: number | string;
  allocationId: number | string;
  trackingNumber: string;
  carrierId?: number;
  /** Push the fulfilment to the marketplace (Amazon/Walmart/etc). */
  updateRemoteOrder: boolean;
  notifyCustomer?: boolean;
}) {
  return veeqoFetch("/shipments", {
    method: "POST",
    body: JSON.stringify({
      shipment: {
        tracking_number_attributes: {
          tracking_number: payload.trackingNumber,
        },
        carrier_id: payload.carrierId ?? 3,
        notify_customer: payload.notifyCustomer ?? false,
        update_remote_order: payload.updateRemoteOrder,
      },
      allocation_id: Number(payload.allocationId),
      order_id: Number(payload.orderId),
    }),
  });
}

// Strip a phone number down to a carrier-safe "+digits" form. Amazon Shipping
// rejects phones carrying an extension or letters (e.g. "+1 763-225-9463 ext.
// 71791") as part of an invalid-ShipTo error. We keep a leading "+" and the
// digits, dropping everything from the first "ext"/"x<digits>" onward so the
// extension doesn't leak into the kept digits. Returns the original string when
// nothing usable remains (better to send something than empty).
export function cleanPhone(
  phone: string | null | undefined,
): string | undefined {
  if (!phone) return undefined;
  const head = phone.split(/ext|x(?=[\s.\d])/i)[0];
  const cleaned = head.replace(/[^\d+]/g, "");
  return cleaned || phone || undefined;
}

/**
 * Normalize a Veeqo order's ShipTo so the carrier (Amazon Shipping) accepts it.
 *
 * Amazon crams B2B / distribution-center recipients into the NAME field as
 * "Surname, Company - Location - RoutingCode" (e.g. last_name = "Carr, J&J -
 * MedTech Mooresville DC - SuiPOPC2382964"). The resulting full name is too long
 * / malformed, and BOTH the rate APIs reject it with a misleading
 * "Provided ShipTo address is invalid. Please check email/phone/country
 * code/postal code" carrier error — so the order can neither quote nor buy.
 *
 * Fix: when last_name contains a comma (the Amazon "Surname, Company…" pattern),
 * split it — keep the surname as the name, move the overflow into `company` so
 * the routing code still prints on the label — and strip any phone extension.
 * The corrected address is PUT back to Veeqo (so the stored address the old
 * /shipping/rates endpoint and the buy flow read is valid too) AND mutated on
 * the in-memory `order` so the immediately-following quote uses the new values.
 *
 * Idempotent: an already-clean address (no comma in last_name, clean phone) is a
 * no-op and never hits Veeqo. Returns true when it changed something.
 */
export async function normalizeShipToName(
  order: Record<string, any>,
): Promise<boolean> {
  const dt = order?.deliver_to;
  if (!dt?.id) return false;

  const lastName = String(dt.last_name ?? "");
  const commaIdx = lastName.indexOf(",");
  const phoneCleaned = cleanPhone(dt.phone);

  // Decide the new name/company split.
  let newLast = lastName;
  let newCompany: string | undefined = dt.company ?? undefined;
  if (commaIdx >= 0) {
    newLast = lastName.slice(0, commaIdx).trim();
    const overflow = lastName.slice(commaIdx + 1).trim();
    newCompany =
      [dt.company, overflow].filter(Boolean).join(" ").trim() || undefined;
  }

  const nameChanged = newLast !== lastName;
  const companyChanged = (newCompany ?? null) !== (dt.company ?? null);
  const phoneChanged = phoneCleaned !== dt.phone && phoneCleaned != null;
  if (!nameChanged && !companyChanged && !phoneChanged) return false;

  const attrs: Record<string, unknown> = { id: dt.id };
  if (nameChanged) attrs.last_name = newLast;
  if (companyChanged) attrs.company = newCompany ?? null;
  if (phoneChanged) attrs.phone = phoneCleaned;

  await veeqoFetch(`/orders/${order.id}`, {
    method: "PUT",
    body: JSON.stringify({ order: { deliver_to_attributes: attrs } }),
  });

  // Reflect the change on the in-memory order so the caller's next quote (which
  // reads order.deliver_to) sees the corrected values without a re-fetch.
  if (nameChanged) dt.last_name = newLast;
  if (companyChanged) dt.company = newCompany ?? null;
  if (phoneChanged) dt.phone = phoneCleaned;
  return true;
}

// Set tag on a product (Frozen / Dry)
export async function setProductTag(
  productId: number,
  tagName: "Frozen" | "Dry"
) {
  const colour = tagName === "Frozen" ? "blue" : "green";
  return veeqoFetch(`/products/${productId}`, {
    method: "PUT",
    body: JSON.stringify({
      product: {
        tags_attributes: [{ name: tagName, colour }],
      },
    }),
  });
}

/**
 * Update an order's dispatch_date in Veeqo (the field that drives the
 * Ship Date the carrier-rate API uses). Returns the updated order so the
 * caller can read back the saved value if needed.
 *
 * Used by the Frozen "Ship Date Trick" — temporarily shifting an order's
 * dispatch_date to next Monday lets us pull a different rate set from
 * Veeqo, compare it against today's rates, and restore the original date
 * if Monday didn't win.
 */
export async function updateOrderDispatchDate(
  orderId: number | string,
  isoDate: string
) {
  return veeqoFetch(`/orders/${orderId}`, {
    method: "PUT",
    body: JSON.stringify({
      order: {
        dispatch_date: isoDate,
      },
    }),
  });
}

/**
 * Push parcel dimensions + weight to an allocation's "allocation_package"
 * so the next `/shipping/rates/{allocationId}?from_allocation_package=true`
 * call quotes against the new packaging.
 *
 * Units: weight in `oz`, dimensions in `in` (we receive lbs+inches from
 * the UI and convert here so callers don't have to think about it).
 *
 * `save_for_similar_shipments` default is `false` — Veeqo's
 * /api/operations/update-allocation-package docs explicitly say
 * "Should be false" when dimensions are set via the API. Earlier we
 * sent `true` (thinking it was what made Veeqo remember the dims for
 * the next order with the same SKU/qty), but that triggered silent
 * 422 / non-persistence on at least some allocations — the PUT
 * appeared to succeed but Veeqo's own UI / rate quotes kept showing
 * the original packaging. Our DB already remembers per-SKU dims via
 * SkuShippingData / PackingProfile, so we don't need Veeqo to.
 */
export async function updateAllocationPackage(
  allocationId: number | string,
  packageDims: {
    weightLbs: number;
    lengthIn: number;
    widthIn: number;
    heightIn: number;
    saveForSimilar?: boolean;
  },
) {
  const body = {
    allocation_package: {
      // lbs → oz (Veeqo's accepted units per /api/operations/update-allocation-package)
      weight: Math.round(packageDims.weightLbs * 16 * 100) / 100,
      weight_unit: "oz",
      // Veeqo uses width / height / depth; map our L/W/H so the longest
      // dimension becomes `depth` (Veeqo's convention for shipping label
      // length).
      depth: packageDims.lengthIn,
      width: packageDims.widthIn,
      height: packageDims.heightIn,
      dimensions_unit: "in",
      package_provider: "CUSTOM",
      package_selection_source: "ONE_OFF",
      save_for_similar_shipments: packageDims.saveForSimilar ?? false,
    },
  };
  return veeqoFetch(`/allocations/${allocationId}/allocation_package`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// Add employee note to order
export async function addEmployeeNote(orderId: number, text: string) {
  return veeqoFetch(`/orders/${orderId}`, {
    method: "PUT",
    body: JSON.stringify({
      order: {
        employee_notes_attributes: [{ text }],
      },
    }),
  });
}

// Convert a Veeqo UTC timestamp to the YYYY-MM-DD string Veeqo's own UI
// displays — Pacific. Veeqo encodes dispatch deadlines as the END of a
// PT calendar day (e.g. `2026-06-05T06:59:59.000Z` = 23:59 PT Jun 4),
// so any other anchor would push those orders into the next calendar
// day and Today/Tomorrow buckets wouldn't agree with Veeqo's "Today"
// badge. Confirmed empirically 2026-06-04 via /api/diag/tz: order
// 113-9443744-1379467 had dispatch_date encoded that way and was
// rendering as 6/5 under Eastern while Veeqo showed 6/4.
//
// History note: an earlier refactor (2026-06-04 same day) tried
// Eastern to "unify on Miami time" — but Miami is the operator's
// chair, not where the data lives. Operator-local "today" still uses
// `todayNY` for the date picker default, etc.
export function veeqoDateToLocal(utcDate: string): string {
  return utcToPacificYMD(utcDate);
}

// Get "today" in America/New_York timezone.
// Re-exported here as an alias of `todayNY` for backward compatibility
// with the many callers that import from veeqo/client. The body has
// always been NY-anchored; only the import path changes.
export function getTodayNY(): string {
  return todayNY();
}
