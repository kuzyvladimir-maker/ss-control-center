/**
 * Packaging supplies need tracker for the Procurement module.
 *
 * Five canonical cold-chain packaging SKUs (sizes match src/lib/shipping/box-presets.ts):
 *   - XS: Green insulated bags bought at Publix (11×6×8)
 *   - S, M, L, XL: Styrofoam insulated shipping coolers
 *
 * State is persisted as JSON in `Setting` (`procurement.packaging_needs.v1`) with
 * monotonic store-level and item-level `revision` counters so out-of-order client
 * responses never overwrite newer saves and stale devices receive HTTP 409 instead
 * of silently clobbering another device's update.
 */

export const PACKAGING_CODES = ["XS", "S", "M", "L", "XL"] as const;
export type PackagingCode = (typeof PACKAGING_CODES)[number];

export interface PackagingSupplyMeta {
  code: PackagingCode;
  kind: "bag" | "cooler";
  /** Compact strip subtitle (e.g. "Publix bag" / "Foam cooler"). */
  shortLabel: string;
  /** Full card title displayed in the active buy list. */
  title: string;
  /** Primary sourcing hint shown as a store chip. */
  storeLabel: string;
  /** Nominal outer dimensions matching box-presets.ts. */
  dimensions: string;
}

export const PACKAGING_SUPPLY_CATALOG: readonly PackagingSupplyMeta[] = [
  {
    code: "XS",
    kind: "bag",
    shortLabel: "Publix bag",
    title: "Green Insulated Bag (XS)",
    storeLabel: "Publix",
    dimensions: "11×6×8",
  },
  {
    code: "S",
    kind: "cooler",
    shortLabel: "Foam cooler",
    title: "Styrofoam Cooler — S",
    storeLabel: "Foam cooler",
    dimensions: "12×12×10",
  },
  {
    code: "M",
    kind: "cooler",
    shortLabel: "Foam cooler",
    title: "Styrofoam Cooler — M",
    storeLabel: "Foam cooler",
    dimensions: "13×13×15",
  },
  {
    code: "L",
    kind: "cooler",
    shortLabel: "Foam cooler",
    title: "Styrofoam Cooler — L",
    storeLabel: "Foam cooler",
    dimensions: "18×13×14",
  },
  {
    code: "XL",
    kind: "cooler",
    shortLabel: "Foam cooler",
    title: "Styrofoam Cooler — XL",
    storeLabel: "Foam cooler",
    dimensions: "24×13×16",
  },
] as const;

export const PACKAGING_SETTING_KEY = "procurement.packaging_needs.v1";
export const MAX_PACKAGING_QTY = 9999;

export interface PackagingNeedState {
  /** Target quantity requested when this buy need was created/updated. */
  requested: number;
  /** Remaining pieces still left to buy (0 = nothing needed). */
  remaining: number;
  /** Monotonic per-item revision for optimistic concurrency checks. */
  revision: number;
  /** ISO timestamp of the last update, or null if untouched. */
  updatedAt: string | null;
}

export type PackagingNeedsMap = Record<PackagingCode, PackagingNeedState>;

export interface PackagingNeedsStore {
  /** Monotonic document revision — increments on every write to any item. */
  revision: number;
  items: PackagingNeedsMap;
}

export type PackagingAction =
  | { code: PackagingCode; action: "set"; qty: number; expectedItemRevision?: number }
  | { code: PackagingCode; action: "bought_all"; expectedItemRevision?: number }
  | { code: PackagingCode; action: "bought_some"; remaining: number; expectedItemRevision?: number }
  | {
      code: PackagingCode;
      action: "restore";
      requested: number;
      remaining: number;
      expectedItemRevision?: number;
    };

export function isPackagingCode(raw: unknown): raw is PackagingCode {
  return (
    typeof raw === "string" &&
    (PACKAGING_CODES as readonly string[]).includes(raw)
  );
}

export function emptyPackagingNeeds(): PackagingNeedsMap {
  return {
    XS: { requested: 0, remaining: 0, revision: 0, updatedAt: null },
    S: { requested: 0, remaining: 0, revision: 0, updatedAt: null },
    M: { requested: 0, remaining: 0, revision: 0, updatedAt: null },
    L: { requested: 0, remaining: 0, revision: 0, updatedAt: null },
    XL: { requested: 0, remaining: 0, revision: 0, updatedAt: null },
  };
}

export function emptyPackagingStore(): PackagingNeedsStore {
  return { revision: 0, items: emptyPackagingNeeds() };
}

function clampSafeInt(raw: unknown, max: number = MAX_PACKAGING_QTY): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  const n = Math.floor(raw);
  if (n < 0) return 0;
  return Math.min(n, max);
}

/** Strict whole-number text parser (rejects scientific notation like "1e2", decimals, or trailing chars). */
export function parseWholeQtyInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_PACKAGING_QTY) return null;
  return n;
}

/** Parse persisted JSON from `Setting.value`; malformed payloads degrade safely to zeros. */
export function parsePackagingStore(raw: string | null | undefined): PackagingNeedsStore {
  const base = emptyPackagingStore();
  if (!raw || typeof raw !== "string") return base;
  try {
    const parsed = JSON.parse(raw) as {
      revision?: unknown;
      items?: Record<string, unknown>;
    } | null;
    if (!parsed || typeof parsed !== "object") return base;
    base.revision = clampSafeInt(parsed.revision, Number.MAX_SAFE_INTEGER);
    const items = parsed.items;
    if (!items || typeof items !== "object") return base;
    for (const code of PACKAGING_CODES) {
      const entry = items[code];
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const remaining = clampSafeInt(rec.remaining);
      const requested = remaining === 0 ? 0 : Math.max(remaining, clampSafeInt(rec.requested));
      const revision = clampSafeInt(rec.revision, Number.MAX_SAFE_INTEGER);
      const updatedAt =
        typeof rec.updatedAt === "string" && rec.updatedAt.trim()
          ? rec.updatedAt.trim()
          : null;
      base.items[code] = { requested, remaining, revision, updatedAt };
    }
  } catch {
    return base;
  }
  return base;
}

export function serializePackagingStore(store: PackagingNeedsStore): string {
  return JSON.stringify({
    version: 1,
    revision: store.revision,
    items: store.items,
  });
}

function parseStrictInt(raw: unknown, max: number = MAX_PACKAGING_QTY): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null;
  if (raw < 0 || raw > max) return null;
  return raw;
}

export function validatePackagingAction(
  body: unknown,
): { ok: true; action: PackagingAction } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  if (!isPackagingCode(rec.code)) {
    return { ok: false, error: "Invalid packaging size code (expected XS, S, M, L, or XL)" };
  }
  const code = rec.code;
  const kind = rec.action;

  let expectedItemRevision: number | undefined;
  if (rec.expectedItemRevision !== undefined) {
    const rev = parseStrictInt(rec.expectedItemRevision, Number.MAX_SAFE_INTEGER);
    if (rev === null) {
      return { ok: false, error: "Invalid expectedItemRevision" };
    }
    expectedItemRevision = rev;
  }

  if (kind === "set") {
    const qty = parseStrictInt(rec.qty);
    if (qty === null) {
      return { ok: false, error: `Quantity must be an integer between 0 and ${MAX_PACKAGING_QTY}` };
    }
    return { ok: true, action: { code, action: "set", qty, expectedItemRevision } };
  }

  if (kind === "bought_all") {
    return { ok: true, action: { code, action: "bought_all", expectedItemRevision } };
  }

  if (kind === "bought_some") {
    const remaining = parseStrictInt(rec.remaining);
    if (remaining === null || remaining < 1) {
      return {
        ok: false,
        error: `Remaining quantity must be an integer between 1 and ${MAX_PACKAGING_QTY}`,
      };
    }
    return { ok: true, action: { code, action: "bought_some", remaining, expectedItemRevision } };
  }

  if (kind === "restore") {
    const remaining = parseStrictInt(rec.remaining);
    const requested = parseStrictInt(rec.requested);
    if (remaining === null || requested === null) {
      return { ok: false, error: "Invalid restore quantities" };
    }
    return {
      ok: true,
      action: {
        code,
        action: "restore",
        requested: remaining === 0 ? 0 : Math.max(requested, remaining),
        remaining,
        expectedItemRevision,
      },
    };
  }

  return { ok: false, error: "Unsupported packaging action" };
}

export type ApplyPackagingResult =
  | { ok: true; store: PackagingNeedsStore; item: PackagingNeedState }
  | { ok: false; conflict: true; store: PackagingNeedsStore; error: string }
  | { ok: false; conflict?: false; error: string };

export function applyPackagingAction(
  current: PackagingNeedsStore,
  action: PackagingAction,
  nowIso: string = new Date().toISOString(),
): ApplyPackagingResult {
  const prev = current.items[action.code];
  if (
    action.expectedItemRevision !== undefined &&
    prev.revision !== action.expectedItemRevision
  ) {
    return {
      ok: false,
      conflict: true,
      store: current,
      error: "This packaging item was updated on another screen — refreshed to the latest count.",
    };
  }

  const nextItems: PackagingNeedsMap = {
    XS: { ...current.items.XS },
    S: { ...current.items.S },
    M: { ...current.items.M },
    L: { ...current.items.L },
    XL: { ...current.items.XL },
  };
  const nextItemRev = prev.revision + 1;
  const nextStoreRev = current.revision + 1;

  if (action.action === "set") {
    const updated: PackagingNeedState = {
      requested: action.qty,
      remaining: action.qty,
      revision: nextItemRev,
      updatedAt: nowIso,
    };
    nextItems[action.code] = updated;
    return { ok: true, store: { revision: nextStoreRev, items: nextItems }, item: updated };
  }

  if (action.action === "bought_all") {
    const updated: PackagingNeedState = {
      requested: 0,
      remaining: 0,
      revision: nextItemRev,
      updatedAt: nowIso,
    };
    nextItems[action.code] = updated;
    return { ok: true, store: { revision: nextStoreRev, items: nextItems }, item: updated };
  }

  if (action.action === "bought_some") {
    const currentTotal = Math.max(prev.requested, prev.remaining);
    if (prev.remaining <= 0) {
      return { ok: false, error: "No active packaging need to partially mark bought" };
    }
    if (action.remaining >= currentTotal) {
      return {
        ok: false,
        error: `Remaining (${action.remaining}) must be less than total needed (${currentTotal})`,
      };
    }
    const updated: PackagingNeedState = {
      requested: currentTotal,
      remaining: action.remaining,
      revision: nextItemRev,
      updatedAt: nowIso,
    };
    nextItems[action.code] = updated;
    return { ok: true, store: { revision: nextStoreRev, items: nextItems }, item: updated };
  }

  // restore (Undo)
  const updated: PackagingNeedState = {
    requested: action.remaining === 0 ? 0 : Math.max(action.requested, action.remaining),
    remaining: action.remaining,
    revision: nextItemRev,
    updatedAt: nowIso,
  };
  nextItems[action.code] = updated;
  return { ok: true, store: { revision: nextStoreRev, items: nextItems }, item: updated };
}
