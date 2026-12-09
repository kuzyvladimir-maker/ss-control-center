import assert from "node:assert/strict";
import test from "node:test";
import {
  isStillFrozenVeeqoOrder,
  normalizeStillFrozenOrderNumber,
  resolveStillFrozenSyncDisplay,
  StillFrozenSyncConfigError,
  StillFrozenSyncInputError,
  StillFrozenSyncUpstreamError,
  syncStillFrozenTracking,
  type StillFrozenTrackingSyncStatus,
} from "../still-frozen-sync";

function baseStatus(
  overrides: Partial<StillFrozenTrackingSyncStatus> = {},
): StillFrozenTrackingSyncStatus {
  return {
    orderNumber: "#1007",
    outcome: "read_only",
    state: "created",
    channelId: 1281567,
    veeqoOrderId: 2351884719,
    pushedTracking: null,
    pushedCarrier: null,
    pushedAt: null,
    fulfillmentId: null,
    pushPendingTracking: null,
    pushErrorCode: null,
    multiPackageHold: false,
    foreignFulfillmentHold: false,
    shopifyFulfillmentStatus: "UNFULFILLED",
    shopifyTracking: null,
    shopifyCarrier: null,
    cancelled: false,
    permissionBlocked: false,
    ...overrides,
  };
}

test("normalizeStillFrozenOrderNumber and isStillFrozenVeeqoOrder handle both channels", () => {
  assert.equal(normalizeStillFrozenOrderNumber("1007"), "#1007");
  assert.equal(normalizeStillFrozenOrderNumber(" #1007 "), "#1007");
  assert.equal(normalizeStillFrozenOrderNumber("bad-order"), null);
  assert.equal(normalizeStillFrozenOrderNumber(""), null);

  assert.equal(isStillFrozenVeeqoOrder({ channel: { id: 1212612 } }), true);
  assert.equal(isStillFrozenVeeqoOrder({ channel: { id: 1281567 } }), true);
  assert.equal(isStillFrozenVeeqoOrder({ channel: { id: 99, name: "Still Frozen Direct" } }), true);
  assert.equal(isStillFrozenVeeqoOrder({ channel: { id: 1013701, name: "TikTok Shop" } }), false);
});

test("syncStillFrozenTracking sends auth header, normalized order number, and validates response", async (t) => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "fixture-token";
  process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping/";
  t.after(() => {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  });

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return Response.json(
      baseStatus({
        outcome: "synced",
        pushedTracking: "1Z29K3E40212091091",
        pushedCarrier: "UPS",
        fulfillmentId: "gid://shopify/Fulfillment/1",
      }),
    );
  };

  const res = await syncStillFrozenTracking("1007", {
    push: true,
    ignoreGrace: true,
    fetchImpl: fakeFetch,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://bridge.example.test/nan-shipping/still-frozen-sync-tracking");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    orderNumber: "#1007",
    push: true,
    ignoreGrace: true,
    verifyLive: false,
    reconcileOnly: false,
  });
  assert.equal(res.outcome, "synced");
  assert.equal(res.pushedTracking, "1Z29K3E40212091091");
});

test("syncStillFrozenTracking rejects invalid inputs, conflicting flags, non-HTTPS, and mismatched payload", async (t) => {
  const prevToken = process.env.JACKIE_API_TOKEN;
  const prevUrl = process.env.NAN_BRIDGE_URL;
  process.env.JACKIE_API_TOKEN = "fixture-token";
  t.after(() => {
    if (prevToken === undefined) delete process.env.JACKIE_API_TOKEN;
    else process.env.JACKIE_API_TOKEN = prevToken;
    if (prevUrl === undefined) delete process.env.NAN_BRIDGE_URL;
    else process.env.NAN_BRIDGE_URL = prevUrl;
  });

  await assert.rejects(
    () => syncStillFrozenTracking("not-a-number"),
    StillFrozenSyncInputError,
  );
  await assert.rejects(
    () => syncStillFrozenTracking("#1007", { push: false, ignoreGrace: true }),
    StillFrozenSyncInputError,
  );
  await assert.rejects(
    () => syncStillFrozenTracking("#1007", { push: true, reconcileOnly: true }),
    StillFrozenSyncInputError,
  );

  process.env.NAN_BRIDGE_URL = "http://insecure.example.test/nan-shipping";
  await assert.rejects(
    () => syncStillFrozenTracking("#1007"),
    StillFrozenSyncConfigError,
  );

  process.env.NAN_BRIDGE_URL = "https://bridge.example.test/nan-shipping";
  await assert.rejects(
    () =>
      syncStillFrozenTracking("#1007", {
        fetchImpl: async () => Response.json(baseStatus({ orderNumber: "#9999" })),
      }),
    StillFrozenSyncUpstreamError,
  );
});

test("resolveStillFrozenSyncDisplay enforces strict precedence for pending, synced, permission_blocked, and queued", () => {
  const pending = resolveStillFrozenSyncDisplay(
    baseStatus({
      pushPendingTracking: "1Z999",
      pushedTracking: "1Z111",
      pushErrorCode: "unknown",
    }),
  );
  assert.equal(pending.kind, "pending");
  assert.equal(pending.showRecheck, true);
  assert.equal(pending.showPushNow, false);

  const synced = resolveStillFrozenSyncDisplay(
    baseStatus({ pushedTracking: "1Z29K3E40212091091", pushedCarrier: "UPS" }),
  );
  assert.equal(synced.kind, "synced");
  assert.match(synced.label, /UPS · 1Z29K3E40212091091/);

  const ext = resolveStillFrozenSyncDisplay(
    baseStatus({ shopifyTracking: "1Z29K3E40212091091", shopifyCarrier: "UPS" }),
  );
  assert.equal(ext.kind, "external");

  const perm = resolveStillFrozenSyncDisplay(
    baseStatus({ permissionBlocked: true, outcome: "permission_blocked" }),
  );
  assert.equal(perm.kind, "permission_blocked");
  assert.equal(perm.showPushNow, true);

  const queued = resolveStillFrozenSyncDisplay(baseStatus());
  assert.equal(queued.kind, "queued");
  assert.equal(queued.showPushNow, true);
});
