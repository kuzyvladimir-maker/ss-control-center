/**
 * Zero-PII client for the server-side TikTok Shop tracking sync & store health
 * bridge (`/nan-shipping/tiktok-sync-tracking` and `/nan-shipping/tiktok-stores`).
 *
 * Supports both connected TikTok Shop stores:
 *   - `salutem` — Salutem Vita (Veeqo channel 1013701)
 *   - `sirius`  — Sirius TikTok / Starfit-fl (Veeqo channel 1297659, warehouse 323428)
 *
 * Uses the same JACKIE_API_TOKEN bearer auth and bridge host as
 * `src/lib/sales/tiktok.ts` and `src/lib/still-frozen/order.ts`.
 */

import {
  normalizeTikTokStore,
  resolveTikTokStoreFromStrings,
  resolveTikTokStoreFromVeeqoOrder,
  TIKTOK_SIRIUS_VEEQO_CHANNEL_ID,
  TIKTOK_STORES,
  TIKTOK_VEEQO_CHANNEL_ID,
  type TikTokStoreKey,
  type VeeqoOrderLikeForTikTok,
} from "../tiktok/stores";

const ORDER_ID_RE = /^\d{6,30}$/;
const DEFAULT_BRIDGE_BASE_URL = "https://mcp.salutem.solutions/nan-shipping";

export {
  normalizeTikTokStore,
  resolveTikTokStoreFromStrings,
  resolveTikTokStoreFromVeeqoOrder,
  TIKTOK_SIRIUS_VEEQO_CHANNEL_ID,
  TIKTOK_STORES,
  TIKTOK_VEEQO_CHANNEL_ID,
  type TikTokStoreKey,
};

/** Detect whether a raw Veeqo order belongs to any connected TikTok Shop channel. */
export function isTikTokVeeqoOrder(
  order: VeeqoOrderLikeForTikTok | null | undefined,
): boolean {
  return resolveTikTokStoreFromVeeqoOrder(order) !== null;
}

export interface TikTokTrackingSyncStatus {
  orderId: string;
  store?: TikTokStoreKey | null;
  channelId?: number | null;
  outcome: string;
  state: string | null;
  veeqoOrderId: number | null;
  pushedTracking: string | null;
  pushedCarrier: string | null;
  pushedAt: string | number | null;
  pushPendingTracking: string | null;
  pushErrorCode: string | null;
  multiPackageHold: boolean;
  carrierMismatchHold: boolean;
  externalFulfillmentStatus: string | null;
  liveOrderStatus?: string | null;
  liveHasTracking?: boolean | null;
}

export interface TikTokStoreTokenHealth {
  present: boolean;
  shopId: string | null;
  accessExpiresInHours: number | null;
  refreshExpiresInDays: number | null;
  error?: string | null;
}

export interface TikTokStoreSyncCounts {
  created: number;
  pushed: number;
  awaitingTracking: number;
  holds: number;
  rejected: number;
  cancelled: number;
}

export interface TikTokStoreRecentOrder {
  tiktokOrderId: string;
  veeqoOrderId: number | null;
  state: string | null;
  at: number | null;
  pushedTracking: boolean;
  pushedCarrier: string | null;
  watchdogAlertedAt: number | string | null;
}

export interface TikTokStoreHealth {
  store: TikTokStoreKey;
  label: string;
  channelId: number;
  token: TikTokStoreTokenHealth;
  counts: TikTokStoreSyncCounts;
  recentOrders: TikTokStoreRecentOrder[];
}

export interface TikTokStoresHealthResponse {
  stores: TikTokStoreHealth[];
}

export type TikTokStoreHealthSeverity = "ok" | "warn" | "error";

export interface TikTokStoreHealthAssessment {
  severity: TikTokStoreHealthSeverity;
  alerts: string[];
  watchdogAlertCount: number;
}

export type TikTokSyncDisplayState =
  | { kind: "pending"; label: string; showRecheck: true; showPushNow: false }
  | { kind: "synced"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "external"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "hold_or_error"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "cancelled"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "queued"; label: string; showRecheck: false; showPushNow: boolean };

export class TikTokSyncInputError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "TikTokSyncInputError";
  }
}

export class TikTokSyncConfigError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "TikTokSyncConfigError";
  }
}

export class TikTokSyncUpstreamError extends Error {
  readonly status = 502;
  constructor(message: string) {
    super(message);
    this.name = "TikTokSyncUpstreamError";
  }
}

/** Normalize a TikTok order number (`#5777...` or `5777...`) into a 6–30 digit ID. */
export function normalizeTikTokOrderId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^#/, "");
  return ORDER_ID_RE.test(cleaned) ? cleaned : null;
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new TikTokSyncUpstreamError("Invalid TikTok sync response field");
  }
  return value;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TikTokSyncUpstreamError("Invalid TikTok sync numeric field");
  }
  return value;
}

function asNullableStringOrNumber(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new TikTokSyncUpstreamError("Invalid TikTok sync timestamp field");
}

function asBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new TikTokSyncUpstreamError("Invalid TikTok sync boolean field");
  }
  return value;
}

function asNullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") {
    throw new TikTokSyncUpstreamError("Invalid TikTok sync optional boolean field");
  }
  return value;
}

function parseBridgeResponse(raw: unknown, expectedOrderId: string): TikTokTrackingSyncStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TikTokSyncUpstreamError("Invalid TikTok sync response");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.orderId !== expectedOrderId || typeof obj.outcome !== "string" || !obj.outcome) {
    throw new TikTokSyncUpstreamError("Mismatched TikTok sync response");
  }
  let parsedStore: TikTokStoreKey | null = null;
  if (obj.store !== undefined && obj.store !== null) {
    parsedStore = normalizeTikTokStore(obj.store);
    if (!parsedStore) {
      throw new TikTokSyncUpstreamError("Invalid TikTok sync store field");
    }
  }
  const parsedChannelId = asNullableNumber(obj.channelId);
  return {
    orderId: expectedOrderId,
    ...(parsedStore !== null ? { store: parsedStore } : {}),
    ...(parsedChannelId !== null ? { channelId: parsedChannelId } : {}),
    outcome: obj.outcome,
    state: asNullableString(obj.state),
    veeqoOrderId: asNullableNumber(obj.veeqoOrderId),
    pushedTracking: asNullableString(obj.pushedTracking),
    pushedCarrier: asNullableString(obj.pushedCarrier),
    pushedAt: asNullableStringOrNumber(obj.pushedAt),
    pushPendingTracking: asNullableString(obj.pushPendingTracking),
    pushErrorCode: asNullableString(obj.pushErrorCode),
    multiPackageHold: asBoolean(obj.multiPackageHold),
    carrierMismatchHold: asBoolean(obj.carrierMismatchHold),
    externalFulfillmentStatus: asNullableString(obj.externalFulfillmentStatus),
    liveOrderStatus: asNullableString(obj.liveOrderStatus),
    liveHasTracking: asNullableBoolean(obj.liveHasTracking),
  };
}

function bridgeEndpointUrl(path = "/tiktok-sync-tracking"): string {
  const rawBase = (process.env.NAN_BRIDGE_URL || DEFAULT_BRIDGE_BASE_URL).trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new TikTokSyncConfigError("Invalid TikTok sync bridge URL");
  }
  if (parsed.protocol !== "https:") {
    throw new TikTokSyncConfigError("TikTok sync bridge must use HTTPS");
  }
  return `${rawBase}${path}`;
}

/**
 * Query or trigger TikTok Shop tracking sync for one order via the server bridge.
 *
 * - `store`: `"salutem"` (default on bridge) or `"sirius"`.
 * - `push: false, verifyLive: false, reconcileOnly: false` reads the local sync ledger only.
 * - `push: false, verifyLive: true` also reads live TikTok order status via GET (fail-closed).
 * - `reconcileOnly: true` checks pending tracking strictly via TikTok GET under lock and NEVER posts a package.
 * - `push: true` reconciles pending tracking via TikTok GET or pushes tracking
 *   once past the void grace window (or immediately when `ignoreGrace: true`).
 */
export async function syncTikTokTracking(
  orderNumber: string,
  options: {
    store?: TikTokStoreKey;
    push?: boolean;
    ignoreGrace?: boolean;
    verifyLive?: boolean;
    reconcileOnly?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<TikTokTrackingSyncStatus> {
  const orderId = normalizeTikTokOrderId(orderNumber);
  if (!orderId) {
    throw new TikTokSyncInputError("Invalid TikTok Shop order ID");
  }
  let store: TikTokStoreKey | undefined;
  if (options.store !== undefined) {
    const normalized = normalizeTikTokStore(options.store);
    if (!normalized) {
      throw new TikTokSyncInputError("Invalid TikTok store (salutem|sirius)");
    }
    store = normalized;
  }
  const push = options.push ?? false;
  const ignoreGrace = options.ignoreGrace ?? false;
  const verifyLive = options.verifyLive ?? false;
  const reconcileOnly = options.reconcileOnly ?? false;
  if (
    typeof push !== "boolean" ||
    typeof ignoreGrace !== "boolean" ||
    typeof verifyLive !== "boolean" ||
    typeof reconcileOnly !== "boolean"
  ) {
    throw new TikTokSyncInputError(
      "push, ignoreGrace, verifyLive, and reconcileOnly must be booleans",
    );
  }
  if (ignoreGrace && !push) {
    throw new TikTokSyncInputError("ignoreGrace requires push=true");
  }
  if (reconcileOnly && (push || ignoreGrace || verifyLive)) {
    throw new TikTokSyncInputError(
      "reconcileOnly cannot be combined with push, ignoreGrace, or verifyLive",
    );
  }

  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) {
    throw new TikTokSyncConfigError("TikTok Shop sync access is not configured");
  }

  const endpoint = bridgeEndpointUrl("/tiktok-sync-tracking");
  const fetchFn = options.fetchImpl ?? fetch;
  const requestBody: Record<string, unknown> = {
    orderId,
    push,
    ignoreGrace,
    verifyLive,
    reconcileOnly,
    ...(store ? { store } : {}),
  };
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });
  } catch {
    throw new TikTokSyncUpstreamError("TikTok tracking sync bridge unreachable");
  }

  if (!response.ok) {
    throw new TikTokSyncUpstreamError(`TikTok tracking sync unavailable (HTTP ${response.status})`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new TikTokSyncUpstreamError("TikTok tracking sync returned invalid JSON");
  }

  return parseBridgeResponse(payload, orderId);
}

function asNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TikTokSyncUpstreamError("Invalid TikTok store count field");
  }
  return Math.trunc(value);
}

function parseStoresHealthResponse(raw: unknown): TikTokStoresHealthResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TikTokSyncUpstreamError("Invalid TikTok stores response");
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.stores)) {
    throw new TikTokSyncUpstreamError("Missing stores array in TikTok stores response");
  }
  const stores: TikTokStoreHealth[] = obj.stores.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TikTokSyncUpstreamError("Invalid TikTok store entry");
    }
    const row = entry as Record<string, unknown>;
    const storeKey = normalizeTikTokStore(row.store);
    if (!storeKey) {
      throw new TikTokSyncUpstreamError("Unknown TikTok store key in stores response");
    }
    const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : storeKey;
    const channelId = asNullableNumber(row.channelId);
    if (channelId === null) {
      throw new TikTokSyncUpstreamError("Missing channelId in TikTok store entry");
    }
    const tokRaw =
      row.token && typeof row.token === "object" && !Array.isArray(row.token)
        ? (row.token as Record<string, unknown>)
        : null;
    if (!tokRaw) {
      throw new TikTokSyncUpstreamError("Missing token object in TikTok store entry");
    }
    const countsRaw =
      row.counts && typeof row.counts === "object" && !Array.isArray(row.counts)
        ? (row.counts as Record<string, unknown>)
        : null;
    if (!countsRaw) {
      throw new TikTokSyncUpstreamError("Missing counts object in TikTok store entry");
    }
    const recentRaw = Array.isArray(row.recentOrders) ? row.recentOrders : [];
    const recentOrders: TikTokStoreRecentOrder[] = recentRaw
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
      .map((item) => ({
        tiktokOrderId: String(item.tiktokOrderId ?? ""),
        veeqoOrderId: typeof item.veeqoOrderId === "number" && Number.isFinite(item.veeqoOrderId)
          ? item.veeqoOrderId
          : null,
        state: typeof item.state === "string" ? item.state : null,
        at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : null,
        pushedTracking: Boolean(item.pushedTracking),
        pushedCarrier: typeof item.pushedCarrier === "string" ? item.pushedCarrier : null,
        watchdogAlertedAt:
          typeof item.watchdogAlertedAt === "string" || typeof item.watchdogAlertedAt === "number"
            ? item.watchdogAlertedAt
            : null,
      }))
      .filter((item) => Boolean(item.tiktokOrderId));

    return {
      store: storeKey,
      label,
      channelId,
      token: {
        present: Boolean(tokRaw.present),
        shopId: typeof tokRaw.shopId === "string" ? tokRaw.shopId : null,
        accessExpiresInHours:
          typeof tokRaw.accessExpiresInHours === "number" && Number.isFinite(tokRaw.accessExpiresInHours)
            ? tokRaw.accessExpiresInHours
            : null,
        refreshExpiresInDays:
          typeof tokRaw.refreshExpiresInDays === "number" && Number.isFinite(tokRaw.refreshExpiresInDays)
            ? tokRaw.refreshExpiresInDays
            : null,
        ...(typeof tokRaw.error === "string" ? { error: tokRaw.error } : {}),
      },
      counts: {
        created: asNonNegativeInt(countsRaw.created),
        pushed: asNonNegativeInt(countsRaw.pushed),
        awaitingTracking: asNonNegativeInt(countsRaw.awaitingTracking),
        holds: asNonNegativeInt(countsRaw.holds),
        rejected: asNonNegativeInt(countsRaw.rejected),
        cancelled: asNonNegativeInt(countsRaw.cancelled),
      },
      recentOrders,
    };
  });
  return { stores };
}

/**
 * Fetch zero-PII store token health and Veeqo sync counts for all connected
 * TikTok Shop stores (`salutem` + `sirius`) from `/nan-shipping/tiktok-stores`.
 */
export async function readTikTokStoresHealth(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<TikTokStoresHealthResponse> {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) {
    throw new TikTokSyncConfigError("TikTok Shop sync access is not configured");
  }
  const endpoint = bridgeEndpointUrl("/tiktok-stores");
  const fetchFn = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  } catch {
    throw new TikTokSyncUpstreamError("TikTok stores health bridge unreachable");
  }

  if (!response.ok) {
    throw new TikTokSyncUpstreamError(`TikTok stores health unavailable (HTTP ${response.status})`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new TikTokSyncUpstreamError("TikTok stores health returned invalid JSON");
  }

  return parseStoresHealthResponse(payload);
}

/**
 * Derive health severity and operator-facing alert strings for one TikTok store.
 */
export function classifyTikTokStoreHealth(
  store: TikTokStoreHealth,
): TikTokStoreHealthAssessment {
  const alerts: string[] = [];
  let severity: TikTokStoreHealthSeverity = "ok";

  const escalate = (next: TikTokStoreHealthSeverity) => {
    if (next === "error" || (next === "warn" && severity === "ok")) {
      severity = next;
    }
  };

  if (store.token.error) {
    escalate("error");
    alerts.push(`Token ${store.token.error}`);
  } else if (!store.token.present) {
    escalate("error");
    alerts.push("Token missing");
  } else {
    if (store.token.accessExpiresInHours !== null) {
      if (store.token.accessExpiresInHours <= 0) {
        escalate("error");
        alerts.push("Access token expired");
      } else if (store.token.accessExpiresInHours < 24) {
        escalate("warn");
        alerts.push(`Access token expires in ${store.token.accessExpiresInHours.toFixed(1)}h`);
      }
    }
    if (store.token.refreshExpiresInDays !== null) {
      if (store.token.refreshExpiresInDays <= 0) {
        escalate("error");
        alerts.push("Refresh token expired");
      } else if (store.token.refreshExpiresInDays < 7) {
        escalate("warn");
        alerts.push(`Refresh token expires in ${store.token.refreshExpiresInDays.toFixed(1)}d`);
      }
    }
  }

  if (store.counts.rejected > 0) {
    escalate("error");
    alerts.push(`${store.counts.rejected} rejected`);
  }
  if (store.counts.holds > 0) {
    escalate("warn");
    alerts.push(`${store.counts.holds} ${store.counts.holds === 1 ? "hold" : "holds"}`);
  }

  const watchdogAlertCount = store.recentOrders.filter(
    (o) => o.watchdogAlertedAt !== null && o.watchdogAlertedAt !== undefined,
  ).length;
  if (watchdogAlertCount > 0) {
    escalate("warn");
    alerts.push(`${watchdogAlertCount} watchdog ${watchdogAlertCount === 1 ? "alert" : "alerts"}`);
  }

  return { severity, alerts, watchdogAlertCount };
}

/**
 * Decide whether a TikTok order should be blocked from buying a new Veeqo label.
 * When `requireLive` is true (used right before a paid label POST), fails closed
 * unless live TikTok order status is confirmed as `AWAITING_SHIPMENT` with no tracking.
 */
export function tiktokBuyBlockReason(
  status: TikTokTrackingSyncStatus,
  options: { requireLive?: boolean } = {},
): string | null {
  if (status.state === "cancelled") {
    return "TikTok Shop order was cancelled — label not bought.";
  }
  if (status.pushPendingTracking) {
    return `TikTok Shop tracking push (${status.pushPendingTracking}) is pending confirmation — check TikTok Seller Center before buying another label.`;
  }
  if (status.pushedTracking) {
    return `TikTok Shop already has synced tracking (${status.pushedTracking}) — label not bought.`;
  }
  if (status.externalFulfillmentStatus) {
    return `TikTok Shop order is already ${status.externalFulfillmentStatus} — label not bought.`;
  }
  if (options.requireLive) {
    const liveStatus = (status.liveOrderStatus ?? "").trim().toUpperCase();
    if (!liveStatus) {
      return "Could not verify live TikTok Shop order status — label not bought.";
    }
    if (liveStatus !== "AWAITING_SHIPMENT") {
      return `TikTok Shop order status is ${liveStatus} (not AWAITING_SHIPMENT) — label not bought.`;
    }
    if (status.liveHasTracking !== false) {
      return "TikTok Shop order already has tracking (or tracking state could not be verified) — label not bought.";
    }
  }
  return null;
}

/**
 * Resolve the UI display state for a bought TikTok order.
 *
 * Precedence is strict: `pushPendingTracking` ALWAYS wins over `pushedTracking`
 * and `pushErrorCode` (including `pushErrorCode: "unknown"` after an ambiguous
 * POST) so the operator never loses the GET-only `Re-check` reconciliation action.
 */
export function resolveTikTokSyncDisplay(
  status: TikTokTrackingSyncStatus | null,
): TikTokSyncDisplayState {
  if (status?.pushPendingTracking) {
    const detail =
      status.pushErrorCode === "unknown"
        ? "TikTok Shop: push unconfirmed — re-check via GET"
        : "TikTok Shop: confirming push…";
    return {
      kind: "pending",
      label: detail,
      showRecheck: true,
      showPushNow: false,
    };
  }

  if (status?.pushedTracking) {
    const summary = [status.pushedCarrier, status.pushedTracking].filter(Boolean).join(" · ");
    return {
      kind: "synced",
      label: `TikTok Shop synced${summary ? ` (${summary})` : ""}`,
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.externalFulfillmentStatus) {
    return {
      kind: "external",
      label: `TikTok Shop: ${status.externalFulfillmentStatus}`,
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.multiPackageHold || status?.carrierMismatchHold || status?.pushErrorCode) {
    const reason = status.multiPackageHold
      ? "held (multi-package — review manually)"
      : status.carrierMismatchHold
        ? "held (carrier mismatch — review manually)"
        : `rejected (${status.pushErrorCode})`;
    return {
      kind: "hold_or_error",
      label: `TikTok Shop: ${reason}`,
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.outcome === "tiktok_cancelled" || status?.state === "cancelled") {
    return {
      kind: "cancelled",
      label: "TikTok Shop: order cancelled",
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.outcome === "unknown_provider") {
    return {
      kind: "hold_or_error",
      label: "TikTok Shop: unknown carrier — check manually",
      showRecheck: false,
      showPushNow: false,
    };
  }

  return {
    kind: "queued",
    label: "TikTok Shop: auto-sync queued (~2–4m)",
    showRecheck: false,
    showPushNow: true,
  };
}
