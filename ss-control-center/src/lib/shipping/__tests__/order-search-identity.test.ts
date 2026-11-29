import assert from "node:assert/strict";
import test from "node:test";
import { isShownShippingOrder, shippingSearchKey } from "../order-search-identity";

test("a live row suppresses only its own archive record when order numbers collide", () => {
  const live = { veeqoOrderId: "22", orderNumber: "#1004", channelKind: "shopify" };
  const otherOrder = { ...live, veeqoOrderId: "44" };
  const unidentified = { ...live, veeqoOrderId: null };
  assert.notEqual(shippingSearchKey(live), shippingSearchKey(otherOrder));
  assert.notEqual(shippingSearchKey(live), shippingSearchKey(unidentified));
  assert.equal(shippingSearchKey(live), shippingSearchKey({ ...live, orderNumber: "1004" }));
  const shown = new Set(["22"]);
  assert.equal(isShownShippingOrder(live, shown), true);
  assert.equal(isShownShippingOrder(otherOrder, shown), false);
  assert.equal(isShownShippingOrder(unidentified, shown), false);
});
