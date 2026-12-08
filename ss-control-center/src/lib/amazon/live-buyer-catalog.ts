/**
 * Live buyer-facing Amazon.com catalog truth resolver (title + MAIN image).
 *
 * Veeqo does NOT re-pull Amazon product titles or main images after initial
 * import (and freezes `sellable.image_url` on already-imported orders), so
 * SS Command Center cards can display stale titles or old infographic photos
 * that no longer match `amazon.com/dp/{ASIN}`.
 *
 * Resolution strategy (best-effort, request-deadline-bounded, never blocks):
 *   1. Resolve ASIN per `(storeIndex, sku)` from:
 *      - Explicit ASIN / unambiguous single-ASIN Veeqo Amazon link
 *      - L1 in-memory SKU→ASIN cache (6h hit / 15m miss)
 *      - Indexed DB lookup on `AmazonListingHealthItem` (skipped for known
 *        stores on explicit `bypassCache: true` refresh so Listings confirms)
 *      - SP-API Listings Items API (`summaries` only) for any remaining SKU
 *   2. Batch-fetch buyer-facing content from Amazon Catalog Items API
 *      (`GET /catalog/2022-04-01/items?identifiers=...&pageSize=20`, following
 *      `pagination.nextToken` until complete). Only US (`ATVPDKIKX0DER`)
 *      summaries/images are accepted — foreign marketplaces are never used.
 *   3. Cache buyer-facing `{ title, mainImageUrl }` per ASIN for 30 minutes
 *      (5m miss, written ONLY after a complete valid Catalog response), with
 *      `bypassCache: true` for explicit operator refreshes.
 */

import { prisma } from "@/lib/prisma";
import { MARKETPLACE_ID, spApiGet } from "@/lib/amazon-sp-api/client";
import { getListing, type ListingItem } from "@/lib/amazon-sp-api/listings";
import { getMerchantToken } from "@/lib/amazon-sp-api/sellers";

export interface LiveAmazonLookupItem {
  /** Store index 1..5 when known; null when Amazon channel isn't tied to one store. */
  storeIndex: number | null;
  /** Seller SKU from Veeqo or order record. */
  sku?: string | null;
  /** Optional ASIN if already known. */
  asin?: string | null;
  /**
   * Provenance of `asin` when supplied:
   * - `"authoritative"` (default, e.g. historical shipment record): kept on Refresh.
   * - `"veeqo"` (cached Veeqo channel link): re-confirmed via Listings API on
   *   `bypassCache: true` Refresh (falling back to the Veeqo ASIN if Listings fails).
   */
  asinSource?: "authoritative" | "veeqo";
}

export interface LiveAmazonBuyerContent {
  asin: string | null;
  title: string | null;
  mainImageUrl: string | null;
  source: "catalog" | "listings";
}

export interface CatalogImageEntry {
  link?: string | null;
  variant?: string | null;
  height?: number | null;
  width?: number | null;
}

interface CatalogItemPayload {
  asin?: string;
  summaries?: Array<{
    marketplaceId?: string;
    itemName?: string;
  }>;
  images?: Array<{
    marketplaceId?: string;
    images?: CatalogImageEntry[];
  }>;
}

interface SkuAsinCacheEntry {
  asin: string | null;
  listingTitle: string | null;
  listingImage: string | null;
  at: number;
}

interface AsinCatalogCacheEntry {
  title: string | null;
  mainImageUrl: string | null;
  at: number;
}

export interface LiveBuyerCatalogDeps {
  findHealthItemsByPairs?: (
    pairs: Array<{ storeIndex: number; sku: string }>,
  ) => Promise<Array<{ storeIndex: number; sku: string; asin: string | null }>>;
  findHealthItemsBySkus?: (
    skus: string[],
  ) => Promise<Array<{ storeIndex: number; sku: string; asin: string | null }>>;
  fetchListingSummary?: (
    storeIndex: number,
    sku: string,
    signal?: AbortSignal,
  ) => Promise<{ asin: string | null; title: string | null; mainImageUrl: string | null } | null>;
  fetchCatalogBatch?: (
    storeIndex: number,
    asins: string[],
    signal?: AbortSignal,
    pageToken?: string,
  ) => Promise<unknown>;
  now?: () => number;
}

export interface ResolveLiveAmazonOptions {
  /** Skip in-memory caches (and DB SKU→ASIN for known stores) on manual Refresh. */
  bypassCache?: boolean;
  /** Request-wide deadline in ms (default 8000). */
  timeoutMs?: number;
  /** Dependency overrides for unit tests. */
  deps?: LiveBuyerCatalogDeps;
}

const SKU_ASIN_HIT_TTL_MS = 6 * 60 * 60 * 1000; // 6h (SKU→ASIN is stable)
const SKU_ASIN_MISS_TTL_MS = 15 * 60 * 1000; // 15m
const CATALOG_HIT_TTL_MS = 30 * 60 * 1000; // 30m (fresh buyer-facing title/image)
const CATALOG_MISS_TTL_MS = 5 * 60 * 1000; // 5m
const MAX_CACHE_ENTRIES = 2500;
const CATALOG_BATCH_SIZE = 20;
const MAX_CATALOG_PAGES_PER_BATCH = 5;
const LISTINGS_CONCURRENCY = 5;
const FALLBACK_CATALOG_STORES = [1, 3, 5, 2];
const DEFAULT_TIMEOUT_MS = 8000;

const skuAsinCache = new Map<string, SkuAsinCacheEntry>();
const asinCatalogCache = new Map<string, AsinCatalogCacheEntry>();

const ASIN_RE = /^[A-Z0-9]{10}$/;
const AMAZON_PATH_ASIN_RE = /\/(?:dp|gp\/product)\/(B0[A-Z0-9]{8}|[A-Z0-9]{10})(?:[/?#]|$)/i;
const NON_AMAZON_NAME_RE = /walmart|shopify|ebay|tiktok|etsy|still[\s_-]*frozen|nan[\s_-]*health/i;

export function clearLiveAmazonBuyerCatalogCache(): void {
  skuAsinCache.clear();
  asinCatalogCache.clear();
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function normalizeAsin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toUpperCase();
  return ASIN_RE.test(cleaned) ? cleaned : null;
}

/**
 * Extract an Amazon ASIN from a verified `amazon.com` URL (`/dp/` or `/gp/product/`).
 * Rejects non-Amazon hosts (e.g. arbitrary URLs containing `/dp/`).
 */
export function extractAsinFromUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "amazon.com" && !host.endsWith(".amazon.com")) return null;
  const m = AMAZON_PATH_ASIN_RE.exec(parsed.pathname);
  return m?.[1] ? normalizeAsin(m[1]) : null;
}

/**
 * Extract an unambiguous Amazon ASIN from a Veeqo sellable's Amazon channel links.
 * - Prefers sellable-level `channel_sellables[*].url`; returns null if multiple
 *   conflicting ASINs exist on the same sellable.
 * - Only inspects master-level `product.channel_products` when the product does
 *   NOT carry multiple sellables AND all Amazon links agree on 1 single ASIN.
 */
export function extractAsinFromVeeqoSellable(sellable: unknown): string | null {
  if (!sellable || typeof sellable !== "object") return null;
  const s = sellable as Record<string, unknown>;
  const channelSellables = Array.isArray(s.channel_sellables) ? s.channel_sellables : [];
  const sellableAsins = new Set<string>();
  for (const cs of channelSellables) {
    if (cs && typeof cs === "object") {
      const asin = extractAsinFromUrl((cs as Record<string, unknown>).url);
      if (asin) sellableAsins.add(asin);
    }
  }
  if (sellableAsins.size === 1) return [...sellableAsins][0];
  if (sellableAsins.size > 1) return null;

  const prod = s.product;
  if (prod && typeof prod === "object") {
    const p = prod as Record<string, unknown>;
    const prodSellables = Array.isArray(p.sellables) ? p.sellables : null;
    if (prodSellables && prodSellables.length > 1) return null;
    const channelProducts = Array.isArray(p.channel_products) ? p.channel_products : [];
    const prodAsins = new Set<string>();
    for (const cp of channelProducts) {
      if (cp && typeof cp === "object") {
        const asin = extractAsinFromUrl((cp as Record<string, unknown>).url);
        if (asin) prodAsins.add(asin);
      }
    }
    if (prodAsins.size === 1) return [...prodAsins][0];
  }
  return null;
}

/**
 * Map a Veeqo channel name + type_code to an Amazon SP-API store index (1..5).
 * Requires canonical Amazon channel evidence:
 *   - When `channelTypeCode` is present, it MUST contain `"amazon"` (rejecting
 *     `"walmart"`, `"manual"`, `"shopify"`, `"tiktok"`, `"ebay"`, etc.).
 *   - When `channelTypeCode` is missing, rejects ambiguous names like
 *     `"SIRIUS TRADING INTERNATIONAL"` (which is shared with Walmart) unless
 *     the name explicitly identifies Amazon.
 */
export function inferAmazonStoreIndex(
  channelName: string | null | undefined,
  channelTypeCode?: string | null,
): number | null {
  const type = (channelTypeCode ?? "").trim().toLowerCase();
  const name = (channelName ?? "").trim().toLowerCase();
  if (type) {
    if (!type.includes("amazon")) return null;
  } else {
    if (!name || NON_AMAZON_NAME_RE.test(name)) return null;
    // Sirius operates on both Walmart and Amazon; never infer Amazon for
    // Sirius without an explicit amazon type_code or "amazon" in the name.
    if (name.includes("sirius") && !name.includes("amazon")) return null;
    const looksAmazon =
      name.includes("amazon") ||
      /salutem|amz|commerce|retailer|distributor|personal/.test(name);
    if (!looksAmazon) return null;
  }

  if (name.includes("salutem")) return 1;
  if (name.includes("personal") || name.includes("vladimir")) return 2;
  if (name.includes("amz") || name.includes("commerce")) return 3;
  if (name.includes("sirius")) return 4;
  if (name.includes("retailer") || name.includes("distributor")) return 5;
  return null;
}

/** Canonical lookup key for `resolveLiveAmazonBuyerCatalog` results. */
export function liveAmazonLookupKey(item: LiveAmazonLookupItem): string {
  const asin = normalizeAsin(item.asin);
  const sku = (item.sku ?? "").trim();
  const store = item.storeIndex != null ? String(item.storeIndex) : "_";
  return `${store}|${sku}|${asin ?? ""}`;
}

export function lookupLiveAmazonContent(
  resolved: ReadonlyMap<string, LiveAmazonBuyerContent>,
  item: LiveAmazonLookupItem,
): LiveAmazonBuyerContent | null {
  return resolved.get(liveAmazonLookupKey(item)) ?? null;
}

/**
 * Pick the best buyer-facing MAIN image from Catalog Items API `images[]`.
 * Strictly requires `variant === "MAIN"` so infographic slots (PT01/PT02) are
 * never promoted as main product photos. Prefers crisp web sizes (400–1200px,
 * closest to 600px) over tiny 75px thumbnails or oversized 2000px+ raw files.
 */
export function pickBuyerFacingCatalogImage(
  images: readonly CatalogImageEntry[] | null | undefined,
): string | null {
  if (!Array.isArray(images) || images.length === 0) return null;
  const mains = images
    .filter((im) => {
      const variant = (im?.variant ?? "").trim().toUpperCase();
      const link = typeof im?.link === "string" ? im.link.trim() : "";
      return variant === "MAIN" && link.length > 0;
    })
    .map((im) => ({
      link: (im.link as string).trim(),
      dim: Math.max(Number(im.height ?? 0) || 0, Number(im.width ?? 0) || 0),
    }));

  if (mains.length === 0) return null;

  // Tier 1: crisp web-friendly MAIN image (400..1200px), closest to 600px
  const webSized = mains
    .filter((m) => m.dim >= 400 && m.dim <= 1200)
    .sort((a, b) => Math.abs(a.dim - 600) - Math.abs(b.dim - 600));
  if (webSized.length > 0) return webSized[0].link;

  // Tier 2: high-res (>1200px), pick smallest high-res to save bandwidth
  const hiRes = mains
    .filter((m) => m.dim > 1200)
    .sort((a, b) => a.dim - b.dim);
  if (hiRes.length > 0) return hiRes[0].link;

  // Tier 3: fallback among remaining MAIN entries, largest first
  mains.sort((a, b) => b.dim - a.dim);
  return mains[0].link;
}

function selectMarketplaceEntry<T extends { marketplaceId?: string }>(
  entries: readonly T[],
  marketplaceId: string,
): T | undefined {
  // Strictly require exact US marketplaceId — never accept foreign or
  // untagged marketplace entries.
  return entries.find((e) => e?.marketplaceId === marketplaceId);
}

/**
 * Parse a Catalog Items API `2022-04-01` batch page.
 * Strictly requires US (`marketplaceId`) summaries & images so foreign
 * marketplace content can never leak into US cards.
 */
export function parseCatalogBatchResponse(
  response: unknown,
  marketplaceId: string = MARKETPLACE_ID,
): Map<string, { title: string | null; mainImageUrl: string | null }> {
  const out = new Map<string, { title: string | null; mainImageUrl: string | null }>();
  if (!response || typeof response !== "object") return out;
  const items = (response as { items?: unknown }).items;
  if (!Array.isArray(items)) return out;

  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as CatalogItemPayload;
    const asin = normalizeAsin(item.asin);
    if (!asin) continue;

    const summaries = Array.isArray(item.summaries) ? item.summaries : [];
    const summary = selectMarketplaceEntry(summaries, marketplaceId);
    const title =
      typeof summary?.itemName === "string" && summary.itemName.trim()
        ? summary.itemName.trim()
        : null;

    const imageSets = Array.isArray(item.images) ? item.images : [];
    const imgSet = selectMarketplaceEntry(imageSets, marketplaceId);
    const mainImageUrl = pickBuyerFacingCatalogImage(imgSet?.images);

    if (title || mainImageUrl) {
      out.set(asin, { title, mainImageUrl });
    }
  }
  return out;
}

type PaginationParse =
  | { ok: true; nextToken: string | null }
  | { ok: false };

function parseCatalogPagination(response: unknown): PaginationParse {
  if (!response || typeof response !== "object") return { ok: false };
  const record = response as Record<string, unknown>;
  if (!("pagination" in record) || record.pagination === undefined) {
    return { ok: true, nextToken: null };
  }
  const pagination = record.pagination;
  // Explicit `pagination: null` or non-object is malformed — reject so we never
  // negative-cache misses from a corrupted upstream payload.
  if (pagination === null || typeof pagination !== "object" || Array.isArray(pagination)) {
    return { ok: false };
  }
  const pagRec = pagination as Record<string, unknown>;
  if (!("nextToken" in pagRec) || pagRec.nextToken === undefined) {
    return { ok: true, nextToken: null };
  }
  const tok = pagRec.nextToken;
  if (typeof tok !== "string") {
    return { ok: false };
  }
  const trimmed = tok.trim();
  return { ok: true, nextToken: trimmed || null };
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isValidCatalogResponse(response: unknown): boolean {
  return Boolean(
    response &&
      typeof response === "object" &&
      Array.isArray((response as { items?: unknown }).items),
  );
}

function makeTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function defaultFindHealthItemsByPairs(
  pairs: Array<{ storeIndex: number; sku: string }>,
): Promise<Array<{ storeIndex: number; sku: string; asin: string | null }>> {
  if (pairs.length === 0) return [];
  return prisma.amazonListingHealthItem.findMany({
    where: {
      OR: pairs.map((p) => ({ storeIndex: p.storeIndex, sku: p.sku })),
      asin: { not: null },
    },
    select: { storeIndex: true, sku: true, asin: true },
  });
}

async function defaultFindHealthItemsBySkus(
  skus: string[],
): Promise<Array<{ storeIndex: number; sku: string; asin: string | null }>> {
  if (skus.length === 0) return [];
  return prisma.amazonListingHealthItem.findMany({
    where: {
      sku: { in: skus },
      asin: { not: null },
    },
    select: { storeIndex: true, sku: true, asin: true },
  });
}

async function defaultFetchListingSummary(
  storeIndex: number,
  sku: string,
  signal?: AbortSignal,
): Promise<{ asin: string | null; title: string | null; mainImageUrl: string | null } | null> {
  const sellerId = await getMerchantToken(storeIndex, signal);
  const item: ListingItem = await getListing(storeIndex, sellerId, sku, {
    includedData: ["summaries"],
    signal,
  });
  const summaries = Array.isArray(item?.summaries) ? item.summaries : [];
  const summary = selectMarketplaceEntry(summaries, MARKETPLACE_ID);
  if (!summary) return null;
  const asin = normalizeAsin(summary.asin);
  const title = summary.itemName?.trim() || null;
  const mainImageUrl = summary.mainImage?.link?.trim() || null;
  if (!asin && !title && !mainImageUrl) return null;
  return { asin, title, mainImageUrl };
}

async function defaultFetchCatalogBatch(
  storeIndex: number,
  asins: string[],
  signal?: AbortSignal,
  pageToken?: string,
): Promise<unknown> {
  const params: Record<string, string> = {
    identifiers: asins.join(","),
    identifiersType: "ASIN",
    marketplaceIds: MARKETPLACE_ID,
    includedData: "images,summaries",
    // Amazon Catalog Items API defaults pageSize to 10; request 20 explicitly
    // and still follow pagination.nextToken in the caller in case of splits.
    pageSize: String(CATALOG_BATCH_SIZE),
  };
  if (pageToken) params.pageToken = pageToken;
  return spApiGet("/catalog/2022-04-01/items", {
    storeId: `store${storeIndex}`,
    signal,
    retries: 2,
    params,
  });
}

/**
 * Resolve live buyer-facing Amazon.com titles & MAIN images for a batch of
 * Amazon order line items. Completely fail-safe & bounded by a single
 * request-wide deadline (`timeoutMs`, default 8s).
 */
export async function resolveLiveAmazonBuyerCatalog(
  items: readonly LiveAmazonLookupItem[],
  opts: ResolveLiveAmazonOptions = {},
): Promise<Map<string, LiveAmazonBuyerContent>> {
  const result = new Map<string, LiveAmazonBuyerContent>();
  if (items.length === 0) return result;

  const bypassCache = Boolean(opts.bypassCache);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestSignal = makeTimeoutSignal(timeoutMs);
  const nowFn = opts.deps?.now ?? Date.now;
  const findByPairs = opts.deps?.findHealthItemsByPairs ?? defaultFindHealthItemsByPairs;
  const findBySkus = opts.deps?.findHealthItemsBySkus ?? defaultFindHealthItemsBySkus;
  const fetchListing = opts.deps?.fetchListingSummary ?? defaultFetchListingSummary;
  const fetchCatalogBatch = opts.deps?.fetchCatalogBatch ?? defaultFetchCatalogBatch;

  interface WorkEntry {
    key: string;
    storeIndex: number | null;
    sku: string;
    asin: string | null;
    fallbackVeeqoAsin: string | null;
    listingTitle: string | null;
    listingImage: string | null;
  }

  const workByKey = new Map<string, WorkEntry>();
  for (const raw of items) {
    const sku = (raw.sku ?? "").trim();
    const asin = normalizeAsin(raw.asin);
    if (!sku && !asin) continue;
    const storeIndex =
      typeof raw.storeIndex === "number" && Number.isInteger(raw.storeIndex) && raw.storeIndex > 0
        ? raw.storeIndex
        : null;
    const key = liveAmazonLookupKey({ storeIndex, sku, asin });
    // On explicit Refresh (`bypassCache: true`), if the supplied ASIN came from
    // a potentially stale Veeqo link and we know (storeIndex, sku), re-confirm
    // via Listings API while keeping the Veeqo ASIN as a fallback.
    const reconfirmVeeqoAsin =
      bypassCache &&
      raw.asinSource === "veeqo" &&
      storeIndex != null &&
      sku.length > 0 &&
      asin !== null;
    if (!workByKey.has(key)) {
      workByKey.set(key, {
        key,
        storeIndex,
        sku,
        asin: reconfirmVeeqoAsin ? null : asin,
        fallbackVeeqoAsin: reconfirmVeeqoAsin ? asin : null,
        listingTitle: null,
        listingImage: null,
      });
    }
  }

  const entries = [...workByKey.values()];
  if (entries.length === 0) return result;

  const now = nowFn();

  // ── Step 1: Check L1 SKU→ASIN cache for entries without an explicit ASIN ──
  const needDbPairs = new Map<string, { storeIndex: number; sku: string }>();
  const needDbSkusOnly = new Set<string>();
  const needAsinLookup: WorkEntry[] = [];

  for (const e of entries) {
    if (e.asin) continue;
    const cacheKey = `${e.storeIndex ?? "_"}:${e.sku}`;
    const cached = !bypassCache ? skuAsinCache.get(cacheKey) : undefined;
    if (cached) {
      const hit = Boolean(cached.asin || cached.listingTitle || cached.listingImage);
      const ttl = hit ? SKU_ASIN_HIT_TTL_MS : SKU_ASIN_MISS_TTL_MS;
      if (now - cached.at < ttl) {
        e.asin = cached.asin;
        e.listingTitle = cached.listingTitle;
        e.listingImage = cached.listingImage;
        continue;
      }
    }
    needAsinLookup.push(e);
    if (e.storeIndex != null) {
      // On explicit Refresh (`bypassCache: true`), skip stale DB SKU→ASIN rows
      // for known stores so SP-API Listings confirms current SKU→ASIN mapping.
      if (!bypassCache) {
        needDbPairs.set(`${e.storeIndex}:${e.sku}`, { storeIndex: e.storeIndex, sku: e.sku });
      }
    } else if (e.sku) {
      needDbSkusOnly.add(e.sku);
    }
  }

  // ── Step 2: Indexed DB lookup (`AmazonListingHealthItem`) bounded by deadline ──
  if (!requestSignal?.aborted && (needDbPairs.size > 0 || needDbSkusOnly.size > 0)) {
    const [pairRows, skuOnlyRows] = await Promise.all([
      needDbPairs.size > 0
        ? raceWithSignal(findByPairs([...needDbPairs.values()]), requestSignal).catch(() => [])
        : Promise.resolve([]),
      needDbSkusOnly.size > 0
        ? raceWithSignal(findBySkus([...needDbSkusOnly]), requestSignal).catch(() => [])
        : Promise.resolve([]),
    ]);

    const asinByStoreSku = new Map<string, string>();
    for (const r of pairRows) {
      const a = normalizeAsin(r.asin);
      if (a) asinByStoreSku.set(`${r.storeIndex}:${r.sku}`, a);
    }

    // For storeIndex === null, only accept a SKU-only DB match when every row
    // for that SKU points to the exact same ASIN.
    const asinsBySku = new Map<string, Set<string>>();
    for (const r of skuOnlyRows) {
      const a = normalizeAsin(r.asin);
      if (!a) continue;
      const set = asinsBySku.get(r.sku) ?? new Set<string>();
      set.add(a);
      asinsBySku.set(r.sku, set);
    }

    for (const e of needAsinLookup) {
      if (e.asin) continue;
      if (e.storeIndex != null) {
        const hit = asinByStoreSku.get(`${e.storeIndex}:${e.sku}`);
        if (hit) {
          e.asin = hit;
          setBounded(skuAsinCache, `${e.storeIndex}:${e.sku}`, {
            asin: hit,
            listingTitle: null,
            listingImage: null,
            at: now,
          });
        }
      } else {
        const set = asinsBySku.get(e.sku);
        if (set && set.size === 1) {
          const onlyAsin = [...set][0];
          e.asin = onlyAsin;
          setBounded(skuAsinCache, `_:${e.sku}`, {
            asin: onlyAsin,
            listingTitle: null,
            listingImage: null,
            at: now,
          });
        }
      }
    }
  }

  // ── Step 3: SP-API Listings Items API (`summaries`) for SKUs still missing ASIN ──
  const needListingApi = new Map<string, { storeIndex: number; sku: string; targets: WorkEntry[] }>();
  for (const e of needAsinLookup) {
    if (e.asin || e.storeIndex == null || !e.sku) continue;
    const k = `${e.storeIndex}:${e.sku}`;
    const grp = needListingApi.get(k) ?? { storeIndex: e.storeIndex, sku: e.sku, targets: [] };
    grp.targets.push(e);
    needListingApi.set(k, grp);
  }

  const listingJobs = [...needListingApi.values()];
  if (listingJobs.length > 0 && !requestSignal?.aborted) {
    let idx = 0;
    const worker = async () => {
      while (idx < listingJobs.length && !requestSignal?.aborted) {
        const job = listingJobs[idx++];
        let entry: SkuAsinCacheEntry = {
          asin: null,
          listingTitle: null,
          listingImage: null,
          at: nowFn(),
        };
        let succeeded = false;
        try {
          const summary = await fetchListing(job.storeIndex, job.sku, requestSignal);
          succeeded = true;
          if (summary) {
            entry = {
              asin: normalizeAsin(summary.asin),
              listingTitle: summary.title?.trim() || null,
              listingImage: summary.mainImageUrl?.trim() || null,
              at: nowFn(),
            };
          }
        } catch {
          // Transient error / suspended store / deadline — don't fail the batch
        }
        if (succeeded) {
          setBounded(skuAsinCache, `${job.storeIndex}:${job.sku}`, entry);
        }
        for (const t of job.targets) {
          if (entry.asin) t.asin = entry.asin;
          if (entry.listingTitle) t.listingTitle = entry.listingTitle;
          if (entry.listingImage) t.listingImage = entry.listingImage;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(LISTINGS_CONCURRENCY, listingJobs.length) }, worker),
    );
  }

  // If bypassCache skipped DB/Veeqo ASIN and Listings API failed (e.g. store
  // suspended or timed out), restore fallback Veeqo ASIN or DB ASIN so Catalog
  // Items API can still resolve via a healthy store token.
  if (bypassCache) {
    const fallbackPairs = new Map<string, { storeIndex: number; sku: string }>();
    const fallbackEntries: WorkEntry[] = [];
    for (const e of needAsinLookup) {
      if (!e.asin && e.fallbackVeeqoAsin) {
        e.asin = e.fallbackVeeqoAsin;
        continue;
      }
      if (!e.asin && e.storeIndex != null && e.sku) {
        fallbackEntries.push(e);
        fallbackPairs.set(`${e.storeIndex}:${e.sku}`, { storeIndex: e.storeIndex, sku: e.sku });
      }
    }
    if (fallbackPairs.size > 0 && !requestSignal?.aborted) {
      const rows = await raceWithSignal(
        findByPairs([...fallbackPairs.values()]),
        requestSignal,
      ).catch(() => []);
      const asinByPair = new Map<string, string>();
      for (const r of rows) {
        const a = normalizeAsin(r.asin);
        if (a) asinByPair.set(`${r.storeIndex}:${r.sku}`, a);
      }
      for (const e of fallbackEntries) {
        const hit = asinByPair.get(`${e.storeIndex}:${e.sku}`);
        if (hit) e.asin = hit;
      }
    }
  }

  // ── Step 4: Batch Catalog Items API (`2022-04-01`) with full pagination ──
  const catalogByAsin = new Map<string, { title: string | null; mainImageUrl: string | null }>();
  const asinsToFetch: string[] = [];
  const seenAsin = new Set<string>();
  const preferredStores: number[] = [];

  for (const e of entries) {
    if (e.storeIndex != null && !preferredStores.includes(e.storeIndex)) {
      preferredStores.push(e.storeIndex);
    }
    if (!e.asin || seenAsin.has(e.asin)) continue;
    seenAsin.add(e.asin);

    const cached = !bypassCache ? asinCatalogCache.get(e.asin) : undefined;
    if (cached) {
      const hit = Boolean(cached.title || cached.mainImageUrl);
      const ttl = hit ? CATALOG_HIT_TTL_MS : CATALOG_MISS_TTL_MS;
      if (now - cached.at < ttl) {
        if (hit) {
          catalogByAsin.set(e.asin, {
            title: cached.title,
            mainImageUrl: cached.mainImageUrl,
          });
        }
        continue;
      }
    }
    asinsToFetch.push(e.asin);
  }

  const orderedPreferred = [
    ...preferredStores.filter((s) => s !== 4),
    ...FALLBACK_CATALOG_STORES.filter((s) => !preferredStores.includes(s)),
    ...preferredStores.filter((s) => s === 4),
  ];
  const candidateStores = [...new Set(orderedPreferred)];

  if (asinsToFetch.length > 0 && candidateStores.length > 0 && !requestSignal?.aborted) {
    const chunks: string[][] = [];
    for (let i = 0; i < asinsToFetch.length; i += CATALOG_BATCH_SIZE) {
      chunks.push(asinsToFetch.slice(i, i + CATALOG_BATCH_SIZE));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        if (requestSignal?.aborted) return;
        let parsed: Map<string, { title: string | null; mainImageUrl: string | null }> | null =
          null;
        let responseComplete = false;

        for (const storeIdx of candidateStores) {
          if (requestSignal?.aborted) break;
          try {
            const combined = new Map<
              string,
              { title: string | null; mainImageUrl: string | null }
            >();
            let nextToken: string | undefined;
            let pages = 0;
            let validAllPages = true;

            while (pages < MAX_CATALOG_PAGES_PER_BATCH) {
              if (requestSignal?.aborted) {
                validAllPages = false;
                break;
              }
              const raw = await fetchCatalogBatch(storeIdx, chunk, requestSignal, nextToken);
              if (!isValidCatalogResponse(raw)) {
                validAllPages = false;
                break;
              }
              const pageInfo = parseCatalogPagination(raw);
              if (!pageInfo.ok) {
                validAllPages = false;
                break;
              }
              pages++;
              for (const [a, content] of parseCatalogBatchResponse(raw, MARKETPLACE_ID)) {
                combined.set(a, content);
              }
              if (!pageInfo.nextToken) {
                nextToken = undefined;
                break;
              }
              nextToken = pageInfo.nextToken;
            }

            if (validAllPages) {
              parsed = combined;
              // Complete only when pagination reached the end without hitting the page cap.
              responseComplete = nextToken === undefined;
              break;
            }
          } catch {
            // Try next healthy store's SP-API token (Catalog Items API is marketplace-global)
          }
        }
        if (!parsed) return; // All stores failed or invalid — do not poison negative cache

        const stamp = nowFn();
        for (const asin of chunk) {
          const hit = parsed.get(asin);
          if (hit && (hit.title || hit.mainImageUrl)) {
            catalogByAsin.set(asin, hit);
            setBounded(asinCatalogCache, asin, {
              title: hit.title,
              mainImageUrl: hit.mainImageUrl,
              at: stamp,
            });
          } else if (responseComplete) {
            // Only negative-cache misses when the full paginated response completed.
            setBounded(asinCatalogCache, asin, {
              title: null,
              mainImageUrl: null,
              at: stamp,
            });
          }
        }
      }),
    );
  }

  // ── Step 5: Assemble final map (Catalog truth wins; Listings summary is fallback) ──
  for (const e of entries) {
    const cat = e.asin ? catalogByAsin.get(e.asin) : undefined;
    const title = cat?.title ?? e.listingTitle ?? null;
    const mainImageUrl = cat?.mainImageUrl ?? e.listingImage ?? null;
    if (!title && !mainImageUrl) continue;
    result.set(e.key, {
      asin: e.asin,
      title,
      mainImageUrl,
      source: cat && (cat.title || cat.mainImageUrl) ? "catalog" : "listings",
    });
  }

  return result;
}
