import assert from "node:assert/strict";
import test from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";

interface SetupOptions {
  veeqoOrder: Record<string, unknown>;
  planItem: Record<string, unknown>;
  bridgeHandler: (body: Record<string, unknown>) => Response;
}

// `src/lib/prisma.ts` captures `globalThis.prisma` once on first import, so we
// install a single delegating mock prisma backed by per-test mutable state.
let activePlanItem: Record<string, unknown> | null = null;
let activeSettingsStore = new Map<string, string>();
let activeDbUpdates: Array<Record<string, unknown>> = [];

const delegatingPrisma = {
  shippingPlan: {
    findUnique: async () => ({
      id: "plan-sirius",
      date: "2026-12-14",
      items: activePlanItem ? [activePlanItem] : [],
    }),
    update: async () => ({}),
  },
  setting: {
    findUnique: async ({ where }: { where: { key: string } }) => {
      const value = activeSettingsStore.get(where.key);
      return value !== undefined ? { key: where.key, value } : null;
    },
    createMany: async ({ data }: { data: Array<{ key: string; value: string }> }) => {
      for (const row of data) {
        if (activeSettingsStore.has(row.key)) {
          const err = new Error("Unique constraint failed") as Error & { code?: string };
          err.code = "P2002";
          throw err;
        }
      }
      for (const row of data) activeSettingsStore.set(row.key, row.value);
      return { count: data.length };
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { key: string; value?: string };
      data: { value: string };
    }) => {
      if (activeSettingsStore.has(where.key)) {
        activeSettingsStore.set(where.key, data.value);
        return { count: 1 };
      }
      return { count: 0 };
    },
    deleteMany: async ({ where }: { where: { key?: string | { in?: string[] } } }) => {
      if (typeof where.key === "string") {
        activeSettingsStore.delete(where.key);
      } else if (where.key && Array.isArray(where.key.in)) {
        for (const k of where.key.in) activeSettingsStore.delete(k);
      }
      return { count: 1 };
    },
  },
  shippingPlanItem: {
    findFirst: async () => null,
    findUnique: async () => null,
    count: async () => 0,
    update: async (args: Record<string, unknown>) => {
      activeDbUpdates.push(args);
      return {};
    },
  },
};

function setupBuyFlowHarness(t: test.TestContext, opts: SetupOptions) {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previousStorage = globals.AsyncLocalStorage;
  globals.AsyncLocalStorage = AsyncLocalStorage;
  t.after(() => {
    globals.AsyncLocalStorage = previousStorage;
  });

  const fixtureEnv = {
    VEEQO_BASE_URL: "https://veeqo.test",
    VEEQO_API_KEY: "fixture-veeqo-key",
    NAN_BRIDGE_URL: "https://bridge.example.test/nan-shipping",
    JACKIE_API_TOKEN: "fixture-jackie-token",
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

  activePlanItem = opts.planItem;
  activeSettingsStore = new Map<string, string>();
  activeDbUpdates = [];
  const dbUpdates = activeDbUpdates;

  for (const [key, value] of Object.entries({
    prisma: delegatingPrisma,
    prismaPool: [delegatingPrisma],
    prismaReports: delegatingPrisma,
    prismaBulk: delegatingPrisma,
  })) {
    const previous = globals[key];
    globals[key] = value;
    t.after(() => {
      globals[key] = previous;
    });
  }

  const bridgeCalls: Array<Record<string, unknown>> = [];
  const shipmentPostCalls: Array<Record<string, unknown>> = [];
  const unexpectedCalls: string[] = [];

  const veeqoOrderId = String(opts.veeqoOrder.id);
  const allocationId = String(opts.planItem.allocationId);

  t.mock.method(globalThis, "fetch", async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.origin === fixtureEnv.VEEQO_BASE_URL) {
      if (method === "GET" && url.pathname === `/orders/${veeqoOrderId}`) {
        return Response.json(opts.veeqoOrder);
      }
      if (method === "PUT" && url.pathname === `/allocations/${allocationId}`) {
        return Response.json({ id: Number(allocationId) });
      }
      if (method === "GET" && url.pathname === `/shipping/rates/${allocationId}`) {
        return Response.json({
          available: [
            {
              carrier: "ups",
              remote_shipment_id: "rem-ship-sirius-1",
              name: "UPS Ground",
              title: "UPS Ground",
              sub_carrier_id: "UPS",
              service_carrier: "ups",
              total_net_charge: "9.45",
              base_rate: "9.45",
              shipping_service_options: null,
            },
          ],
        });
      }
      if (method === "POST" && url.pathname === "/shipping/shipments") {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        shipmentPostCalls.push(body);
        return Response.json({
          id: 7770001,
          tracking_number: "1Z999AA10123456784",
          carrier: "UPS",
        });
      }
      if (method === "GET" && url.pathname === "/shipping/labels") {
        // Non-PDF tiny payload cleanly falls back to proxy link without touching Drive or disk.
        return Response.json({ labels_count: 1 });
      }
    }

    if (url.href === `${fixtureEnv.NAN_BRIDGE_URL}/tiktok-sync-tracking` && method === "POST") {
      assert.equal(
        (init?.headers as Record<string, string> | undefined)?.Authorization,
        `Bearer ${fixtureEnv.JACKIE_API_TOKEN}`,
      );
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bridgeCalls.push(body);
      return opts.bridgeHandler(body);
    }

    unexpectedCalls.push(`${method} ${url.href}`);
    return Response.json({ error: "unexpected mock call" }, { status: 500 });
  });

  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});

  return { bridgeCalls, shipmentPostCalls, unexpectedCalls, dbUpdates };
}

function siriusVeeqoOrder() {
  return {
    id: 2382911766,
    number: "577759656404357310",
    status: "awaiting_fulfillment",
    merged_to_id: null,
    merged_order: false,
    channel_id: 1297659,
    channel: {
      id: 1297659,
      name: "Sirius TikTok",
      type_code: "custom_integration",
    },
    allocations: [{ id: 991234, shipments: [] }],
    line_items: [{ quantity: 1, sellable: { sku_code: "STARFIT-TEST-1" } }],
  };
}

function siriusPlanItem() {
  return {
    id: "item-sirius-1",
    orderId: "2382911766",
    orderNumber: "577759656404357310",
    status: "pending",
    channel: "Sirius TikTok (Starfit-fl)",
    channelKind: "tiktok",
    allocationId: "991234",
    carrierId: "ups",
    carrier: "UPS",
    service: "UPS Ground",
    serviceType: "UPS Ground",
    subCarrierId: "UPS",
    serviceCarrier: "ups",
    totalNetCharge: "9.45",
    baseRate: "9.45",
    price: 9.45,
    weight: null,
    boxSize: null,
    notes: null,
    edd: null,
    deliveryBy: null,
    product: "Starfit Sample",
    qty: 1,
    actualShipDay: "2026-12-14",
    labelDate: "2026-12-14",
    physicalShipDate: "2026-12-14",
  };
}

function siriusBridgeStatus(overrides: Record<string, unknown> = {}) {
  return {
    orderId: "577759656404357310",
    store: "sirius",
    channelId: 1297659,
    outcome: "live_checked",
    state: "created",
    veeqoOrderId: 2382911766,
    pushedTracking: null,
    pushedCarrier: null,
    pushedAt: null,
    pushPendingTracking: null,
    pushErrorCode: null,
    multiPackageHold: false,
    carrierMismatchHold: false,
    externalFulfillmentStatus: null,
    liveOrderStatus: "AWAITING_SHIPMENT",
    liveHasTracking: false,
    ...overrides,
  };
}

async function runBuyPost(itemIds: string[]) {
  const { NextRequest } = await import("next/server");
  const { workAsyncStorage } = await import(
    "next/dist/server/app-render/work-async-storage.external"
  );
  const { POST } = await import("../../../app/api/shipping/buy/route");
  const request = new NextRequest("http://localhost/api/shipping/buy", {
    method: "POST",
    headers: {
      Authorization: "Bearer fixture-purchase-auth",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ planId: "plan-sirius", itemIds }),
  });
  const workStore = {
    afterContext: { after() {} },
  } as unknown as NonNullable<ReturnType<typeof workAsyncStorage.getStore>>;
  const response = await workAsyncStorage.run(workStore, () => POST(request));
  assert.equal(response.status, 200);
  return response.json();
}

test("POST /api/shipping/buy pre-buy guard passes store='sirius' & verifyLive=true and allows AWAITING_SHIPMENT", async (t) => {
  const { bridgeCalls, shipmentPostCalls, unexpectedCalls } = setupBuyFlowHarness(t, {
    veeqoOrder: siriusVeeqoOrder(),
    planItem: siriusPlanItem(),
    bridgeHandler: () => Response.json(siriusBridgeStatus()),
  });

  const result = await runBuyPost(["item-sirius-1"]);

  assert.deepEqual(unexpectedCalls, []);
  assert.equal(bridgeCalls.length, 1);
  assert.deepEqual(bridgeCalls[0], {
    orderId: "577759656404357310",
    store: "sirius",
    push: false,
    ignoreGrace: false,
    verifyLive: true,
    reconcileOnly: false,
  });
  assert.equal(shipmentPostCalls.length, 1);
  assert.equal(result.errors.length, 0);
  assert.equal(result.bought.length, 1);
  assert.equal(result.bought[0].orderNumber, "577759656404357310");
  assert.equal(result.bought[0].tracking, "1Z999AA10123456784");
  assert.equal(result.bought[0].isTikTok, true);
  assert.equal(result.bought[0].tiktokStore, "sirius");
});

test("POST /api/shipping/buy pre-buy guard blocks Sirius order on CANCELLED, liveHasTracking=true, and HTTP 502 without buying a label", async (t) => {
  let mode: "cancelled" | "has_tracking" | "upstream_502" = "cancelled";
  const { bridgeCalls, shipmentPostCalls, unexpectedCalls } = setupBuyFlowHarness(t, {
    veeqoOrder: siriusVeeqoOrder(),
    planItem: siriusPlanItem(),
    bridgeHandler: () => {
      if (mode === "upstream_502") return new Response("bad gateway", { status: 502 });
      if (mode === "has_tracking") {
        return Response.json(
          siriusBridgeStatus({ liveOrderStatus: "AWAITING_SHIPMENT", liveHasTracking: true }),
        );
      }
      return Response.json(
        siriusBridgeStatus({ liveOrderStatus: "CANCELLED", liveHasTracking: false }),
      );
    },
  });

  const r1 = await runBuyPost(["item-sirius-1"]);
  assert.equal(r1.bought.length, 0);
  assert.equal(r1.errors.length, 1);
  assert.match(r1.errors[0].error, /CANCELLED/);

  mode = "has_tracking";
  const r2 = await runBuyPost(["item-sirius-1"]);
  assert.equal(r2.bought.length, 0);
  assert.equal(r2.errors.length, 1);
  assert.match(r2.errors[0].error, /already has tracking/i);

  mode = "upstream_502";
  const r3 = await runBuyPost(["item-sirius-1"]);
  assert.equal(r3.bought.length, 0);
  assert.equal(r3.errors.length, 1);
  assert.match(r3.errors[0].error, /Could not verify live TikTok Shop order 577759656404357310/i);
  assert.match(r3.errors[0].error, /HTTP 502/);

  assert.equal(bridgeCalls.length, 3);
  for (const call of bridgeCalls) {
    assert.equal(call.store, "sirius");
    assert.equal(call.verifyLive, true);
    assert.equal(call.push, false);
  }
  assert.equal(shipmentPostCalls.length, 0);
  assert.deepEqual(unexpectedCalls, []);
});

test("POST /api/shipping/buy pre-buy guard passes store='salutem' for Salutem channel 1013701", async (t) => {
  const salutemOrder = {
    id: 2349717417,
    number: "577739848470073678",
    status: "awaiting_fulfillment",
    merged_to_id: null,
    merged_order: false,
    channel_id: 1013701,
    channel: {
      id: 1013701,
      name: "TikTok channel",
      type_code: "custom_integration",
    },
    allocations: [{ id: 881234, shipments: [] }],
    line_items: [{ quantity: 1, sellable: { sku_code: "SALUTEM-TEST-1" } }],
  };
  const salutemItem = {
    ...siriusPlanItem(),
    id: "item-salutem-1",
    orderId: "2349717417",
    orderNumber: "577739848470073678",
    channel: "TikTok Shop",
    allocationId: "881234",
  };
  const { bridgeCalls, shipmentPostCalls, unexpectedCalls } = setupBuyFlowHarness(t, {
    veeqoOrder: salutemOrder,
    planItem: salutemItem,
    bridgeHandler: () =>
      Response.json(
        siriusBridgeStatus({
          orderId: "577739848470073678",
          store: "salutem",
          channelId: 1013701,
          veeqoOrderId: 2349717417,
          liveOrderStatus: "CANCELLED",
        }),
      ),
  });

  const result = await runBuyPost(["item-salutem-1"]);
  assert.deepEqual(unexpectedCalls, []);
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].store, "salutem");
  assert.equal(bridgeCalls[0].verifyLive, true);
  assert.equal(shipmentPostCalls.length, 0);
  assert.equal(result.bought.length, 0);
  assert.match(result.errors[0].error, /CANCELLED/);
});

test("/api/shipping/tiktok-sync GET verifyLive & POST post-buy push/reconcile forward store='sirius'", async (t) => {
  const fixtureEnv = {
    NAN_BRIDGE_URL: "https://bridge.example.test/nan-shipping",
    JACKIE_API_TOKEN: "fixture-jackie-token",
    SSCC_API_TOKEN: "fixture-purchase-auth",
  };
  for (const [key, value] of Object.entries(fixtureEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const bridgeBodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.href, `${fixtureEnv.NAN_BRIDGE_URL}/tiktok-sync-tracking`);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    bridgeBodies.push(body);
    if (body.push === true) {
      return Response.json(
        siriusBridgeStatus({
          outcome: "pushed",
          pushedTracking: "1Z999AA10123456784",
          pushedCarrier: "UPS",
        }),
      );
    }
    if (body.reconcileOnly === true) {
      return Response.json(siriusBridgeStatus({ outcome: "not_pending" }));
    }
    return Response.json(siriusBridgeStatus());
  });

  const { NextRequest } = await import("next/server");
  const { GET, POST } = await import("../../../app/api/shipping/tiktok-sync/route");

  // 1. Live dry-run GET with store=sirius&verifyLive=1
  const getReq = new NextRequest(
    "http://localhost/api/shipping/tiktok-sync?orderNumber=577759656404357310&store=sirius&verifyLive=1",
    { headers: { Authorization: "Bearer fixture-purchase-auth" } },
  );
  const getRes = await GET(getReq);
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.store, "sirius");
  assert.equal(getJson.channelId, 1297659);
  assert.equal(getJson.liveOrderStatus, "AWAITING_SHIPMENT");

  // 2. Post-buy immediate tracking push with store="sirius"
  const pushReq = new NextRequest("http://localhost/api/shipping/tiktok-sync", {
    method: "POST",
    headers: {
      Authorization: "Bearer fixture-purchase-auth",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      orderNumber: "577759656404357310",
      store: "sirius",
      push: true,
      ignoreGrace: true,
      reconcileOnly: false,
    }),
  });
  const pushRes = await POST(pushReq);
  assert.equal(pushRes.status, 200);
  const pushJson = await pushRes.json();
  assert.equal(pushJson.store, "sirius");
  assert.equal(pushJson.channelId, 1297659);
  assert.equal(pushJson.outcome, "pushed");
  assert.equal(pushJson.pushedTracking, "1Z999AA10123456784");

  // 3. Post-buy GET-only reconcile with store="sirius"
  const reconcileReq = new NextRequest("http://localhost/api/shipping/tiktok-sync", {
    method: "POST",
    headers: {
      Authorization: "Bearer fixture-purchase-auth",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      orderNumber: "577759656404357310",
      store: "sirius",
      push: false,
      ignoreGrace: false,
      reconcileOnly: true,
    }),
  });
  const reconcileRes = await POST(reconcileReq);
  assert.equal(reconcileRes.status, 200);
  const reconcileJson = await reconcileRes.json();
  assert.equal(reconcileJson.outcome, "not_pending");

  assert.deepEqual(bridgeBodies, [
    {
      orderId: "577759656404357310",
      store: "sirius",
      push: false,
      ignoreGrace: false,
      verifyLive: true,
      reconcileOnly: false,
    },
    {
      orderId: "577759656404357310",
      store: "sirius",
      push: true,
      ignoreGrace: true,
      verifyLive: false,
      reconcileOnly: false,
    },
    {
      orderId: "577759656404357310",
      store: "sirius",
      push: false,
      ignoreGrace: false,
      verifyLive: false,
      reconcileOnly: true,
    },
  ]);
});
