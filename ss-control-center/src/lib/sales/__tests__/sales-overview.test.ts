import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { overviewScope } from "../overview-scope";
import { GET } from "@/app/api/sales-overview/route";

test("company totals, client totals and store subsets use different order sources", () => {
  const company = overviewScope(new URLSearchParams());
  assert.ok(company.wantAmazon && company.wantWalmart && company.wantFrozen && company.wantTikTok);
  assert.ok(company.allowsVeeqo("ebay"));
  for (const key of ["amazon", "walmart", "still-frozen", "tiktok", "nan-health"]) assert.equal(company.allowsVeeqo(key), false);
  const client = overviewScope(new URLSearchParams("channels=nan-health"));
  assert.ok(client.wantVeeqo && client.allowsVeeqo("nan-health"));
  assert.equal(client.wantFrozen || client.wantTikTok || client.wantAmazon || client.wantWalmart || client.allowsVeeqo("ebay"), false);
  const filtered = overviewScope(new URLSearchParams("storeIds=still-frozen,tiktok,S2,nan-health"), [{ channel: "Amazon", storeIndex: 2 }]);
  assert.deepEqual(filtered.amazonIndexes, [2]);
  assert.ok(filtered.wantFrozen && filtered.wantTikTok && filtered.wantAmazon);
  assert.equal(filtered.wantWalmart || filtered.wantVeeqo, false);
  const mismatch = overviewScope(new URLSearchParams("storeIds=S2&channels=still-frozen"), [{ channel: "Amazon", storeIndex: 2 }]);
  assert.equal(mismatch.wantAmazon || mismatch.wantWalmart || mismatch.wantVeeqo || mismatch.wantFrozen || mismatch.wantTikTok, false);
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

test("TikTok Shop sales flow from the live TikTok bridge and exclude cancelled and unpaid orders", async t => {
  const token = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "test";
  t.after(() => { if (token === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = token; });
  const orders = [
    { id: "577738370566557784", number: "577738370566557784", date: "2026-12-05T21:52:07.000Z", total: 41.44, units: 1, status: "Unshipped", paid: true },
    { id: "577739848470073678", number: "577739848470073678", date: "2026-12-06T11:38:12.000Z", total: 39.00, units: 1, status: "Unshipped", paid: true },
    { id: "577700000000000000", number: "577700000000000000", date: "2026-12-06T12:00:00.000Z", total: 39.00, units: 1, status: "Cancelled", paid: true },
    { id: "577700000000000001", number: "577700000000000001", date: "2026-12-06T12:30:00.000Z", total: 55.00, units: 1, status: "Pending", paid: false },
  ];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /tiktok-sales$/);
    const bounds = JSON.parse(String(options.body));
    return Response.json({ orders: orders.filter(o => o.date >= bounds.from && o.date <= bounds.to) });
  });
  const result = await (await GET(new NextRequest(
    "https://example.test/api/sales-overview?from=2026-12-05&to=2026-12-06&channels=tiktok",
  ))).json();
  assert.equal(result.summary.revenue, 80.44);
  assert.equal(result.summary.orders, 2);
  assert.equal(result.summary.units, 2);
  assert.equal(result.summary.cancelled, 1);
  assert.equal(result.summary.pending, 1);
  assert.equal(result.orders.length, 4);
  assert.deepEqual(result.byChannel, [{ channel: "tiktok", revenue: 80.44, orders: 2 }]);
  assert.deepEqual(result.unavailableChannels, []);
});

test("TikTok Shop bridge outage preserves healthy channels and marks TikTok unavailable", async t => {
  const token = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "test";
  t.after(() => { if (token === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = token; });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("still-frozen-sales")) {
      return Response.json({
        orders: [
          { id: "7339170726132", number: "#1005", date: "2026-12-05T19:32:00.000Z", total: 150.44, units: 1, status: "Unshipped" },
        ],
      });
    }
    return new Response("upstream error", { status: 502 });
  });
  const res = await GET(new NextRequest(
    "https://example.test/api/sales-overview?from=2026-12-05&to=2026-12-06&channels=still-frozen,tiktok",
  ));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.summary.revenue, 150.44);
  assert.equal(body.summary.orders, 1);
  assert.deepEqual(body.effectiveSources, ["still-frozen", "tiktok"]);
  assert.deepEqual(body.unavailableChannels, ["tiktok"]);

  const tiktokPlusNan = await GET(new NextRequest(
    "https://example.test/api/sales-overview?from=2026-12-05&to=2026-12-06&channels=tiktok,nan-health&storeIds=tiktok,nan-health",
  ));
  assert.equal(tiktokPlusNan.status, 200);
  const tiktokOnlyBody = await tiktokPlusNan.json();
  assert.deepEqual(tiktokOnlyBody.effectiveSources, ["tiktok"]);
  assert.deepEqual(tiktokOnlyBody.unavailableChannels, ["tiktok"]);
});

test("TikTok store scoping splits Salutem Vita and Sirius TikTok (Starfit-fl) and aggregates both for all", async t => {
  const token = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "test";
  t.after(() => { if (token === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = token; });

  assert.equal(overviewScope(new URLSearchParams("storeIds=tiktok")).tiktokStore, "salutem");
  assert.equal(overviewScope(new URLSearchParams("storeIds=tiktok-sirius")).tiktokStore, "sirius");
  assert.equal(overviewScope(new URLSearchParams("storeIds=tiktok,tiktok-sirius")).tiktokStore, "all");
  assert.equal(overviewScope(new URLSearchParams("channels=tiktok")).tiktokStore, "all");

  const allOrders = [
    { id: "577738370566557784", number: "577738370566557784", date: "2026-12-05T21:52:07.000Z", total: 41.44, units: 1, status: "Shipped", paid: true, store: "salutem" },
    { id: "577759656404357310", number: "577759656404357310", date: "2026-12-06T11:38:12.000Z", total: 14.47, units: 1, status: "Unshipped", paid: true, store: "sirius" },
  ];
  const requestedStores: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /tiktok-sales$/);
    const body = JSON.parse(String(options.body));
    requestedStores.push(body.store);
    const filtered = allOrders.filter(o =>
      o.date >= body.from && o.date <= body.to && (body.store === "all" || o.store === body.store),
    );
    return Response.json({ orders: filtered });
  });

  const both = await (await GET(new NextRequest(
    "https://example.test/api/sales-overview?from=2026-12-05&to=2026-12-06&channels=tiktok",
  ))).json();
  assert.equal(requestedStores[0], "all");
  assert.equal(both.summary.revenue, 55.91);
  assert.equal(both.summary.orders, 2);
  assert.deepEqual(
    both.byStore.map((s: { storeName: string; revenue: number }) => ({ storeName: s.storeName, revenue: s.revenue })),
    [
      { storeName: "TikTok Shop (Salutem Vita)", revenue: 41.44 },
      { storeName: "Sirius TikTok (Starfit-fl)", revenue: 14.47 },
    ],
  );

  const siriusOnly = await (await GET(new NextRequest(
    "https://example.test/api/sales-overview?from=2026-12-05&to=2026-12-06&channels=tiktok&storeIds=tiktok-sirius",
  ))).json();
  assert.equal(requestedStores[1], "sirius");
  assert.equal(siriusOnly.summary.revenue, 14.47);
  assert.equal(siriusOnly.summary.orders, 1);
  assert.equal(siriusOnly.orders[0].storeName, "Sirius TikTok (Starfit-fl)");
});
