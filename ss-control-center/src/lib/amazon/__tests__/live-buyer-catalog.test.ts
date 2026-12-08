import test from "node:test";
import assert from "node:assert/strict";
import {
  clearLiveAmazonBuyerCatalogCache,
  extractAsinFromUrl,
  extractAsinFromVeeqoSellable,
  inferAmazonStoreIndex,
  lookupLiveAmazonContent,
  parseCatalogBatchResponse,
  pickBuyerFacingCatalogImage,
  resolveLiveAmazonBuyerCatalog,
  type LiveBuyerCatalogDeps,
} from "../live-buyer-catalog";

test("extractAsinFromUrl validates amazon.com host and rejects other hosts", () => {
  assert.equal(
    extractAsinFromUrl("https://amazon.com/dp/B0H85RZDX5"),
    "B0H85RZDX5",
  );
  assert.equal(
    extractAsinFromUrl("https://www.amazon.com/gp/product/b099ln28d3?ref=abc"),
    "B099LN28D3",
  );
  assert.equal(extractAsinFromUrl("https://walmart.com/dp/B0H85RZDX5"), null);
  assert.equal(extractAsinFromUrl("https://evil.example.com/dp/B0H85RZDX5"), null);
  assert.equal(extractAsinFromUrl(null), null);
});

test("extractAsinFromVeeqoSellable requires unambiguous single ASIN and skips multi-sellable masters", () => {
  assert.equal(
    extractAsinFromVeeqoSellable({
      channel_sellables: [{ url: "https://amazon.com/dp/B0H85RZDX5" }],
    }),
    "B0H85RZDX5",
  );
  // Conflicting ASINs on same sellable -> null
  assert.equal(
    extractAsinFromVeeqoSellable({
      channel_sellables: [
        { url: "https://amazon.com/dp/B0AAAAAAAA" },
        { url: "https://amazon.com/dp/B0BBBBBBBB" },
      ],
    }),
    null,
  );
  // Single-sellable product master fallback works
  assert.equal(
    extractAsinFromVeeqoSellable({
      channel_sellables: [],
      product: {
        channel_products: [{ url: "https://amazon.com/dp/B09SQ538TB" }],
      },
    }),
    "B09SQ538TB",
  );
  // Multi-sellable product master fallback is rejected to avoid wrong variant
  assert.equal(
    extractAsinFromVeeqoSellable({
      channel_sellables: [],
      product: {
        sellables: [{ id: 1 }, { id: 2 }],
        channel_products: [{ url: "https://amazon.com/dp/B09SQ538TB" }],
      },
    }),
    null,
  );
});

test("inferAmazonStoreIndex requires canonical Amazon evidence and rejects Walmart/manual Sirius", () => {
  assert.equal(inferAmazonStoreIndex("Salutem", "amazon"), 1);
  assert.equal(inferAmazonStoreIndex("Salutem Solutions", "amazon_marketplace"), 1);
  assert.equal(inferAmazonStoreIndex("Vladimir Personal", "amazon"), 2);
  assert.equal(inferAmazonStoreIndex("AMZ Commerce", "amazon"), 3);
  assert.equal(inferAmazonStoreIndex("Sirius Trading", "amazon"), 4);
  assert.equal(inferAmazonStoreIndex("Retailer Distributor", "amazon"), 5);

  // Critical: Walmart or manual or missing-type Sirius must NEVER map to Amazon store 4
  assert.equal(
    inferAmazonStoreIndex("SIRIUS TRADING INTERNATIONAL LLC", "walmart"),
    null,
  );
  assert.equal(
    inferAmazonStoreIndex("SIRIUS TRADING INTERNATIONAL", "manual"),
    null,
  );
  assert.equal(
    inferAmazonStoreIndex("SIRIUS TRADING INTERNATIONAL", null),
    null,
  );
  assert.equal(inferAmazonStoreIndex("Still Frozen", "shopify"), null);
  assert.equal(inferAmazonStoreIndex("NAN Health", "shopify"), null);
  assert.equal(inferAmazonStoreIndex("TikTok Shop", "tiktok"), null);
  assert.equal(inferAmazonStoreIndex("eBay Salutem", "ebay"), null);
});

test("pickBuyerFacingCatalogImage picks web-sized MAIN and rejects PT infographics", () => {
  const main = pickBuyerFacingCatalogImage([
    { variant: "PT01", height: 500, link: "https://m.media-amazon.com/images/I/51oKECLFnNL.jpg" },
    { variant: "MAIN", height: 2048, link: "https://m.media-amazon.com/images/I/81-Lv+Cp15L.jpg" },
    { variant: "MAIN", height: 500, link: "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg" },
    { variant: "MAIN", height: 75, link: "https://m.media-amazon.com/images/I/51DK9sfj+qL._SL75_.jpg" },
  ]);
  assert.equal(main, "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg");

  const hiResOnly = pickBuyerFacingCatalogImage([
    { variant: "MAIN", height: 2048, link: "https://m.media-amazon.com/images/I/81-Lv+Cp15L.jpg" },
    { variant: "MAIN", height: 75, link: "https://m.media-amazon.com/images/I/51DK9sfj+qL._SL75_.jpg" },
  ]);
  assert.equal(hiResOnly, "https://m.media-amazon.com/images/I/81-Lv+Cp15L.jpg");

  const noMain = pickBuyerFacingCatalogImage([
    { variant: "PT01", height: 500, link: "https://m.media-amazon.com/images/I/51oKECLFnNL.jpg" },
  ]);
  assert.equal(noMain, null);
});

test("parseCatalogBatchResponse strictly requires US marketplace and never falls back to CA/MX", () => {
  const parsed = parseCatalogBatchResponse({
    items: [
      {
        asin: "B0H85RZDX5",
        summaries: [
          { marketplaceId: "A2EUQ1WTGCTBG2", itemName: "Canadian Title" },
          {
            marketplaceId: "ATVPDKIKX0DER",
            itemName: "Uncrustables Apple Cinnamon & Mixed Berry, 24 Count",
          },
        ],
        images: [
          {
            marketplaceId: "ATVPDKIKX0DER",
            images: [
              { variant: "MAIN", height: 500, link: "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg" },
            ],
          },
        ],
      },
      {
        asin: "B0CAONLY99",
        summaries: [{ marketplaceId: "A2EUQ1WTGCTBG2", itemName: "Only Canada" }],
        images: [
          {
            marketplaceId: "A2EUQ1WTGCTBG2",
            images: [{ variant: "MAIN", height: 500, link: "https://m.media-amazon.com/images/I/ca.jpg" }],
          },
        ],
      },
    ],
  });
  assert.deepEqual(parsed.get("B0H85RZDX5"), {
    title: "Uncrustables Apple Cinnamon & Mixed Berry, 24 Count",
    mainImageUrl: "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg",
  });
  assert.equal(parsed.has("B0CAONLY99"), false);
});

test("resolveLiveAmazonBuyerCatalog follows pagination.nextToken and avoids negative cache poisoning", async () => {
  clearLiveAmazonBuyerCatalogCache();
  const seenTokens: Array<string | undefined> = [];

  const deps: LiveBuyerCatalogDeps = {
    findHealthItemsByPairs: async () => [],
    findHealthItemsBySkus: async () => [],
    fetchListingSummary: async () => null,
    fetchCatalogBatch: async (_storeIdx, _asins, _signal, pageToken) => {
      seenTokens.push(pageToken);
      if (!pageToken) {
        return {
          items: [
            {
              asin: "B0PAGE1AAA",
              summaries: [{ marketplaceId: "ATVPDKIKX0DER", itemName: "Page 1 Item" }],
              images: [{ marketplaceId: "ATVPDKIKX0DER", images: [{ variant: "MAIN", height: 500, link: "https://img/p1.jpg" }] }],
            },
          ],
          pagination: { nextToken: "tok-2" },
        };
      }
      return {
        items: [
          {
            asin: "B0PAGE2BBB",
            summaries: [{ marketplaceId: "ATVPDKIKX0DER", itemName: "Page 2 Item" }],
            images: [{ marketplaceId: "ATVPDKIKX0DER", images: [{ variant: "MAIN", height: 500, link: "https://img/p2.jpg" }] }],
          },
        ],
      };
    },
  };

  const resolved = await resolveLiveAmazonBuyerCatalog(
    [
      { storeIndex: 1, asin: "B0PAGE1AAA" },
      { storeIndex: 1, asin: "B0PAGE2BBB" },
    ],
    { deps },
  );
  assert.deepEqual(seenTokens, [undefined, "tok-2"]);
  assert.equal(
    lookupLiveAmazonContent(resolved, { storeIndex: 1, asin: "B0PAGE1AAA" })?.title,
    "Page 1 Item",
  );
  assert.equal(
    lookupLiveAmazonContent(resolved, { storeIndex: 1, asin: "B0PAGE2BBB" })?.title,
    "Page 2 Item",
  );
});

test("resolveLiveAmazonBuyerCatalog resolves via DB ASIN + caches, and bypassCache confirms via Listings", async () => {
  clearLiveAmazonBuyerCatalogCache();
  let dbCalls = 0;
  let listingCalls = 0;
  let catalogCalls = 0;
  let clock = 1_000_000;

  const deps: LiveBuyerCatalogDeps = {
    now: () => clock,
    findHealthItemsByPairs: async (pairs) => {
      dbCalls++;
      return pairs.map((p) => ({
        storeIndex: p.storeIndex,
        sku: p.sku,
        asin: p.sku === "VA-ASOK-QJCA" ? "B0H85RZDX5" : null,
      }));
    },
    findHealthItemsBySkus: async () => [],
    fetchListingSummary: async () => {
      listingCalls++;
      return {
        asin: "B0NEWREFR1",
        title: "Fresh Listing Title",
        mainImageUrl: "https://m.media-amazon.com/images/I/fresh.jpg",
      };
    },
    fetchCatalogBatch: async (_storeIdx, asins) => {
      catalogCalls++;
      return {
        items: asins.map((a) => ({
          asin: a,
          summaries: [
            {
              marketplaceId: "ATVPDKIKX0DER",
              itemName: a === "B0NEWREFR1" ? "Fresh Catalog Title" : "Uncrustables Variety Pack, 24 Count",
            },
          ],
          images: [
            {
              marketplaceId: "ATVPDKIKX0DER",
              images: [
                {
                  variant: "MAIN",
                  height: 500,
                  link: a === "B0NEWREFR1"
                    ? "https://m.media-amazon.com/images/I/new-catalog.jpg"
                    : "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg",
                },
              ],
            },
          ],
        })),
      };
    },
  };

  const first = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, sku: "VA-ASOK-QJCA" }],
    { deps },
  );
  assert.deepEqual(
    lookupLiveAmazonContent(first, { storeIndex: 1, sku: "VA-ASOK-QJCA" }),
    {
      asin: "B0H85RZDX5",
      title: "Uncrustables Variety Pack, 24 Count",
      mainImageUrl: "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg",
      source: "catalog",
    },
  );
  assert.equal(dbCalls, 1);
  assert.equal(listingCalls, 0);
  assert.equal(catalogCalls, 1);

  // Within 30m TTL -> pure cache hit
  clock += 5 * 60 * 1000;
  await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, sku: "VA-ASOK-QJCA" }],
    { deps },
  );
  assert.equal(dbCalls, 1);
  assert.equal(catalogCalls, 1);

  // bypassCache: true skips stale DB SKU mapping and confirms via Listings API
  const refreshed = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, sku: "VA-ASOK-QJCA" }],
    { deps, bypassCache: true },
  );
  assert.equal(listingCalls, 1);
  assert.equal(catalogCalls, 2);
  assert.equal(
    lookupLiveAmazonContent(refreshed, { storeIndex: 1, sku: "VA-ASOK-QJCA" })?.asin,
    "B0NEWREFR1",
  );
  assert.equal(
    lookupLiveAmazonContent(refreshed, { storeIndex: 1, sku: "VA-ASOK-QJCA" })?.title,
    "Fresh Catalog Title",
  );
});

test("resolveLiveAmazonBuyerCatalog falls back to Listings summary if Catalog API fails, and never throws", async () => {
  clearLiveAmazonBuyerCatalogCache();
  const triedStores: number[] = [];
  const deps: LiveBuyerCatalogDeps = {
    findHealthItemsByPairs: async () => {
      throw new Error("DB temporary outage");
    },
    findHealthItemsBySkus: async () => [],
    fetchListingSummary: async () => ({
      asin: "B0FALLBACK",
      title: "Listings Summary Title",
      mainImageUrl: "https://m.media-amazon.com/images/I/summary.jpg",
    }),
    fetchCatalogBatch: async (storeIdx) => {
      triedStores.push(storeIdx);
      throw new Error("SP-API 503");
    },
  };

  const resolved = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 4, sku: "SKU-4" }],
    { deps },
  );
  assert.deepEqual(triedStores, [1, 3, 5, 2, 4]);
  const hit = lookupLiveAmazonContent(resolved, { storeIndex: 4, sku: "SKU-4" });
  assert.deepEqual(hit, {
    asin: "B0FALLBACK",
    title: "Listings Summary Title",
    mainImageUrl: "https://m.media-amazon.com/images/I/summary.jpg",
    source: "listings",
  });
});

test("resolveLiveAmazonBuyerCatalog ignores ambiguous SKU-only matches when storeIndex is null", async () => {
  clearLiveAmazonBuyerCatalogCache();
  let catalogCalls = 0;
  const deps: LiveBuyerCatalogDeps = {
    findHealthItemsByPairs: async () => [],
    findHealthItemsBySkus: async () => [
      { storeIndex: 1, sku: "SHARED-SKU", asin: "B0AAAAAAAA" },
      { storeIndex: 3, sku: "SHARED-SKU", asin: "B0BBBBBBBB" },
    ],
    fetchListingSummary: async () => null,
    fetchCatalogBatch: async () => {
      catalogCalls++;
      return { items: [] };
    },
  };

  const resolved = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: null, sku: "SHARED-SKU" }],
    { deps },
  );
  assert.equal(resolved.size, 0);
  assert.equal(catalogCalls, 0);
});

test("parseCatalogBatchResponse rejects entries missing marketplaceId and malformed pagination does not negative-cache", async () => {
  clearLiveAmazonBuyerCatalogCache();
  const parsed = parseCatalogBatchResponse({
    items: [
      {
        asin: "B0NOTAG123",
        summaries: [{ itemName: "Untagged Title" }],
        images: [{ images: [{ variant: "MAIN", height: 500, link: "https://img/u.jpg" }] }],
      },
    ],
  });
  assert.equal(parsed.size, 0);

  let phase = 1;
  let calls = 0;
  const deps: LiveBuyerCatalogDeps = {
    findHealthItemsByPairs: async () => [],
    findHealthItemsBySkus: async () => [],
    fetchListingSummary: async () => null,
    fetchCatalogBatch: async () => {
      calls++;
      if (phase === 1) {
        return { items: [], pagination: calls % 2 === 1 ? { nextToken: 123 } : null }; // malformed pagination!
      }
      return {
        items: [
          {
            asin: "B0MALFORM1",
            summaries: [{ marketplaceId: "ATVPDKIKX0DER", itemName: "Recovered Title" }],
          },
        ],
      };
    },
  };

  const first = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, asin: "B0MALFORM1" }],
    { deps },
  );
  assert.equal(first.size, 0);
  const callsAfterFirst = calls;

  // Second call MUST NOT be poisoned by a negative cache from malformed pagination
  phase = 2;
  const second = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, asin: "B0MALFORM1" }],
    { deps },
  );
  assert.equal(calls, callsAfterFirst + 1);
  assert.equal(
    lookupLiveAmazonContent(second, { storeIndex: 1, asin: "B0MALFORM1" })?.title,
    "Recovered Title",
  );
});

test("resolveLiveAmazonBuyerCatalog bounds slow DB waits to timeoutMs and re-confirms Veeqo ASIN on bypassCache", async () => {
  clearLiveAmazonBuyerCatalogCache();
  const t0 = Date.now();
  const slowDeps: LiveBuyerCatalogDeps = {
    findHealthItemsByPairs: () => new Promise((r) => setTimeout(() => r([]), 500)),
    findHealthItemsBySkus: async () => [],
    fetchListingSummary: async () => null,
    fetchCatalogBatch: async () => ({ items: [] }),
  };
  await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, sku: "SLOW-SKU" }],
    { deps: slowDeps, timeoutMs: 30 },
  );
  assert.ok(Date.now() - t0 < 200, "DB wait must respect request deadline");

  let listingsCalls = 0;
  const refreshDeps: LiveBuyerCatalogDeps = {
    findHealthItemsByPairs: async () => [],
    findHealthItemsBySkus: async () => [],
    fetchListingSummary: async () => {
      listingsCalls++;
      return { asin: "B0UPDATED1", title: "Updated Listing", mainImageUrl: "https://img/u.jpg" };
    },
    fetchCatalogBatch: async (_s, asins) => ({
      items: asins.map((a) => ({
        asin: a,
        summaries: [{ marketplaceId: "ATVPDKIKX0DER", itemName: `Title for ${a}` }],
      })),
    }),
  };

  // Refresh with Veeqo-sourced ASIN re-confirms via Listings API
  const res = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, sku: "RECYCLED-SKU", asin: "B0STALEOLD", asinSource: "veeqo" }],
    { deps: refreshDeps, bypassCache: true },
  );
  assert.equal(listingsCalls, 1);
  assert.equal(
    lookupLiveAmazonContent(res, { storeIndex: 1, sku: "RECYCLED-SKU", asin: "B0STALEOLD" })?.asin,
    "B0UPDATED1",
  );

  // Refresh with authoritative shipment ASIN keeps it without calling Listings
  listingsCalls = 0;
  const authRes = await resolveLiveAmazonBuyerCatalog(
    [{ storeIndex: 1, sku: "RECYCLED-SKU", asin: "B0HISTORY1", asinSource: "authoritative" }],
    { deps: refreshDeps, bypassCache: true },
  );
  assert.equal(listingsCalls, 0);
  assert.equal(
    lookupLiveAmazonContent(authRes, { storeIndex: 1, sku: "RECYCLED-SKU", asin: "B0HISTORY1" })?.asin,
    "B0HISTORY1",
  );
});
