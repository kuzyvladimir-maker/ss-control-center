import { test } from "node:test";
import assert from "node:assert/strict";
import { salesChannelKey } from "@/lib/sales/channel-identity";
import { parseStillFrozenOpenOrders } from "@/lib/still-frozen/order";
import {
  applyStillFrozenSchedule,
  buildMissingStillFrozenOrders,
  normalizeOrderNumKey,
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
              product: { productType: "Frozen Food" },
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
        dest: { city: "Queens Village", state: "NY", country: "US" },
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
              product: { productType: "Frozen Food" },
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
  assert.match(missing[0].items[0].productTitle, /Sweet Potato and Praline Casserole.*Multipack of 6/);

  const buckets = recomputeTimeBuckets([
    { timeBucket: "later" },
    ...missing,
  ]);
  assert.deepEqual(buckets, { overdue: 0, today: 0, tomorrow: 1, dayafter: 0, later: 1 });
});
