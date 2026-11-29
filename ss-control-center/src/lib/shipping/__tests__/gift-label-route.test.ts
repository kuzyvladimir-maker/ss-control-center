import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";

test("archived order reprints its carrier and gift pages without a purchase request", async (t) => {
  const fixtureEnv = {
    VEEQO_BASE_URL: "https://veeqo.test",
    VEEQO_API_KEY: "fixture",
    JACKIE_API_TOKEN: "fixture",
  };
  for (const [key, value] of Object.entries(fixtureEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const label = await PDFDocument.create();
  label.setTitle("Carrier label fixture ".repeat(30));
  label.addPage([287, 432]);
  const carrier = new Uint8Array(await label.save({ useObjectStreams: false }));
  const calls: string[] = [];

  t.mock.method(globalThis, "fetch", async (input: URL | Request | string, options?: RequestInit) => {
    const url = new URL(String(input));
    const method = options?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    if (url.origin === fixtureEnv.VEEQO_BASE_URL && url.pathname === "/orders/123") {
      return Response.json({
        id: 123,
        number: "1004",
        status: "shipped",
        channel: { id: 1212612, type_code: "shopify" },
        line_items: [{ remote_id: 456 }],
        allocations: [{ shipment: { id: 789, tracking_number: "TRACK123" } }],
      });
    }
    if (url.pathname === "/nan-shipping/still-frozen-order") {
      assert.deepEqual(JSON.parse(String(options?.body)), { orderNumber: "#1004" });
      return Response.json({
        name: "#1004",
        note_attributes: [
          { name: "Gift", value: "Yes" },
          { name: "Gift note", value: "Happy holidays!" },
          { name: "Ship date", value: "2026-12-09" },
        ],
        line_items: [{ id: 456 }],
      });
    }
    if (url.origin === fixtureEnv.VEEQO_BASE_URL && url.pathname === "/shipping/labels") {
      assert.equal(url.searchParams.get("shipment_ids[]"), "789");
      return new Response(carrier, { headers: { "Content-Type": "application/pdf" } });
    }
    assert.fail(`Unexpected request: ${method} ${url.pathname}`);
  });

  const { GET } = await import("../../../app/api/shipping/gift-label/route");
  const url = "http://localhost/api/shipping/gift-label?orderId=123";
  const headers = { Authorization: "Bearer fixture" };
  assert.equal((await GET(new NextRequest(url))).status, 401);
  assert.deepEqual(calls, []);
  const preview = await GET(new NextRequest(url, { headers }));
  assert.equal(preview.status, 200);
  const gift = await PDFDocument.load(await preview.arrayBuffer());
  assert.deepEqual(gift.getPages().map((page) => page.getWidth()), [288]);
  assert.deepEqual(calls, ["GET /orders/123", "POST /nan-shipping/still-frozen-order"]);

  const packet = await GET(new NextRequest(url + "&mode=packet&tracking=TRACK123", { headers }));
  assert.equal(packet.status, 200);
  const print = await PDFDocument.load(await packet.arrayBuffer());
  assert.deepEqual(print.getPages().map((page) => page.getWidth()), [287, 288]);
  assert.deepEqual(calls.slice(2), [
    "GET /orders/123",
    "POST /nan-shipping/still-frozen-order",
    "GET /shipping/labels",
  ]);
});
