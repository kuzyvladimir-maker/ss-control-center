import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { overviewScope } from "../overview-scope";
import { GET } from "@/app/api/sales-overview/route";

test("company totals, client totals and store subsets use different order sources", () => {
  const company = overviewScope(new URLSearchParams());
  assert.ok(company.wantAmazon && company.wantWalmart && company.wantFrozen);
  assert.ok(company.allowsVeeqo("ebay"));
  for (const key of ["amazon", "walmart", "still-frozen", "nan-health"]) assert.equal(company.allowsVeeqo(key), false);
  const client = overviewScope(new URLSearchParams("channels=nan-health"));
  assert.ok(client.wantVeeqo && client.allowsVeeqo("nan-health"));
  assert.equal(client.wantFrozen || client.wantAmazon || client.wantWalmart || client.allowsVeeqo("ebay"), false);
  const filtered = overviewScope(new URLSearchParams("storeIds=still-frozen,S2,nan-health"), [{ channel: "Amazon", storeIndex: 2 }]);
  assert.deepEqual(filtered.amazonIndexes, [2]);
  assert.ok(filtered.wantFrozen && filtered.wantAmazon);
  assert.equal(filtered.wantWalmart || filtered.wantVeeqo, false);
  const mismatch = overviewScope(new URLSearchParams("storeIds=S2&channels=still-frozen"), [{ channel: "Amazon", storeIndex: 2 }]);
  assert.equal(mismatch.wantAmazon || mismatch.wantWalmart || mismatch.wantVeeqo || mismatch.wantFrozen, false);
});

test("custom Eastern dates include the entire final day and keep both Still Frozen order IDs", async t => {
  const token = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "test";
  t.after(() => { if (token === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = token; });
  const orders = [
    { id: "7334634389748", number: "#1004", date: "2026-11-30T04:59:59.999Z", total: 78.47, units: 1, status: "Unshipped" },
    { id: "7339170726132", number: "#1005", date: "2026-11-30T19:32:00.000Z", total: 150.44, units: 1, status: "Unshipped" },
    { id: "1", number: "#prior", date: "2026-11-29T04:59:59.999Z", total: 14, units: 1, status: "Shipped" },
  ];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /still-frozen-sales$/);
    const bounds = JSON.parse(String(options.body));
    return Response.json({ orders: orders.filter(o => o.date >= bounds.from && o.date <= bounds.to) });
  });
  const query = (from: string, to: string) => GET(new NextRequest(
    `https://example.test/api/sales-overview?from=${from}&to=${to}&channels=still-frozen`,
  ));
  const response = await query("2026-11-29", "2026-11-30");
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.period.from, "2026-11-29T05:00:00.000Z");
  assert.equal(result.period.to, "2026-12-01T04:59:59.999Z");
  assert.deepEqual(result.orders.map((o: { id: string }) => o.id), ["7339170726132", "7334634389748"]);
  assert.equal(result.summary.revenue, 228.91);
  assert.equal(result.summary.prior.revenue, 14);
  assert.deepEqual(result.byChannel, [{ channel: "still-frozen", revenue: 228.91, orders: 2 }]);
  assert.deepEqual(result.dailyRevenue.map((r: { revenue: number }) => r.revenue), [78.47, 150.44]);

  const dst = await (await query("2026-11-01", "2026-11-01")).json();
  assert.equal(dst.period.from, "2026-11-01T04:00:00.000Z");
  assert.equal(dst.period.to, "2026-11-02T04:59:59.999Z");
  assert.equal((await query("2026-11-02", "2026-11-01")).status, 400);
});

test("cancelled orders stay listed but share no base with sales, units or average order", async t => {
  const token = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "test";
  t.after(() => { if (token === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = token; });
  const orders = [
    { id: "7334634389748", number: "#1004", date: "2026-11-29T16:07:01Z", total: 78.47, units: 1, status: "Unshipped" },
    { id: "7339170726132", number: "#1005", date: "2026-11-30T19:32:33Z", total: 150.44, units: 1, status: "Unshipped" },
    { id: "7300000000000", number: "#1003", date: "2026-11-23T15:00:00Z", total: 61.00, units: 1, status: "Cancelled" },
  ];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const bounds = JSON.parse(String(options.body));
    return Response.json({ orders: orders.filter(o => o.date >= bounds.from && o.date <= bounds.to) });
  });
  const result = await (await GET(new NextRequest(
    "https://example.test/api/sales-overview?from=2026-11-01&to=2026-11-30&channels=still-frozen",
  ))).json();
  assert.equal(result.orders.length, 3);
  assert.deepEqual(
    [result.summary.revenue, result.summary.orders, result.summary.units, result.summary.avgOrder, result.summary.cancelled],
    [228.91, 2, 2, 114.46, 1],
  );
  assert.deepEqual(result.byChannel, [{ channel: "still-frozen", revenue: 228.91, orders: 2 }]);
  assert.equal(result.dailyRevenue.reduce((n: number, d: { orders: number }) => n + d.orders, 0), 2);
});
