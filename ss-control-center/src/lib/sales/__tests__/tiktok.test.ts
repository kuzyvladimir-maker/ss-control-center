import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCountableTikTokSale, readTikTokSalesSafe } from "../tiktok";
import { pickProcurementShipBy, resolveShipBy } from "../../shipping/ship-by";

describe("TikTok Shop sales resilience and payment eligibility", () => {
  it("counts paid non-cancelled orders and excludes unpaid or cancelled rows", () => {
    assert.equal(isCountableTikTokSale({ status: "Unshipped", paid: true }), true);
    assert.equal(isCountableTikTokSale({ status: "Shipped", paid: true }), true);
    assert.equal(isCountableTikTokSale({ status: "Pending", paid: true }), true);
    assert.equal(isCountableTikTokSale({ status: "Pending", paid: false }), false);
    assert.equal(isCountableTikTokSale({ status: "Cancelled", paid: true }), false);
    assert.equal(isCountableTikTokSale({ status: "Canceled", paid: true }), false);
  });

  it("degrades gracefully when JACKIE_API_TOKEN is missing", async () => {
    const prev = process.env.JACKIE_API_TOKEN;
    delete process.env.JACKIE_API_TOKEN;
    try {
      const res = await readTikTokSalesSafe(
        new Date("2026-12-01T00:00:00Z"),
        new Date("2026-12-06T23:59:59Z"),
      );
      assert.equal(res.unavailable, true);
      assert.deepEqual(res.orders, []);
      assert.match(res.reason ?? "", /not configured/i);
    } finally {
      if (prev !== undefined) process.env.JACKIE_API_TOKEN = prev;
    }
  });

  it("degrades gracefully when the bridge returns HTTP 502 or times out", async () => {
    const prevToken = process.env.JACKIE_API_TOKEN;
    const prevFetch = globalThis.fetch;
    process.env.JACKIE_API_TOKEN = "test-token";
    try {
      globalThis.fetch = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
      const badGw = await readTikTokSalesSafe(
        new Date("2026-12-01T00:00:00Z"),
        new Date("2026-12-06T23:59:59Z"),
      );
      assert.equal(badGw.unavailable, true);
      assert.deepEqual(badGw.orders, []);
      assert.match(badGw.reason ?? "", /502/);

      globalThis.fetch = (async () => {
        throw new Error("network timeout");
      }) as typeof fetch;
      const timedOut = await readTikTokSalesSafe(
        new Date("2026-12-01T00:00:00Z"),
        new Date("2026-12-06T23:59:59Z"),
      );
      assert.equal(timedOut.unavailable, true);
      assert.deepEqual(timedOut.orders, []);
      assert.match(timedOut.reason ?? "", /timeout/i);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevToken !== undefined) process.env.JACKIE_API_TOKEN = prevToken;
      else delete process.env.JACKIE_API_TOKEN;
    }
  });

  it("parses valid paid and unpaid rows across Salutem and Sirius stores and sends store filter", async () => {
    const prevToken = process.env.JACKIE_API_TOKEN;
    const prevFetch = globalThis.fetch;
    process.env.JACKIE_API_TOKEN = "test-token";
    const sentBodies: Array<Record<string, unknown>> = [];
    try {
      globalThis.fetch = (async (_input, init) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            orders: [
              { id: "577738370566557784", number: "577738370566557784", date: "2026-12-05T16:52:07Z", total: 41.44, status: "Unshipped", paid: true, units: 1, store: "salutem" },
              { id: "577759656404357310", number: "577759656404357310", date: "2026-12-05T17:10:00Z", total: 14.47, status: "Unshipped", paid: true, units: 1, store: "sirius" },
              { id: "577738370566557785", number: "577738370566557785", date: "2026-12-05T17:00:00Z", total: 50, status: "Pending", paid: false, units: 1, store: "salutem" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      const res = await readTikTokSalesSafe(
        new Date("2026-12-01T00:00:00Z"),
        new Date("2026-12-06T23:59:59Z"),
      );
      assert.equal(sentBodies[0].store, "all");
      assert.equal(res.unavailable, false);
      assert.equal(res.orders.length, 3);
      assert.equal(res.orders.filter(isCountableTikTokSale).length, 2);
      assert.deepEqual(res.orders.map((o) => o.store), ["salutem", "sirius", "salutem"]);

      await readTikTokSalesSafe(
        new Date("2026-12-01T00:00:00Z"),
        new Date("2026-12-06T23:59:59Z"),
        { store: "sirius" },
      );
      assert.equal(sentBodies[1].store, "sirius");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevToken !== undefined) process.env.JACKIE_API_TOKEN = prevToken;
      else delete process.env.JACKIE_API_TOKEN;
    }
  });
});

describe("TikTok Ship-By precedence across Shipping, Fulfillment, and Procurement", () => {
  it("enforces 1-business-day ship-by when tighter than TikTok rts_sla_time, and falls back to due_date when stricter or created_at missing", () => {
    const order = {
      dispatch_date: null,
      expected_dispatch_date: "2026-12-15T12:00:00Z",
      due_date: "2026-12-09T07:59:59Z", // Tue Dec 8 PT (2-day TikTok SLA)
      deliver_by: "2026-12-20T07:59:59Z",
      created_at: "2026-12-06T06:38:12Z", // Sat Dec 5 PT → +1 business day = Mon Dec 7
    };
    assert.equal(pickProcurementShipBy(order, "tiktok"), "2026-12-07");
    const resolved = resolveShipBy(order, "tiktok");
    assert.deepEqual(resolved, { shipBy: "2026-12-07", estimated: true });

    // Without created_at, falls back to TikTok's due_date (never Veeqo's expected_dispatch_date or deliver_by)
    const noCreated = { ...order, created_at: null };
    assert.equal(pickProcurementShipBy(noCreated, "tiktok"), "2026-12-08");
    assert.deepEqual(resolveShipBy(noCreated, "tiktok"), { shipBy: "2026-12-08", estimated: false });

    const missingSla = {
      dispatch_date: null,
      expected_dispatch_date: "2026-12-15T12:00:00Z",
      due_date: null,
      deliver_by: "2026-12-20T07:59:59Z",
      created_at: "2026-12-06T06:38:12Z",
    };
    assert.equal(pickProcurementShipBy(missingSla, "tiktok"), "2026-12-07");
    assert.deepEqual(resolveShipBy(missingSla, "tiktok"), { shipBy: "2026-12-07", estimated: true });
  });
});
