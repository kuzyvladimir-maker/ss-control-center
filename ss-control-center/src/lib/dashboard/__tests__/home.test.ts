import assert from "node:assert/strict";
import { test } from "node:test";
import { createDashboardReader } from "../reader";
import { fulfilmentOverview, selectFulfilment } from "../fulfilment";
import { dashboardCustomerQueue } from "../customer-queue";

test("sidebar and page share one request; a late pre-sync result never replaces new data", async () => {
  const requests: string[] = [];
  const done: Array<(response: Response) => void> = [];
  const reader = createDashboardReader(input => {
    requests.push(String(input));
    return new Promise(resolve => done.push(resolve));
  });
  const url = "/api/dashboard/summary?storeIds=a";
  const updates: unknown[] = [];
  const unsubscribe = reader.subscribe(url, () => updates.push(reader.peek(url, 30_000)));
  const initial = reader.read(url, 30_000);
  const sidebar = reader.read(url, 30_000);
  const forced = reader.read(url, 30_000, true);
  done[1](Response.json(2));
  assert.equal(await forced, 2);
  done[0](Response.json(1));
  await Promise.all([initial, sidebar]);
  assert.equal(await reader.read(url, 30_000), 2);
  assert.deepEqual(requests, [url, url + "&fresh=1"]);
  assert.deepEqual(updates, [2]);
  unsubscribe();
  assert.equal(reader.peek("/api/dashboard/summary?storeIds=b", 30_000), undefined);
  assert.equal(createDashboardReader().peek(url, 30_000), undefined);
});

test("an unavailable source is not cached as zero and can recover", async () => {
  let calls = 0;
  const reader = createDashboardReader(async () => ++calls === 1
    ? new Response(null, { status: 503 }) : Response.json({ count: 0 }));
  await assert.rejects(reader.read("/summary", 30_000), /503/);
  assert.deepEqual(await reader.read("/summary", 30_000), { count: 0 });
  assert.equal(calls, 2);
});

test("filtration retains the eight earliest per store, the full counts and Veeqo identities", () => {
  const orders = Array.from({ length: 24 }, (_, i) => ({
    id: 1000 + i, number: i < 2 ? "same" : String(i),
    channel: { name: i % 2 ? "A" : "B", type_code: "amazon" },
    dispatch_date: `2026-12-${String(24 - i).padStart(2, "0")}T06:59:00Z`,
    customer_email: "private@example.test",
  }));
  const result = fulfilmentOverview(orders, new Set(["21"]), name => ({ id: name, name, storeIndex: 1 }));
  assert.deepEqual({ ...result.counts }, { A: 11, B: 12 });
  assert.equal(result.rows.length, 16);
  assert.equal(selectFulfilment(result, null).count, 23);
  assert.equal(selectFulfilment(result, null).rows[0].veeqoId, "1023");
  assert.equal(selectFulfilment(result, ["B"]).rows.length, 8);
  assert.equal(selectFulfilment(result, ["A"]).rows[0].shipBy, "2026-11-30");
  assert.deepEqual(selectFulfilment(result, []), { count: 0, rows: [] });
  assert.ok(!JSON.stringify(result).includes("private@example"));
  const duplicate = fulfilmentOverview(orders.slice(0, 2), new Set(), () => null);
  assert.equal(new Set(duplicate.rows.map(r => r.veeqoId)).size, 2);
});

test("only verified mail or Hub intake can report zero or a current reply count", () => {
  type Input = NonNullable<Parameters<typeof dashboardCustomerQueue>[0]>;
  const base = {
    state: "fresh", source: "amazon_mail", stale: false,
    metrics: { responseNeeded: 2 }, screen: { state: "unknown", lastScanAt: "2026-11-29" },
    threads: [
      { messageId: "old", aged: true, order: "archived" },
      { messageId: "hub", aged: false, receivedAt: "2026-11-29T20:00:00Z", order: "current" },
    ],
    notIngested: [{ order: "mail-only", lastMessageAt: "2026-11-29T17:00:00Z", overSla: false }],
  };
  const compact = dashboardCustomerQueue(base as Input);
  assert.equal(compact.openCases, 2);
  assert.deepEqual(compact.rows.map(t => t.messageId), [null, "hub"]);
  assert.equal(compact.screen?.state, "unknown");
  assert.equal(dashboardCustomerQueue({ ...base, stale: true } as Input).openCases, null);
  assert.equal(dashboardCustomerQueue(null).openCases, null);
  const empty = dashboardCustomerQueue({ ...base, state: "hub_only", source: "hub_ingest", metrics: { responseNeeded: 0 }, threads: [], notIngested: [] } as unknown as Input);
  assert.equal(empty.openCases, 0);
  assert.equal(empty.state, "hub_only");
});

test("refresh invalidates every visited analytics filter; a transient failure retains its last verified data, a denied session drops it", async () => {
  const calls: string[] = [];
  let status = 200;
  const reader = createDashboardReader(async input => {
    calls.push(String(input));
    return status === 200 ? Response.json({ version: calls.length }) : new Response(null, { status });
  });
  const a = "/api/dashboard/sales?storeIds=a";
  const b = "/api/dashboard/sales?storeIds=b";
  await reader.read(a, 30000);
  await reader.read(b, 30000);
  reader.invalidateAnalytics();
  assert.equal(reader.peek(a, 30000), undefined);
  assert.ok(reader.retained(b)?.data);
  await reader.read(a, 30000);
  status = 503;
  await assert.rejects(reader.read(b, 30000), /503/);
  assert.deepEqual(reader.retained(b)?.data, { version: 2 });
  assert.equal(calls.at(-1), b + "&fresh=1");
  status = 403;
  await assert.rejects(reader.read(b, 0), /403/);
  assert.equal(reader.retained(b), undefined);
});

test("overview keeps the purchased variant and marketplace and calculates a missing marketplace deadline", () => {
  const row = fulfilmentOverview([{
    id: "shop", channel: { name: "Shop", type_code: "ebay" }, created_at: "2026-11-30T18:00:00Z",
    line_items: [{ sellable: { product_title: "Cold packs", title: "2-Pack Bundle" } }],
  }], new Set(), () => null).rows[0];
  assert.match(row.productName ?? "", /2-Pack Bundle/);
  assert.equal(row.marketplace, "eBay");
  assert.equal(row.shipBy, "2026-12-02");

  const tt = fulfilmentOverview([{
    id: 2349717417, number: "577739848470073678",
    channel: { id: 1013701, name: "TikTok channel", type_code: "custom_integration" },
    due_date: "2026-12-09T07:59:59.000Z",
    line_items: [{ sellable: { product_title: "Advanced Detox Cleanse", title: "1 Pack" } }],
  }], new Set(), () => null);
  assert.equal(tt.counts.tiktok, 1);
  assert.equal(tt.rows[0].storeId, "tiktok");
  assert.equal(tt.rows[0].storeName, "TikTok Shop");
  assert.equal(tt.rows[0].marketplace, "TikTok");

  // Sirius TikTok (channel 1297659) maps to its own TikTok store filter ID and
  // never falls through to channelToStore (which would collide with Walmart SIRIUS).
  const sirius = fulfilmentOverview([{
    id: 2382911766, number: "577759656404357310",
    channel: { id: 1297659, name: "Sirius TikTok", type_code: "custom_integration" },
    due_date: "2026-12-15T07:59:59.000Z",
    line_items: [{ sellable: { product_title: "Starfit Bundle", title: "1 Pack" } }],
  }], new Set(), (name) =>
    /sirius/i.test(name) ? { id: "walmart-sirius", name: "SIRIUS TRADING INTERNATIONAL LLC", storeIndex: 1 } : null,
  );
  assert.equal(sirius.counts["tiktok-sirius"], 1);
  assert.equal(sirius.rows[0].storeId, "tiktok-sirius");
  assert.equal(sirius.rows[0].storeName, "Sirius TikTok (Starfit-fl)");
  assert.equal(sirius.rows[0].marketplace, "TikTok");
});

test("fulfilment overview shows the same revised Amazon deadline as Shipping Labels", () => {
  const rows = fulfilmentOverview([{
    id: "veeqo-id",
    number: "amazon-order",
    channel: { name: "Amazon", type_code: "amazon" },
    dispatch_date: "2026-12-05T07:59:59Z",
  }], new Set(), () => null, new Map([["amazon-order", new Date("2026-12-08T07:59:59Z")]])).rows;
  assert.equal(rows[0].shipBy, "2026-12-07");
});
