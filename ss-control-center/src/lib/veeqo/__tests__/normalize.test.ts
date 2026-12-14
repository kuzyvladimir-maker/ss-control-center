import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isMalformedVeeqoOrder,
  malformedFields,
  normalizeVeeqoResponse,
  repairMalformedOrders,
} from "../normalize";

const li = (id: number, sku = `S${id}`) => ({ id, quantity: 1, sellable: { sku_code: sku } });

// The real 2026-11-17 body: order A (2277485341) came back with
// `line_items` = another customer's whole order (order B, 2277125420, whose
// line 2625865649 is Taquitos 743269739341).
const orderB = () => ({
  id: 2277125420,
  number: "114-8255419-4685824",
  cancel_reason: null,
  line_items: [{ id: 2625865649, quantity: 2, sellable: { sku_code: "743269739341" } }],
});
const orderABroken = () => ({
  id: 2277485341,
  number: "113-4365835-6488256",
  line_items: orderB() as unknown,
  tags: [{ id: 13274001, name: "Placed" }],
});
const orderAHealthy = () => ({
  id: 2277485341,
  number: "113-4365835-6488256",
  line_items: [{ id: 2626000001, quantity: 1, sellable: { sku_code: "714671746159" } }],
  tags: [],
});

test("arrays are left exactly as they are; a healthy order is not marked", () => {
  const orders = [{ id: 1, line_items: [li(1)], tags: [{ id: 9, name: "Placed" }] }];
  const out = normalizeVeeqoResponse("/orders?status=awaiting_fulfillment", orders) as typeof orders;
  assert.equal(out, orders);
  assert.deepEqual(out[0].line_items, [li(1)]);
  assert.equal(isMalformedVeeqoOrder(out[0]), false);
});

test("2026-11-17: a nested order inside line_items is NEVER read as this order's items", () => {
  const orders = [orderAHealthy(), orderABroken()] as Array<Record<string, unknown>>;
  normalizeVeeqoResponse("/orders?status=awaiting_fulfillment&page=1", orders);
  // Iteration no longer crashes…
  const ids: number[] = [];
  for (const o of orders) for (const x of o.line_items as Array<{ id: number }>) ids.push(x.id);
  // …and order B's line 2625865649 does not leak into order A.
  assert.deepEqual(ids, [2626000001]);
  assert.deepEqual(orders[1].line_items, []);
  assert.equal(isMalformedVeeqoOrder(orders[1]), true);
  assert.deepEqual(malformedFields(orders[1]), ["line_items"]);
});

test("keyed maps / single records / junk are not guessed either", () => {
  for (const bad of [{ "11": li(11), "12": li(12) }, li(5), { data: [li(1)] }, "x", 7]) {
    const order = { id: 3, line_items: bad as unknown };
    normalizeVeeqoResponse("/orders/3", order);
    assert.deepEqual(order.line_items, []);
    assert.equal(isMalformedVeeqoOrder(order), true);
  }
});

test("single order: null stays null; broken allocation line_items marks the order", () => {
  const order = {
    id: 3,
    line_items: null,
    allocations: [{ id: 4, line_items: { "1": li(1) } as unknown }],
  };
  normalizeVeeqoResponse("/orders/3", order);
  assert.equal(order.line_items, null);
  assert.deepEqual(order.allocations[0].line_items, []);
  assert.deepEqual(malformedFields(order), ["allocations.line_items"]);
});

test("non-order paths are untouched", () => {
  const body = { line_items: { a: 1 } };
  assert.equal(normalizeVeeqoResponse("/products/5", body), body);
  assert.deepEqual(body.line_items, { a: 1 });
});

test("repair: a broken order in a list is replaced by a healthy re-read of the SAME id", async () => {
  const list = normalizeVeeqoResponse("/orders?page=1", [orderABroken()]) as unknown[];
  const asked: string[] = [];
  await repairMalformedOrders(list, async (id) => {
    asked.push(id);
    return normalizeVeeqoResponse(`/orders/${id}`, orderAHealthy());
  });
  assert.deepEqual(asked, ["2277485341"]);
  assert.equal(isMalformedVeeqoOrder(list[0]), false);
  assert.deepEqual(
    (list[0] as { line_items: Array<{ id: number }> }).line_items.map((x) => x.id),
    [2626000001],
  );
});

test("repair: still broken, a different id, or a failed re-read keeps the order marked", async () => {
  for (const refetch of [
    async () => normalizeVeeqoResponse("/orders/2277485341", orderABroken()),
    async () => normalizeVeeqoResponse("/orders/2277125420", orderB()),
    async () => {
      throw new Error("Veeqo API error 502");
    },
  ]) {
    const single = normalizeVeeqoResponse("/orders/2277485341", orderABroken());
    const out = await repairMalformedOrders(single, refetch);
    assert.equal(isMalformedVeeqoOrder(out), true);
    assert.deepEqual((out as { line_items: unknown[] }).line_items, []);
  }
});

test("repair: healthy bodies are never re-read", async () => {
  let calls = 0;
  await repairMalformedOrders([orderAHealthy()], async () => {
    calls++;
    return null;
  });
  assert.equal(calls, 0);
});

// Orders our importer creates for Still Frozen live in an internal direct
// Veeqo store; every reader must see them as the Still Frozen Shopify channel.
test("Still Frozen Direct store is presented as the Still Frozen channel", () => {
  const direct = () => ({
    id: 2335025460,
    number: "#1005",
    channel_id: 1281567,
    channel: { id: 1281567, name: "Still Frozen Direct", type_code: "direct" },
    line_items: [li(1, "SF-15973710215-M")],
  });
  const single = normalizeVeeqoResponse("/orders/2335025460", direct());
  assert.equal(single.channel.id, 1212612);
  assert.equal(single.channel.type_code, "shopify");
  assert.equal(single.channel.name, "Still Frozen");
  assert.equal(single.channel.veeqo_store_id, 1281567);
  assert.equal(single.channel_id, 1212612);

  const other = { id: 7, number: "X", channel: { id: 698758, name: "Phone", type_code: "direct" }, line_items: [] };
  const list = normalizeVeeqoResponse("/orders?page=1", [direct(), other]);
  assert.equal(list[0].channel.id, 1212612);
  assert.deepEqual(list[1].channel, { id: 698758, name: "Phone", type_code: "direct" });
});

test("Still Frozen delivery line is taken out of line_items and kept aside", () => {
  const sf = (lines: unknown[]) => ({
    id: 1, number: "#1004", channel: { id: 1212612, name: "Still Frozen", type_code: "shopify" }, line_items: lines,
  });
  const o = normalizeVeeqoResponse("/orders/1", sf([li(1, "SF-DLV-NY-0091"), li(2, "SF-14653909-S")]));
  assert.deepEqual(o.line_items.map((l: { id: number }) => l.id), [2]);
  assert.deepEqual(o.still_frozen_delivery_lines.map((l: { id: number }) => l.id), [1]);
  // Delivery-only order: left intact, never shown empty.
  const only = normalizeVeeqoResponse("/orders/1", sf([li(1, "SF-DLV-NY-0091")]));
  assert.equal(only.line_items.length, 1);
  // Another channel is never touched.
  const amz = normalizeVeeqoResponse("/orders/1", { id: 3, channel: { id: 698782, type_code: "amazon" }, line_items: [li(1, "SF-DLV-NY-0091"), li(2)] });
  assert.equal(amz.line_items.length, 2);
});

test("TikTok custom_integration channel (1013701) is normalized to canonical tiktok / TikTok Shop", () => {
  const tt = normalizeVeeqoResponse("/orders/2349717417", {
    id: 2349717417,
    number: "577739848470073678",
    channel_id: 1013701,
    channel: { id: 1013701, name: "TikTok channel", type_code: "custom_integration" },
    line_items: [li(1, "ADV-DETOX_001-1P")],
  });
  assert.equal(tt.channel.id, 1013701);
  assert.equal(tt.channel.type_code, "tiktok");
  assert.equal(tt.channel.name, "TikTok Shop");
  assert.equal(tt.channel.tiktok_store, "salutem");
  assert.equal(tt.channel.veeqo_raw_type_code, "custom_integration");
});

test("Sirius TikTok custom_integration channel (1297659) is normalized to canonical tiktok / Sirius TikTok (Starfit-fl)", () => {
  const sirius = normalizeVeeqoResponse("/orders/2382911766", {
    id: 2382911766,
    number: "577759656404357310",
    channel_id: null,
    channel: { id: 1297659, name: "Sirius TikTok", type_code: "custom_integration" },
    line_items: [li(1, "STARFIT-001")],
  });
  assert.equal(sirius.channel.id, 1297659);
  assert.equal(sirius.channel.type_code, "tiktok");
  assert.equal(sirius.channel.name, "Sirius TikTok (Starfit-fl)");
  assert.equal(sirius.channel.tiktok_store, "sirius");
  assert.equal(sirius.channel.veeqo_raw_type_code, "custom_integration");
});
