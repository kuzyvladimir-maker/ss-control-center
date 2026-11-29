import assert from "node:assert/strict";
import test from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";

test("bulk purchase holds native merge parents and leaves plan items pending when a guard read fails", async (t) => {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previousStorage = globals.AsyncLocalStorage;
  globals.AsyncLocalStorage = AsyncLocalStorage;
  t.after(() => { globals.AsyncLocalStorage = previousStorage; });
  const fixtureEnv = {
    VEEQO_BASE_URL: "https://veeqo.test",
    VEEQO_API_KEY: "fixture",
    JACKIE_API_TOKEN: "fixture",
    VERCEL: "1",
    SSCC_API_TOKEN: "fixture-purchase-auth",
    TELEGRAM_SHIPPING_BUY_ENABLED: "false",
  };
  for (const [key, value] of Object.entries(fixtureEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const item = {
    id: "item", orderId: "30", orderNumber: "#P-30", status: "pending",
    channel: "Merged Orders", allocationId: "300", carrierId: "1", serviceType: "fixture",
    subCarrierId: "carrier", serviceCarrier: "service", totalNetCharge: "3", baseRate: "3",
  };
  let writes = 0;
  const prisma = {
    shippingPlan: { findUnique: async () => ({ items: [item] }) },
    setting: { findUnique: async () => null },
    shippingPlanItem: { update: async () => { writes++; } },
  };
  for (const [key, value] of Object.entries({ prisma, prismaPool: [prisma], prismaReports: prisma, prismaBulk: prisma })) {
    const previous = globals[key];
    globals[key] = value;
    t.after(() => { globals[key] = previous; });
  }

  const parent = {
    number: "#P-30", id: 30, merged_order: true, created_at: "2026-11-12T18:00:00Z", channel: { id: 99, type_code: "direct" },
    mergable_checksum: "same-address", allocations: [{ id: 300 }],
    line_items: [{ quantity: 2, sellable: { sku_code: "A" } }],
  };
  const children = [10, 20].map((id) => ({
    id, number: id === 10 ? "1004" : "1005", merged_to_id: 30,
    channel: { id: id === 10 ? 1212612 : 1234, type_code: "shopify" },
    mergable_checksum: "same-address", allocations: [],
    line_items: [{ quantity: 1, remote_id: 101, sellable: { sku_code: "A" } }],
  }));
  let sourceUnavailable = false;
  const unexpected: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | Request | string, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === fixtureEnv.VEEQO_BASE_URL && (!options?.method || options.method === "GET")) {
      if (url.pathname === "/orders/30") return Response.json(parent);
      if (url.pathname === "/orders") {
        assert.equal(url.searchParams.get("created[before]"), "2026-11-12");
        return Response.json(children);
      }
      const child = children.find(({ id }) => url.pathname === `/orders/${id}`);
      if (child) return Response.json(child);
    }
    if (url.pathname === "/nan-shipping/still-frozen-order") {
      if (sourceUnavailable) return Response.json({}, { status: 503 });
      return Response.json({
        name: "#1004",
        note_attributes: [{ name: "Gift", value: "Yes" }, { name: "Ship date", value: "2099-12-09" }],
        line_items: [{ id: 101 }],
      });
    }
    unexpected.push(`${options?.method ?? "GET"} ${url.pathname}`);
    return Response.json({}, { status: 400 });
  });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});

  const { NextRequest } = await import("next/server");
  const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external");
  const { POST } = await import("../../../app/api/shipping/buy/route");
  const run = async () => {
    const request = new NextRequest("http://localhost/api/shipping/buy", {
      method: "POST",
      headers: { Authorization: "Bearer fixture-purchase-auth" },
      body: JSON.stringify({ planId: "plan", itemIds: ["item"] }),
    });
    const workStore = { afterContext: { after() {} } } as unknown as NonNullable<ReturnType<typeof workAsyncStorage.getStore>>;
    const response = await workAsyncStorage.run(workStore, () => POST(request));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.bought, []);
    assert.equal(result.errors.length, 1);
    return result.errors[0].error;
  };
  assert.match(await run(), /2099-12-09/);
  sourceUnavailable = true;
  assert.match(await run(), /lookup unavailable/);
  assert.deepEqual(unexpected, []);
  assert.equal(writes, 0);
});
