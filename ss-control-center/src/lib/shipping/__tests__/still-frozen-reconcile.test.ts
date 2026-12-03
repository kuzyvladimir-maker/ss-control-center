import { test } from "node:test";
import assert from "node:assert/strict";
import { salesChannelKey } from "@/lib/sales/channel-identity";
import { parseStillFrozenOpenOrders } from "@/lib/still-frozen/order";
import {
  applyStillFrozenLineClasses,
  applyStillFrozenSchedule,
  buildMissingStillFrozenOrders,
  nonCancelledStillFrozenOrderNumbers,
  normalizeOrderNumKey,
  recomputeStoreBreakdown,
  recomputeTimeBuckets,
} from "../still-frozen-reconcile";

test("salesChannelKey cleanly separates Still Frozen (1212612) and NAN Health (775090) from Amazon", () => {
  assert.equal(salesChannelKey({ id: 1212612, type_code: "shopify", name: "Still Frozen" }), "still-frozen");
  assert.equal(salesChannelKey({ id: 775090, type_code: "shopify", name: "NAN health" }), "nan-health");
  assert.equal(salesChannelKey({ id: 698782, type_code: "amazon", name: "Salutem" }), "amazon");
  assert.equal(salesChannelKey({ id: 713917, type_code: "walmart", name: "SIRIUS TRADING" }), "walmart");
  assert.equal(salesChannelKey({ id: 999999, type_code: "shopify", name: "Other Shop" }), "shopify");
});

test("applyStillFrozenSchedule moves #1004 (scheduled 2026-12-09) from today to later on 2026-12-01", () => {
  const updated = applyStillFrozenSchedule(
    {
      shipBy: "2026-12-01",
      shipByEstimated: true,
      timeBucket: "today" as const,
      deliverBy: null,
      stillFrozen: { shipDate: "2026-12-09", arrivalDate: "2026-12-11" },
    },
    "2026-12-01",
  );
  assert.equal(updated.shipBy, "2026-12-09");
  assert.equal(updated.shipByEstimated, false);
  assert.equal(updated.timeBucket, "later");
  assert.equal(updated.deliverBy, "2026-12-11");
});

test("buildMissingStillFrozenOrders surfaces #1005 (not in Veeqo) without duplicating #1004 (in Veeqo)", () => {
  const open = parseStillFrozenOpenOrders({
    orders: [
      {
        id: "gid://shopify/Order/7339170726132",
        legacyResourceId: "7339170726132",
        name: "#1005",
        createdAt: "2026-11-30T19:32:33Z",
        displayFinancialStatus: "PAID",
        displayFulfillmentStatus: "UNFULFILLED",
        totalPrice: 150.44,
        currencyCode: "USD",
        shippingService: "Frozen 2-day delivery",
        shippingPrice: 0,
        riskLevel: "MEDIUM",
        dest: { city: "Testville", state: "CO", country: "US" },
        customAttributes: [],
        lineItems: {
          nodes: [
            {
              id: "gid://shopify/LineItem/17261664534772",
              sku: "SF-DLV-CO-0181",
              title: "Insulated cooler & gel ice",
              variantTitle: "Included in $90.50 delivery to CO",
              quantity: 1,
              imageUrl: null,
              product: { productType: "" },
              customAttributes: [],
            },
            {
              id: "gid://shopify/LineItem/17261664567540",
              sku: "SF-15973710215-M",
              title: "bettergoods Frozen Sweet Potato and Praline Casserole, 20 oz",
              variantTitle: "Multipack of 6",
              quantity: 1,
              imageUrl: "https://cdn.shopify.com/cass.jpg",
              product: { productType: "Sides & Potatoes", temp: { value: "frozen" } },
              customAttributes: [],
            },
          ],
        },
      },
      {
        id: "gid://shopify/Order/7334634389748",
        legacyResourceId: "7334634389748",
        name: "#1004",
        createdAt: "2026-11-29T16:07:01Z",
        displayFinancialStatus: "PAID",
        displayFulfillmentStatus: "UNFULFILLED",
        totalPrice: 78.47,
        currencyCode: "USD",
        shippingService: "Frozen 2-day delivery",
        shippingPrice: 0,
        riskLevel: "LOW",
        dest: { city: "Testtown", state: "NY", country: "US" },
        customAttributes: [
          { key: "Ship date", value: "2026-12-09" },
          { key: "Arrival date", value: "2026-12-11" },
        ],
        lineItems: {
          nodes: [
            {
              id: "gid://shopify/LineItem/17252673782004",
              sku: "SF-14653909-S",
              title: "Poppies Frozen Mini Eclairs",
              variantTitle: "Multipack of 3",
              quantity: 1,
              imageUrl: null,
              product: { productType: "Desserts", temp: { value: "frozen" } },
              customAttributes: [],
            },
          ],
        },
      },
    ],
  });

  const existingInVeeqo = new Set([normalizeOrderNumKey("#1004")]);
  const missing = buildMissingStillFrozenOrders(open, existingInVeeqo, "2026-12-01");

  assert.equal(missing.length, 1);
  assert.equal(missing[0].orderNumber, "#1005");
  assert.equal(missing[0].channelKind, "still-frozen");
  assert.equal(missing[0].state, "need_attention");
  assert.equal(missing[0].needAttentionReason, "missing_in_veeqo");
  assert.equal(missing[0].shipBy, "2026-12-02");
  assert.equal(missing[0].shipByEstimated, true);
  assert.equal(missing[0].timeBucket, "tomorrow");
  assert.equal(missing[0].shopifyOrderId, "7339170726132");
  assert.equal(missing[0].shopifyRiskLevel, "MEDIUM");
  assert.equal(missing[0].items.length, 1);
  assert.equal(missing[0].items[0].sku, "SF-15973710215-M");
  assert.equal(missing[0].items[0].tempClass, "Frozen");
  assert.match(missing[0].items[0].productTitle, /Sweet Potato and Praline Casserole.*Multipack of 6/);

  const buckets = recomputeTimeBuckets([
    { timeBucket: "later" },
    ...missing,
  ]);
  assert.deepEqual(buckets, { overdue: 0, today: 0, tomorrow: 1, dayafter: 0, later: 1 });
});

test("Still Frozen lines take temperature from the product canon, never from the channel", () => {
  const item = (sku: string, knownType: string | null = null) => ({ sku, knownType, tempClass: null });
  // #1004: frozen product + SF-DLV cooler line → both Frozen, nothing Untyped.
  const a = applyStillFrozenLineClasses(
    [item("SF-DLV-NY-0091"), item("SF-14653909-S")],
    [
      { sku: "SF-DLV-NY-0091", productType: "SF delivery code", temp: "" },
      { sku: "SF-14653909-S", productType: "Desserts", temp: "frozen" },
    ],
  );
  assert.deepEqual(a.map((i) => i.tempClass), ["Frozen", "Frozen"]);
  assert.deepEqual(a.map((i) => i.knownType), ["Frozen", "Frozen"]);

  // A chilled product stays Chilled; the cooler line follows the order.
  const b = applyStillFrozenLineClasses(
    [item("SF-DLV-FL-1"), item("SF-CHILL-1")],
    [
      { sku: "SF-DLV-FL-1", productType: "SF delivery code", temp: "" },
      { sku: "SF-CHILL-1", productType: "Dairy", temp: "chilled" },
    ],
  );
  assert.deepEqual(b.map((i) => i.tempClass), ["Chilled", "Chilled"]);

  // No canon temp → stays untyped (and so does the cooler line).
  const c = applyStillFrozenLineClasses(
    [item("SF-DLV-FL-1"), item("SF-X")],
    [
      { sku: "SF-DLV-FL-1", productType: "SF delivery code", temp: "" },
      { sku: "SF-X", productType: "Desserts", temp: "" },
    ],
  );
  assert.deepEqual(c.map((i) => i.tempClass), [null, null]);

  // A Veeqo tag already on the item wins over the canon.
  const d = applyStillFrozenLineClasses(
    [item("SF-Y", "Dry")],
    [{ sku: "SF-Y", productType: "Desserts", temp: "frozen" }],
  );
  assert.equal(d[0].knownType, "Dry");
});

test("shipped Still Frozen order in Veeqo does not bounce back as Awaiting Veeqo sync while Shopify is still unfulfilled", () => {
  const open = parseStillFrozenOpenOrders({
    orders: [
      {
        id: "gid://shopify/Order/7339170726132",
        legacyResourceId: "7339170726132",
        name: "#1005",
        createdAt: "2026-11-30T19:32:33Z",
        displayFinancialStatus: "PAID",
        displayFulfillmentStatus: "UNFULFILLED",
        totalPrice: 150.44,
        currencyCode: "USD",
        shippingService: "Frozen 2-day delivery",
        shippingPrice: 90.5,
        riskLevel: "MEDIUM",
        dest: { city: "Fort Collins", state: "CO", country: "US" },
        customAttributes: [],
        lineItems: {
          nodes: [
            {
              id: "gid://shopify/LineItem/17261664567540",
              sku: "SF-15973710215-M",
              title: "bettergoods Frozen Sweet Potato and Praline Casserole, 20 oz",
              variantTitle: "Multipack of 6",
              quantity: 1,
              imageUrl: null,
              product: { productType: "Sides & Potatoes", temp: { value: "frozen" } },
              customAttributes: [],
            },
          ],
        },
      },
      {
        id: "gid://shopify/Order/7399999999999",
        legacyResourceId: "7399999999999",
        name: "#1007",
        createdAt: "2026-12-02T20:00:00Z",
        displayFinancialStatus: "PAID",
        displayFulfillmentStatus: "UNFULFILLED",
        totalPrice: 80.0,
        currencyCode: "USD",
        shippingService: "Frozen 2-day delivery",
        shippingPrice: 30.0,
        riskLevel: "LOW",
        dest: { city: "Austin", state: "TX", country: "US" },
        customAttributes: [],
        lineItems: { nodes: [] },
      },
    ],
  });

  // Veeqo has #1005 as shipped (plus an old cancelled duplicate) and only a
  // cancelled copy of #1007: #1005 must NOT reappear as missing_in_veeqo,
  // while #1007 (no live/shipped Veeqo copy) still surfaces.
  const existing = nonCancelledStillFrozenOrderNumbers([
    { number: "#1005", status: "cancelled" },
    { number: "#1005", status: "shipped" },
    { number: "#1007", status: "cancelled" },
  ]);
  assert.equal(existing.has("1005"), true);
  assert.equal(existing.has("1007"), false);

  const missing = buildMissingStillFrozenOrders(open, existing, "2026-12-02");
  assert.deepEqual(
    missing.map((m) => m.orderNumber),
    ["#1007"],
  );

  // An open REFUNDED order must never appear as missing_in_veeqo either.
  const refundedOpen = parseStillFrozenOpenOrders({
    orders: [
      {
        id: "gid://shopify/Order/7399999999998",
        legacyResourceId: "7399999999998",
        name: "#1008",
        createdAt: "2026-12-02T20:00:00Z",
        displayFinancialStatus: "REFUNDED",
        displayFulfillmentStatus: "UNFULFILLED",
        totalPrice: 0,
        currencyCode: "USD",
        shippingService: "Frozen 2-day delivery",
        shippingPrice: 0,
        riskLevel: "LOW",
        dest: { city: "Austin", state: "TX", country: "US" },
        customAttributes: [],
        lineItems: { nodes: [] },
      },
    ],
  });
  assert.deepEqual(buildMissingStillFrozenOrders(refundedOpen, new Set(), "2026-12-02"), []);
});

test("recomputeStoreBreakdown drops cancelled orders cleanly from every store bucket", () => {
  const breakdown = recomputeStoreBreakdown([
    { storeId: "still-frozen", storeName: "Still Frozen", channel: "Still Frozen", state: "ready_to_buy" },
    { storeId: "nan-health", storeName: "NAN Health", channel: "NAN health", state: "need_attention" },
    { storeId: "nan-health", storeName: "NAN Health", channel: "NAN health", state: "waiting_placed" },
  ]);
  assert.deepEqual(breakdown, [
    {
      storeId: "nan-health",
      storeName: "NAN Health",
      channel: "NAN health",
      all: 2,
      readyToBuy: 0,
      needAttention: 1,
      waitingPlaced: 1,
      boughtToday: 0,
    },
    {
      storeId: "still-frozen",
      storeName: "Still Frozen",
      channel: "Still Frozen",
      all: 1,
      readyToBuy: 1,
      needAttention: 0,
      waitingPlaced: 0,
      boughtToday: 0,
    },
  ]);
});
