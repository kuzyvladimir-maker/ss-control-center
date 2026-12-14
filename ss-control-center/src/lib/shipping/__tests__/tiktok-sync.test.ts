import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyTikTokStoreHealth,
  isTikTokVeeqoOrder,
  normalizeTikTokOrderId,
  readTikTokStoresHealth,
  resolveTikTokStoreFromVeeqoOrder,
  resolveTikTokSyncDisplay,
  syncTikTokTracking,
  tiktokBuyBlockReason,
  TikTokSyncConfigError,
  TikTokSyncInputError,
  TikTokSyncUpstreamError,
  type TikTokStoreHealth,
  type TikTokTrackingSyncStatus,
} from "../tiktok-sync";

function baseStatus(overrides: Partial<TikTokTrackingSyncStatus> = {}): TikTokTrackingSyncStatus {
  return {
    orderId: "577738370566557784",
    outcome: "read_only",
    state: "created",
    veeqoOrderId: 2349717309,
    pushedTracking: null,
    pushedCarrier: null,
    pushedAt: null,
    pushPendingTracking: null,
    pushErrorCode: null,
    multiPackageHold: false,
    carrierMismatchHold: false,
    externalFulfillmentStatus: null,
    liveOrderStatus: null,
    liveHasTracking: null,
    ...overrides,
  };
}

test("normalizeTikTokOrderId trims optional # and validates digit range", () => {
  assert.equal(normalizeTikTokOrderId("577738370566557784"), "577738370566557784");
  assert.equal(normalizeTikTokOrderId(" #577738370566557784 "), "577738370566557784");
  assert.equal(normalizeTikTokOrderId("12345"), null);
  assert.equal(normalizeTikTokOrderId("111-222-333"), null);
  assert.equal(normalizeTikTokOrderId("##577738370566557784"), null);
  assert.equal(normalizeTikTokOrderId(12345678), null);
});

test("syncTikTokTracking sends auth header, verifyLive flag, and parses valid response", async () => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "test-secret";
  process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping/";

  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(
      JSON.stringify(
        baseStatus({
          outcome: "live_checked",
          liveOrderStatus: "AWAITING_SHIPMENT",
          liveHasTracking: false,
        }),
      ),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const res = await syncTikTokTracking("#577738370566557784", {
      push: false,
      ignoreGrace: false,
      verifyLive: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://bridge.example.test/nan-shipping/tiktok-sync-tracking");
    assert.equal(calls[0].init?.method, "POST");
    assert.equal(calls[0].init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      orderId: "577738370566557784",
      push: false,
      ignoreGrace: false,
      verifyLive: true,
      reconcileOnly: false,
    });
    assert.equal(res.outcome, "live_checked");
    assert.equal(res.liveOrderStatus, "AWAITING_SHIPMENT");
    assert.equal(res.liveHasTracking, false);
  } finally {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  }
});

test("syncTikTokTracking rejects invalid input, ignoreGrace without push, non-HTTPS URL, and bad upstream payload", async () => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "test-secret";

  try {
    await assert.rejects(
      () => syncTikTokTracking("bad-order", { push: false }),
      TikTokSyncInputError,
    );
    await assert.rejects(
      () => syncTikTokTracking("577738370566557784", { push: false, ignoreGrace: true }),
      TikTokSyncInputError,
    );

    process.env.NAN_BRIDGE_URL = "http://insecure.example.test/nan-shipping";
    await assert.rejects(
      () => syncTikTokTracking("577738370566557784", { push: false }),
      TikTokSyncConfigError,
    );

    process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping";
    await assert.rejects(
      () =>
        syncTikTokTracking("577738370566557784", {
          push: false,
          fetchImpl: async () =>
            new Response(JSON.stringify(baseStatus({ orderId: "999999999999999999" })), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        }),
      TikTokSyncUpstreamError,
    );

    await assert.rejects(
      () =>
        syncTikTokTracking("577738370566557784", {
          push: false,
          fetchImpl: async () => new Response("err", { status: 502 }),
        }),
      TikTokSyncUpstreamError,
    );
  } finally {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  }
});

test("tiktokBuyBlockReason fails closed when requireLive is true and blocks cancelled/fulfilled orders", () => {
  assert.equal(tiktokBuyBlockReason(baseStatus()), null);
  assert.equal(
    tiktokBuyBlockReason(
      baseStatus({ liveOrderStatus: "AWAITING_SHIPMENT", liveHasTracking: false }),
      { requireLive: true },
    ),
    null,
  );
  assert.match(
    tiktokBuyBlockReason(baseStatus(), { requireLive: true }) ?? "",
    /Could not verify live TikTok Shop order status/i,
  );
  assert.match(
    tiktokBuyBlockReason(
      baseStatus({ liveOrderStatus: "CANCELLED", liveHasTracking: false }),
      { requireLive: true },
    ) ?? "",
    /CANCELLED/,
  );
  assert.match(
    tiktokBuyBlockReason(
      baseStatus({ liveOrderStatus: "AWAITING_SHIPMENT", liveHasTracking: true }),
      { requireLive: true },
    ) ?? "",
    /already has tracking/i,
  );
  assert.match(tiktokBuyBlockReason(baseStatus({ state: "cancelled" })) ?? "", /cancelled/i);
  assert.match(
    tiktokBuyBlockReason(baseStatus({ pushedTracking: "1Z999AA10123456784" })) ?? "",
    /synced tracking/i,
  );
  assert.match(
    tiktokBuyBlockReason(baseStatus({ pushPendingTracking: "1Z999AA10123456784" })) ?? "",
    /pending confirmation/i,
  );
  assert.match(
    tiktokBuyBlockReason(baseStatus({ externalFulfillmentStatus: "IN_TRANSIT" })) ?? "",
    /IN_TRANSIT/,
  );
});

test("resolveTikTokSyncDisplay prioritizes pushPendingTracking over unknown rejection and older synced tracking", () => {
  const ambiguous = resolveTikTokSyncDisplay(
    baseStatus({
      pushPendingTracking: "386212970276",
      pushErrorCode: "unknown",
    }),
  );
  assert.equal(ambiguous.kind, "pending");
  assert.equal(ambiguous.showRecheck, true);
  assert.equal(ambiguous.showPushNow, false);
  assert.match(ambiguous.label, /unconfirmed/i);

  const pendingWithOlderSynced = resolveTikTokSyncDisplay(
    baseStatus({
      pushPendingTracking: "386299999999",
      pushedTracking: "1ZOLDTRACKING",
      pushedCarrier: "UPS",
    }),
  );
  assert.equal(pendingWithOlderSynced.kind, "pending");
  assert.equal(pendingWithOlderSynced.showRecheck, true);
  assert.equal(pendingWithOlderSynced.showPushNow, false);

  const synced = resolveTikTokSyncDisplay(
    baseStatus({ pushedTracking: "386212970276", pushedCarrier: "FEDEX" }),
  );
  assert.equal(synced.kind, "synced");
  assert.equal(synced.showRecheck, false);
  assert.equal(synced.showPushNow, false);

  const terminalRejected = resolveTikTokSyncDisplay(
    baseStatus({ pushErrorCode: "tiktok_21008001_invalid_tracking" }),
  );
  assert.equal(terminalRejected.kind, "hold_or_error");
  assert.equal(terminalRejected.showRecheck, false);
  assert.equal(terminalRejected.showPushNow, false);

  const queued = resolveTikTokSyncDisplay(baseStatus());
  assert.equal(queued.kind, "queued");
  assert.equal(queued.showPushNow, true);
});

test("isTikTokVeeqoOrder and resolveTikTokStoreFromVeeqoOrder detect both Salutem (1013701) and Sirius (1297659)", () => {
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 1013701 } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 1297659 } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, name: "TikTok channel" } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, name: "Sirius TikTok" } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, type_code: "tiktok" } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, name: "Amazon US" } }), false);
  assert.equal(isTikTokVeeqoOrder({ channel: null }), false);
  assert.equal(isTikTokVeeqoOrder(null), false);

  assert.equal(resolveTikTokStoreFromVeeqoOrder({ channel: { id: 1013701 } }), "salutem");
  assert.equal(resolveTikTokStoreFromVeeqoOrder({ channel: { id: 1297659 } }), "sirius");
  assert.equal(
    resolveTikTokStoreFromVeeqoOrder({ channel: { id: 99, name: "Sirius TikTok (Starfit-fl)", type_code: "tiktok" } }),
    "sirius",
  );
  assert.equal(resolveTikTokStoreFromVeeqoOrder({ channel: { id: 99, name: "SIRIUS TRADING INTERNATIONAL LLC", type_code: "walmart" } }), null);
});

test("syncTikTokTracking supports reconcileOnly and rejects conflicting flags", async () => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "test-secret";
  process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping";

  try {
    await assert.rejects(
      () => syncTikTokTracking("577738370566557784", { push: true, reconcileOnly: true }),
      TikTokSyncInputError,
    );
    await assert.rejects(
      () => syncTikTokTracking("577738370566557784", { verifyLive: true, reconcileOnly: true }),
      TikTokSyncInputError,
    );

    let sentBody: unknown = null;
    const res = await syncTikTokTracking("577738370566557784", {
      reconcileOnly: true,
      fetchImpl: async (_input, init) => {
        sentBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(baseStatus({ outcome: "not_pending" })), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.deepEqual(sentBody, {
      orderId: "577738370566557784",
      push: false,
      ignoreGrace: false,
      verifyLive: false,
      reconcileOnly: true,
    });
    assert.equal(res.outcome, "not_pending");
  } finally {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  }
});

test("syncTikTokTracking forwards store='sirius', parses store/channelId, and rejects invalid store", async () => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "test-secret";
  process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping";

  try {
    await assert.rejects(
      () => syncTikTokTracking("577759656404357310", { store: "unknown" as never }),
      TikTokSyncInputError,
    );

    let sentBody: unknown = null;
    const res = await syncTikTokTracking("577759656404357310", {
      store: "sirius",
      push: true,
      ignoreGrace: true,
      fetchImpl: async (_input, init) => {
        sentBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify(
            baseStatus({
              orderId: "577759656404357310",
              store: "sirius",
              channelId: 1297659,
              veeqoOrderId: 2382911766,
              outcome: "pushed",
              pushedTracking: "1Z999AA10123456784",
              pushedCarrier: "UPS",
            }),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    assert.deepEqual(sentBody, {
      orderId: "577759656404357310",
      store: "sirius",
      push: true,
      ignoreGrace: true,
      verifyLive: false,
      reconcileOnly: false,
    });
    assert.equal(res.store, "sirius");
    assert.equal(res.channelId, 1297659);
    assert.equal(res.veeqoOrderId, 2382911766);
  } finally {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  }
});

test("readTikTokStoresHealth parses /tiktok-stores for both Salutem and Sirius and classifyTikTokStoreHealth flags alerts", async () => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "test-secret";
  process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping";

  const mockStores: TikTokStoreHealth[] = [
    {
      store: "salutem",
      label: "Salutem Vita",
      channelId: 1013701,
      token: { present: true, shopId: "7495884234476784482", accessExpiresInHours: 136.8, refreshExpiresInDays: 36019.1 },
      counts: { created: 2, pushed: 2, awaitingTracking: 0, holds: 0, rejected: 0, cancelled: 0 },
      recentOrders: [
        { tiktokOrderId: "577739848470073678", veeqoOrderId: 2349717417, state: "created", at: 1796573497.6, pushedTracking: true, pushedCarrier: "FEDEX", watchdogAlertedAt: null },
      ],
    },
    {
      store: "sirius",
      label: "Sirius TikTok (Starfit-fl)",
      channelId: 1297659,
      token: { present: true, shopId: "7495728181516274462", accessExpiresInHours: 12.5, refreshExpiresInDays: 36135.0 },
      counts: { created: 1, pushed: 0, awaitingTracking: 1, holds: 1, rejected: 0, cancelled: 0 },
      recentOrders: [
        { tiktokOrderId: "577759656404357310", veeqoOrderId: 2382911766, state: "created", at: 1797267498.3, pushedTracking: false, pushedCarrier: null, watchdogAlertedAt: 1797269000 },
      ],
    },
  ];

  try {
    let calledUrl = "";
    const res = await readTikTokStoresHealth({
      fetchImpl: async (input) => {
        calledUrl = String(input);
        return new Response(JSON.stringify({ stores: mockStores }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(calledUrl, "https://bridge.example.test/nan-shipping/tiktok-stores");
    assert.equal(res.stores.length, 2);
    assert.equal(res.stores[1].channelId, 1297659);

    const salutemHealth = classifyTikTokStoreHealth(res.stores[0]);
    assert.equal(salutemHealth.severity, "ok");
    assert.deepEqual(salutemHealth.alerts, []);

    const siriusHealth = classifyTikTokStoreHealth(res.stores[1]);
    assert.equal(siriusHealth.severity, "warn");
    assert.equal(siriusHealth.watchdogAlertCount, 1);
    assert.equal(siriusHealth.alerts.length, 3);

    const brokenHealth = classifyTikTokStoreHealth({
      ...res.stores[1],
      token: { present: false, shopId: null, accessExpiresInHours: null, refreshExpiresInDays: null },
      counts: { ...res.stores[1].counts, rejected: 2 },
    });
    assert.equal(brokenHealth.severity, "error");
    assert.ok(brokenHealth.alerts.includes("Token missing"));
    assert.ok(brokenHealth.alerts.includes("2 rejected"));
  } finally {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  }
});
