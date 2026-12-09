/**
 * Zero-PII client for the server-side Still Frozen Shopify fulfillment sync
 * bridge (`/nan-shipping/still-frozen-sync-tracking` and
 * `/nan-shipping/still-frozen-sync-health`).
 */

const ORDER_NUMBER_RE = /^#?\d{1,20}$/;
const DEFAULT_BRIDGE_BASE_URL = "https://mcp.salutem.solutions/nan-shipping";

export const STILL_FROZEN_SHOPIFY_CHANNEL_ID = 1212612;
export const STILL_FROZEN_DIRECT_CHANNEL_ID = 1281567;

export function isStillFrozenVeeqoOrder(order: {
  channel?: { id?: number | string | null; name?: string | null; type_code?: string | null } | null;
  channel_id?: number | string | null;
} | null | undefined): boolean {
  if (!order) return false;
  const id = Number(order.channel?.id ?? order.channel_id ?? NaN);
  if (id === STILL_FROZEN_SHOPIFY_CHANNEL_ID || id === STILL_FROZEN_DIRECT_CHANNEL_ID) {
    return true;
  }
  const name = String(order.channel?.name ?? "").trim().toLowerCase().replace(/\s+/g, "");
  return name === "stillfrozen" || name === "stillfrozendirect";
}

export interface StillFrozenTrackingSyncStatus {
  orderNumber: string;
  outcome: string;
  state: string | null;
  channelId: number | null;
  veeqoOrderId: number | null;
  pushedTracking: string | null;
  pushedCarrier: string | null;
  pushedAt: string | number | null;
  fulfillmentId: string | null;
  pushPendingTracking: string | null;
  pushErrorCode: string | null;
  multiPackageHold: boolean;
  foreignFulfillmentHold: boolean;
  shopifyFulfillmentStatus: string | null;
  shopifyTracking: string | null;
  shopifyCarrier: string | null;
  cancelled: boolean;
  permissionBlocked: boolean;
}

export interface StillFrozenSyncHealth {
  ok: boolean;
  updatedAt: string | null;
  permissionBlocked: boolean;
  blockedReason: string | null;
  pendingOrders: string[];
  failedOrders: string[];
  staleUnfulfilledOrders: string[];
}

export type StillFrozenSyncDisplayState =
  | { kind: "pending"; label: string; showRecheck: true; showPushNow: false }
  | { kind: "synced"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "external"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "permission_blocked"; label: string; showRecheck: false; showPushNow: true }
  | { kind: "hold_or_error"; label: string; showRecheck: false; showPushNow: boolean }
  | { kind: "cancelled"; label: string; showRecheck: false; showPushNow: false }
  | { kind: "queued"; label: string; showRecheck: false; showPushNow: boolean };

export class StillFrozenSyncInputError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "StillFrozenSyncInputError";
  }
}

export class StillFrozenSyncConfigError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "StillFrozenSyncConfigError";
  }
}

export class StillFrozenSyncUpstreamError extends Error {
  readonly status = 502;
  constructor(message: string) {
    super(message);
    this.name = "StillFrozenSyncUpstreamError";
  }
}

/** Normalize `#1007` or `1007` into `#1007`. */
export function normalizeStillFrozenOrderNumber(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  if (!ORDER_NUMBER_RE.test(cleaned)) return null;
  return "#" + cleaned.replace(/^#/, "");
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new StillFrozenSyncUpstreamError("Invalid Still Frozen sync string field");
  }
  return value;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new StillFrozenSyncUpstreamError("Invalid Still Frozen sync numeric field");
  }
  return value;
}

function asNullableStringOrNumber(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new StillFrozenSyncUpstreamError("Invalid Still Frozen sync timestamp field");
}

function asBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new StillFrozenSyncUpstreamError("Invalid Still Frozen sync boolean field");
  }
  return value;
}

function parseBridgeResponse(
  raw: unknown,
  expectedOrderNumber: string,
): StillFrozenTrackingSyncStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new StillFrozenSyncUpstreamError("Invalid Still Frozen sync response");
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.orderNumber !== expectedOrderNumber ||
    typeof obj.outcome !== "string" ||
    !obj.outcome
  ) {
    throw new StillFrozenSyncUpstreamError("Mismatched Still Frozen sync response");
  }
  return {
    orderNumber: expectedOrderNumber,
    outcome: obj.outcome,
    state: asNullableString(obj.state),
    channelId: asNullableNumber(obj.channelId),
    veeqoOrderId: asNullableNumber(obj.veeqoOrderId),
    pushedTracking: asNullableString(obj.pushedTracking),
    pushedCarrier: asNullableString(obj.pushedCarrier),
    pushedAt: asNullableStringOrNumber(obj.pushedAt),
    fulfillmentId: asNullableString(obj.fulfillmentId),
    pushPendingTracking: asNullableString(obj.pushPendingTracking),
    pushErrorCode: asNullableString(obj.pushErrorCode),
    multiPackageHold: asBoolean(obj.multiPackageHold),
    foreignFulfillmentHold: asBoolean(obj.foreignFulfillmentHold),
    shopifyFulfillmentStatus: asNullableString(obj.shopifyFulfillmentStatus),
    shopifyTracking: asNullableString(obj.shopifyTracking),
    shopifyCarrier: asNullableString(obj.shopifyCarrier),
    cancelled: asBoolean(obj.cancelled),
    permissionBlocked: asBoolean(obj.permissionBlocked),
  };
}

function bridgeEndpointUrl(pathSuffix: string): string {
  const rawBase = (process.env.NAN_BRIDGE_URL || DEFAULT_BRIDGE_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new StillFrozenSyncConfigError("Invalid Still Frozen sync bridge URL");
  }
  if (parsed.protocol !== "https:") {
    throw new StillFrozenSyncConfigError("Still Frozen sync bridge must use HTTPS");
  }
  return `${rawBase}${pathSuffix}`;
}

export async function syncStillFrozenTracking(
  orderNumber: string,
  options: {
    push?: boolean;
    ignoreGrace?: boolean;
    verifyLive?: boolean;
    reconcileOnly?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<StillFrozenTrackingSyncStatus> {
  const normalized = normalizeStillFrozenOrderNumber(orderNumber);
  if (!normalized) {
    throw new StillFrozenSyncInputError("Invalid Still Frozen order number");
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
    throw new StillFrozenSyncInputError(
      "push, ignoreGrace, verifyLive, and reconcileOnly must be booleans",
    );
  }
  if (ignoreGrace && !push) {
    throw new StillFrozenSyncInputError("ignoreGrace requires push=true");
  }
  if (reconcileOnly && (push || ignoreGrace || verifyLive)) {
    throw new StillFrozenSyncInputError(
      "reconcileOnly cannot be combined with push, ignoreGrace, or verifyLive",
    );
  }

  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) {
    throw new StillFrozenSyncConfigError("Still Frozen sync access is not configured");
  }

  const endpoint = bridgeEndpointUrl("/still-frozen-sync-tracking");
  const fetchFn = options.fetchImpl ?? fetch;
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
      body: JSON.stringify({
        orderNumber: normalized,
        push,
        ignoreGrace,
        verifyLive,
        reconcileOnly,
      }),
    });
  } catch {
    throw new StillFrozenSyncUpstreamError("Still Frozen tracking sync bridge unreachable");
  }

  if (!response.ok) {
    throw new StillFrozenSyncUpstreamError(
      `Still Frozen tracking sync unavailable (HTTP ${response.status})`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new StillFrozenSyncUpstreamError("Still Frozen tracking sync returned invalid JSON");
  }

  return parseBridgeResponse(payload, normalized);
}

export async function readStillFrozenSyncHealth(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<StillFrozenSyncHealth | null> {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) return null;
  const endpoint = bridgeEndpointUrl("/still-frozen-sync-health");
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    if (!response.ok) return null;
    const raw = (await response.json()) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return {
      ok: Boolean(raw.ok),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      permissionBlocked: Boolean(raw.permissionBlocked),
      blockedReason: typeof raw.blockedReason === "string" ? raw.blockedReason : null,
      pendingOrders: Array.isArray(raw.pendingOrders)
        ? raw.pendingOrders.filter((v): v is string => typeof v === "string")
        : [],
      failedOrders: Array.isArray(raw.failedOrders)
        ? raw.failedOrders.filter((v): v is string => typeof v === "string")
        : [],
      staleUnfulfilledOrders: Array.isArray(raw.staleUnfulfilledOrders)
        ? raw.staleUnfulfilledOrders.filter((v): v is string => typeof v === "string")
        : [],
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the UI display state for a bought Still Frozen order.
 *
 * Precedence is strict: `pushPendingTracking` ALWAYS wins over `pushedTracking`
 * and `pushErrorCode` so the operator never loses the GET-only `Re-check` action.
 */
export function resolveStillFrozenSyncDisplay(
  status: StillFrozenTrackingSyncStatus | null,
): StillFrozenSyncDisplayState {
  if (status?.pushPendingTracking) {
    const detail =
      status.pushErrorCode === "unknown"
        ? "Shopify: push unconfirmed — re-check via GET"
        : "Shopify: confirming fulfillment…";
    return {
      kind: "pending",
      label: detail,
      showRecheck: true,
      showPushNow: false,
    };
  }

  if (status?.pushedTracking) {
    const carrierPart = status.pushedCarrier ? `${status.pushedCarrier} · ` : "";
    return {
      kind: "synced",
      label: `Shopify synced (${carrierPart}${status.pushedTracking})`,
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.shopifyTracking) {
    const carrierPart = status.shopifyCarrier ? `${status.shopifyCarrier} · ` : "";
    return {
      kind: "external",
      label: `Shopify fulfilled (${carrierPart}${status.shopifyTracking})`,
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (
    status?.outcome === "external_fulfilled" ||
    (status?.shopifyFulfillmentStatus ?? "").toUpperCase() === "FULFILLED"
  ) {
    return {
      kind: "external",
      label: "Shopify fulfilled",
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.cancelled || status?.state === "cancelled" || status?.outcome === "shopify_cancelled") {
    return {
      kind: "cancelled",
      label: "Shopify order cancelled/refunded",
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.permissionBlocked || status?.outcome === "permission_blocked") {
    return {
      kind: "permission_blocked",
      label: "Shopify sync blocked (missing fulfillment scope)",
      showRecheck: false,
      showPushNow: true,
    };
  }

  if (status?.multiPackageHold) {
    return {
      kind: "hold_or_error",
      label: "Shopify sync held: multiple packages — check manually",
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.foreignFulfillmentHold) {
    return {
      kind: "hold_or_error",
      label: "Shopify already has an external fulfillment — check manually",
      showRecheck: false,
      showPushNow: false,
    };
  }

  if (status?.pushErrorCode) {
    return {
      kind: "hold_or_error",
      label: `Shopify sync error (${status.pushErrorCode})`,
      showRecheck: false,
      showPushNow: true,
    };
  }

  if (status?.outcome === "not_shipped" || status?.outcome === "no_veeqo_order") {
    return {
      kind: "queued",
      label: "Shopify: waiting for Veeqo shipment…",
      showRecheck: false,
      showPushNow: true,
    };
  }

  return {
    kind: "queued",
    label: "Shopify auto-sync queued",
    showRecheck: false,
    showPushNow: true,
  };
}
