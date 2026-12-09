import assert from "node:assert/strict";
import test from "node:test";
import { findStillFrozenLine, getStillFrozenOrder, isDeferredShipDate, parseStillFrozenOrder } from "../order";

const attrs = [
  { key: "Gift note", value: "A & B <3 " },
  { key: "From", value: "Your friends " },
  { key: "Hide prices on packing slip", value: "Yes" },
  { key: "Arrival day", value: "Friday, Dec 11, 2026" },
  { key: "Ship date", value: "2026-12-09" },
];
const shopLine = {
  id: "gid://shopify/LineItem/123", sku: "SF-MOCK-S", title: "Frozen product",
  product: { productType: "Desserts" }, variantTitle: "Multipack of 3",
  customAttributes: [{ key: "_sf_gift", value: "yes" }],
};
const graph = { name: "#123", customAttributes: attrs, lineItems: { nodes: [shopLine] } };
const veeqo = { number: "#123", channel: { id: 1212612 }, line_items: [{ remote_id: "123" }] };

test("GraphQL and REST preserve the original message and recognize line gifts and delivery dates", () => {
  const expected = parseStillFrozenOrder(graph);
  assert.equal(expected.giftNote, "A & B <3 ");
  assert.equal(expected.from, "Your friends ");
  assert.equal(expected.gift && expected.hidePrices, true);
  assert.equal(expected.arrivalDate, "2026-12-11");
  const rest = {
    note_attributes: attrs.map(({ key, value }) => ({ name: key, value })),
    line_items: [{ id: 123, sku: shopLine.sku, variant_title: shopLine.variantTitle, title: shopLine.title,
      product_type: "Desserts", properties: [{ name: "_sf_gift", value: "yes" }] }],
  };
  assert.deepEqual(parseStillFrozenOrder(rest), expected);
  assert.equal(parseStillFrozenOrder({ note_attributes: [{ name: "Gift", value: "Yes" }], line_items: [] }).gift, true);
  assert.throws(() => parseStillFrozenOrder({ ...rest, note_attributes: [{ name: "Ship date", value: "2026-02-31" }] }), /Invalid date/);
  assert.equal(isDeferredShipDate("2027-07-05", new Date("2027-07-05T03:59:59Z")), true);
  assert.equal(isDeferredShipDate("2027-07-05", new Date("2027-07-05T04:00:00Z")), false);
});

test("line matching uses the original line identity even for repeated SKUs", () => {
  const details = parseStillFrozenOrder({ ...graph, lineItems: { nodes: [shopLine, { ...shopLine, id: 456, variantTitle: "Multipack of 6" }] } });
  assert.equal(findStillFrozenLine(details, { remote_id: "456" })?.variantTitle, "Multipack of 6");
  assert.equal(findStillFrozenLine(details, { remote_id: "456", sku: "different" }), null);
  assert.equal(findStillFrozenLine(details, { sku: shopLine.sku }), null);
  assert.equal(findStillFrozenLine(details, { remote_id: "999", sku: shopLine.sku }), null);
  assert.equal(findStillFrozenLine(parseStillFrozenOrder(graph), { sellable: { sku_code: shopLine.sku } })?.id, "123");
});

test("only the correct channel is read; a lookup or identity failure holds the order", async (t) => {
  const previous = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "fixture";
  t.after(() => { if (previous === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = previous; });
  let response = graph;
  const read = t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(String(options.body)), { orderNumber: "#123" });
    return Response.json(response);
  });
  assert.equal(await getStillFrozenOrder({ ...veeqo, channel: { id: 23, type_code: "shopify", name: "Another shop" } }), null);
  await assert.rejects(getStillFrozenOrder({ ...veeqo, channel: { id: 23, type_code: "shopify", name: "Still Frozen" } }), /identity/);
  await assert.rejects(getStillFrozenOrder({ number: "#123", line_items: [{ sku: "SF-DLV-XX-001" }] }), /identity/);
  assert.equal(read.mock.callCount(), 0);
  const [a,b] = await Promise.all([getStillFrozenOrder(veeqo), getStillFrozenOrder(veeqo)]);
  assert.deepEqual(a, b);
  assert.equal(a?.gift, true);
  assert.equal(read.mock.callCount(), 1);
  // Direct Still Frozen Veeqo store (1281567) is also recognized without prior normalization.
  const direct = await getStillFrozenOrder({ ...veeqo, channel: { id: 1281567 } });
  assert.equal(direct?.gift, true);
  assert.equal(read.mock.callCount(), 2);
  await assert.rejects(getStillFrozenOrder({ ...veeqo, line_items: [{ remote_id: 456 }] }), /line identity/);
  response = { ...graph, name: "#987" };
  await assert.rejects(getStillFrozenOrder(veeqo), /order identity/);
  read.mock.mockImplementation(async () => new Response(null, { status: 502 }));
  await assert.rejects(getStillFrozenOrder(veeqo), /502/);
});

test("cancelled and refunded Still Frozen orders are flagged in both GraphQL and REST shapes", async (t) => {
  const fromGraph = parseStillFrozenOrder({
    ...graph,
    cancelledAt: "2026-12-03T02:39:17Z",
    displayFinancialStatus: "PAID",
  });
  assert.equal(fromGraph.cancelled, true);
  assert.equal(fromGraph.cancelledAt, "2026-12-03T02:39:17Z");

  const fromRest = parseStillFrozenOrder({
    note_attributes: [],
    line_items: [],
    cancelled_at: null,
    financial_status: "refunded",
  });
  assert.equal(fromRest.cancelled, true);
  assert.equal(fromRest.cancelledAt, null);

  const previous = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "fixture";
  t.after(() => {
    if (previous === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = previous;
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...graph, cancelledAt: "2026-12-03T02:39:17Z", lineItems: { nodes: [] } }),
  );
  // Even if Shopify line items changed on cancellation, getStillFrozenOrder returns cancelled=true instead of throwing line mismatch.
  const details = await getStillFrozenOrder(veeqo);
  assert.equal(details?.cancelled, true);
});
