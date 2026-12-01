import assert from "node:assert/strict";
import test from "node:test";
import { missingImportCandidates, toMissingInVeeqo, veeqoHasOrder } from "../still-frozen-missing";
import type { StillFrozenOpenOrder } from "@/lib/still-frozen/order";

const order = (name: string, createdAt: string, extra: Partial<StillFrozenOpenOrder> = {}) => ({
  id: "gid", legacyResourceId: "7339170726132", name, createdAt,
  displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED",
  totalPrice: 150.44, currencyCode: "USD", shippingService: null, shippingPrice: 0, riskLevel: null,
  dest: { city: null, state: null, country: null },
  details: { shipDate: null } as StillFrozenOpenOrder["details"],
  lines: [
    { id: "1", sku: "SF-DLV-CO-0181", variantTitle: "Included in $90.50 delivery to CO", productType: "SF delivery code", title: "Insulated cooler & gel ice", quantity: 1, imageUrl: null },
    { id: "2", sku: "SF-15973710215-M", variantTitle: "Multipack of 6", productType: "Sides & Potatoes", title: "bettergoods Casserole, 20 oz", quantity: 1, imageUrl: null },
  ],
  ...extra,
}) as StillFrozenOpenOrder;

test("paid unfulfilled orders past the import grace are candidates", () => {
  const now = new Date("2026-12-01T15:00:00Z");
  const list = [
    order("#1005", "2026-11-30T19:32:33Z"),
    order("#1006", "2026-12-01T14:50:00Z"),
    order("#1007", "2026-11-30T10:00:00Z", { displayFinancialStatus: "PENDING" }),
    order("#1008", "2026-11-30T10:00:00Z", { displayFulfillmentStatus: "FULFILLED" }),
  ];
  assert.deepEqual(missingImportCandidates(list, now).map(o => o.name), ["#1005"]);
});

test("buy list excludes the delivery code and multiplies the multipack", () => {
  const m = toMissingInVeeqo(order("#1005", "2026-11-30T19:32:33Z"));
  assert.deepEqual(m.items.map(i => [i.sku, i.buy, i.packLabel]), [["SF-15973710215-M", 6, "Multipack of 6"]]);
});

test("a Veeqo order matches only on the Still Frozen channel and exact number", () => {
  assert.equal(veeqoHasOrder([{ number: "#1005", channel: { id: 1212612 } }], "#1005"), true);
  assert.equal(veeqoHasOrder([{ number: "#1005", channel: { id: 775090 } }], "#1005"), false);
  assert.equal(veeqoHasOrder([{ number: "#10050", channel_id: "1212612" }], "#1005"), false);
});
