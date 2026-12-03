import assert from "node:assert/strict";
import test from "node:test";
import { completeNativeMerge, stillFrozenLabelBlock } from "../still-frozen-label";
import type { StillFrozenOrderDetails } from "../../still-frozen/order";

const gift: StillFrozenOrderDetails = {
  gift: true,
  hidePrices: true,
  giftNote: "Happy holidays!",
  from: "Sam",
  shipDate: "2026-12-09",
  arrivalDate: "2026-12-11",
  arrivalDay: null,
  lines: [],
};

test("Still Frozen purchase remains blocked until midnight Eastern, even after UTC midnight", () => {
  const before = new Date("2026-12-09T04:59:59Z");
  const midnight = new Date("2026-12-09T05:00:00Z");
  assert.match(stillFrozenLabelBlock(gift, false, before)!, /2026-12-09 \(ET\)/);
  assert.match(stillFrozenLabelBlock(gift, true, before)!, /2026-12-09 \(ET\)/);
  assert.equal(stillFrozenLabelBlock(gift, false, midnight), null);
  assert.match(stillFrozenLabelBlock({ ...gift, gift: false }, true, before)!, /2026-12-09/);
  assert.equal(stillFrozenLabelBlock(null, false, before), null);
});

test("a gift requires an individual shipping label after its ship date opens", () => {
  const after = new Date("2026-12-09T06:00:00Z");
  assert.match(stillFrozenLabelBlock(gift, true, after)!, /own shipping label/);
  assert.equal(stillFrozenLabelBlock({ ...gift, gift: false }, true, after), null);
});

test("a Still Frozen order cancelled in Shopify is always blocked from buying a label", () => {
  const after = new Date("2026-12-09T06:00:00Z");
  assert.match(
    stillFrozenLabelBlock({ ...gift, gift: false, cancelled: true }, false, after)!,
    /cancelled in Shopify/i,
  );
});

test("a Direct merge parent must reconcile every child by parent ID, channel, checksum and quantities", () => {
  const details = {
    channel: { id: 8, type_code: "shopify" },
    mergable_checksum: "same-address",
    merged_to_id: 100,
    line_items: [{ quantity: 1, sellable: { sku_code: "A" } }],
  };
  const first = { ...details, id: 11 };
  const second = { ...details, id: 12 };
  const parent = {
    id: 100, number: "#P-100", merged_order: true,
    channel: { id: 9, type_code: "direct" },
    mergable_checksum: "same-address",
    line_items: [{ quantity: 2, sellable: { sku_code: "A" } }],
  };
  assert.equal(completeNativeMerge(parent, [first, second]), true);
  assert.equal(completeNativeMerge(parent, [first]), false);
  assert.equal(completeNativeMerge(parent, [first, first]), false);
  assert.equal(completeNativeMerge(parent, [first, { ...second, merged_to_id: 101 }]), false);
  assert.equal(completeNativeMerge(parent, [first, { ...second, channel: undefined }]), false);
  assert.equal(completeNativeMerge({ ...parent, line_items: [{ quantity: 3, sellable: { sku_code: "A" } }] }, [first, second]), false);
});
