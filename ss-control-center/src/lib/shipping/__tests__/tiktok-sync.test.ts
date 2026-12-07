import assert from "node:assert/strict";
import test from "node:test";
import {
  isTikTokVeeqoOrder,
  normalizeTikTokOrderId,
  resolveTikTokSyncDisplay,
  syncTikTokTracking,
  tiktokBuyBlockReason,
  TikTokSyncConfigError,
  TikTokSyncInputError,
  TikTokSyncUpstreamError,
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

test("isTikTokVeeqoOrder detects TikTok orders by channel ID, name, or type_code", () => {
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 1013701 } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, name: "TikTok channel" } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, type_code: "tiktok" } }), true);
  assert.equal(isTikTokVeeqoOrder({ channel: { id: 99, name: "Amazon US" } }), false);
  assert.equal(isTikTokVeeqoOrder({ channel: null }), false);
  assert.equal(isTikTokVeeqoOrder(null), false);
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
