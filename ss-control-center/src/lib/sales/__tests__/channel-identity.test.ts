import assert from "node:assert/strict";
import test from "node:test";
import { salesChannelKey } from "../channel-identity";

test("Shopify brands use the verified store IDs, independent of mutable display names", () => {
  assert.equal(salesChannelKey({ type_code: "shopify", id: 1212612, name: "NAN health" }), "still-frozen");
  assert.equal(salesChannelKey({ type_code: "shopify" }, 775090), "nan-health");
  assert.equal(salesChannelKey({ type_code: "shopify", id: 42, name: "Still Frozen" }), "shopify");
  assert.equal(salesChannelKey({ type_code: "amazon", id: 698782 }), "amazon");
  assert.equal(salesChannelKey({ type_code: "direct" }), "direct");
  assert.equal(salesChannelKey({ type_code: "custom_integration", id: 1013701, name: "TikTok channel" }), "tiktok");
  assert.equal(salesChannelKey({ type_code: "custom_integration" }, 1013701), "tiktok");
  assert.equal(salesChannelKey({ type_code: "custom_integration", id: 1297659, name: "Sirius TikTok" }), "tiktok");
  assert.equal(salesChannelKey({ type_code: "custom_integration" }, 1297659), "tiktok");
});
