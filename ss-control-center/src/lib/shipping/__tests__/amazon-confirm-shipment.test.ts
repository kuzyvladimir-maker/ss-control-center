import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildConfirmOrderItems,
  cleanAmazonShippingMethod,
  normalizeAmazonCarrier,
  safeAmazonShipDateIso,
} from "../amazon-confirm-shipment";

test("normalizeAmazonCarrier maps major carriers and never emits Buy Shipping", () => {
  assert.deepEqual(normalizeAmazonCarrier("FEDEX", "FedEx Express Saver®"), {
    carrierCode: "FedEx",
  });
  assert.deepEqual(normalizeAmazonCarrier("Buy Shipping", "FedEx Express Saver®"), {
    carrierCode: "FedEx",
  });
  assert.deepEqual(normalizeAmazonCarrier("UPS", "UPS Ground®"), {
    carrierCode: "UPS",
  });
  assert.deepEqual(normalizeAmazonCarrier("USPS", "USPS Priority Mail"), {
    carrierCode: "USPS",
  });
  assert.deepEqual(normalizeAmazonCarrier("DHL", "DHL Express"), {
    carrierCode: "DHL",
  });
  assert.deepEqual(normalizeAmazonCarrier("Buy Shipping", "Ground Advantage"), {
    carrierCode: "USPS",
  });
  assert.deepEqual(normalizeAmazonCarrier("Regional Express", "Next Day"), {
    carrierCode: "Other",
    carrierName: "Regional Express",
  });
  assert.deepEqual(normalizeAmazonCarrier("Buy Shipping", "Mystery Service"), {
    carrierCode: "Other",
    carrierName: "Other",
  });
});

test("cleanAmazonShippingMethod strips trademark symbols and bounds length", () => {
  assert.equal(
    cleanAmazonShippingMethod("FedEx Express Saver®"),
    "FedEx Express Saver",
  );
  assert.equal(cleanAmazonShippingMethod("UPS® Ground™"), "UPS Ground");
  assert.equal(cleanAmazonShippingMethod("   "), undefined);
  assert.equal(cleanAmazonShippingMethod(null), undefined);
  assert.equal(cleanAmazonShippingMethod("A".repeat(80))?.length, 60);
});

test("safeAmazonShipDateIso clamps future dates to now", () => {
  const now = new Date("2026-11-29T22:50:00.000Z");
  assert.equal(
    safeAmazonShipDateIso("2026-11-30T15:00:00.000Z", now),
    "2026-11-29T22:50:00.000Z",
  );
  assert.equal(
    safeAmazonShipDateIso("2026-11-29T21:00:00.000Z", now),
    "2026-11-29T21:00:00.000Z",
  );
  assert.equal(safeAmazonShipDateIso(null, now), "2026-11-29T22:50:00.000Z");
});

test("buildConfirmOrderItems includes only positive remaining unshipped quantities", () => {
  assert.deepEqual(
    buildConfirmOrderItems([
      { OrderItemId: "item-1", QuantityOrdered: 2, QuantityShipped: 0 },
      { OrderItemId: "item-2", QuantityOrdered: 1, QuantityShipped: 1 },
      { OrderItemId: "item-3", QuantityOrdered: 3, QuantityShipped: 1 },
      { OrderItemId: "", QuantityOrdered: 1, QuantityShipped: 0 },
    ]),
    [
      { orderItemId: "item-1", quantity: 2 },
      { orderItemId: "item-3", quantity: 2 },
    ],
  );
});
