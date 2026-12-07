import {
  findStillFrozenLine,
  isDeferredShipDate,
  type StillFrozenLine,
  type StillFrozenOrderDetails,
} from "@/lib/still-frozen/order";

export interface ProcurementPackSize {
  size: number;
  label: string;
  ambiguous?: boolean;
}

export interface ProcurementStillFrozenInfo {
  shipDate: string | null;
  deferredShipDate: boolean;
  arrivalDate: string | null;
  arrivalDay: string | null;
  variantTitle: string;
}

const STILL_FROZEN_VEEQO_CHANNEL_ID = "1212612";
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function asString(raw: unknown): string {
  return typeof raw === "string" ? raw : "";
}

/**
 * Synchronous Still Frozen channel check on a raw Veeqo order object.
 * Mirrors the channel identity guard in `src/lib/still-frozen/order.ts` so
 * synchronous helpers (such as `placed.ts` notes-only Placed checks and
 * fail-closed sync `buildProcurementCards`) recognise Still Frozen orders
 * without affecting any other channel.
 */
export function isStillFrozenChannelOrder(rawVeeqoOrder: unknown): boolean {
  const raw = asRecord(rawVeeqoOrder);
  const channel = asRecord(raw.channel);
  const id = String(channel.id ?? raw.channel_id ?? "").trim();
  if (id === STILL_FROZEN_VEEQO_CHANNEL_ID) return true;
  const store = asString(channel.name).trim().toLowerCase().replace(/\s+/g, "");
  const typeCode = asString(channel.type_code).trim().toLowerCase();
  if (store !== "stillfrozen" || typeCode !== "shopify") return false;
  return true;
}

/**
 * True only when the order belongs to Still Frozen AND has no conflicting
 * non-1212612 channel ID (mirrors `order.ts` channel identity verification).
 */
export function hasValidStillFrozenChannelIdentity(
  rawVeeqoOrder: unknown,
): boolean {
  const raw = asRecord(rawVeeqoOrder);
  const channel = asRecord(raw.channel);
  const id = String(channel.id ?? raw.channel_id ?? "").trim();
  if (id === STILL_FROZEN_VEEQO_CHANNEL_ID) return true;
  const store = asString(channel.name).trim().toLowerCase().replace(/\s+/g, "");
  const typeCode = asString(channel.type_code).trim().toLowerCase();
  if (store !== "stillfrozen" || typeCode !== "shopify") return false;
  return !id;
}

export function extractVeeqoLineSku(rawVeeqoLine: unknown): string {
  const line = asRecord(rawVeeqoLine);
  const sellable = asRecord(line.sellable);
  return (
    asString(sellable.sku_code).trim() ||
    asString(sellable.sku).trim() ||
    asString(line.sku).trim()
  );
}

export function extractVeeqoLineProductType(rawVeeqoLine: unknown): string {
  const line = asRecord(rawVeeqoLine);
  const sellable = asRecord(line.sellable);
  const product = asRecord(sellable.product);
  return (
    asString(product.product_type).trim() ||
    asString(product.productType).trim() ||
    asString(sellable.product_type).trim() ||
    asString(line.product_type).trim()
  );
}

/** True for `SF-DLV-*` virtual cooler / delivery service SKUs (case-insensitive). */
export function isStillFrozenDeliveryCodeSku(
  sku: string | null | undefined,
): boolean {
  if (!sku) return false;
  return /^sf-dlv-/i.test(sku.trim());
}

/** True for Shopify `product_type === "SF delivery code"` (case-insensitive). */
export function isStillFrozenDeliveryProductType(
  productType: string | null | undefined,
): boolean {
  if (!productType) return false;
  return (
    productType.trim().replace(/\s+/g, " ").toLowerCase() === "sf delivery code"
  );
}

/**
 * Decide whether a line ON A STILL FROZEN ORDER is the virtual cooler /
 * delivery service code (`SF-DLV-*` SKU or `SF delivery code` product_type).
 *
 * Ordinary $0 / free promotional items do NOT match this predicate and stay
 * in Procurement. Callers MUST only invoke this for Still Frozen channel orders.
 */
export function isStillFrozenServiceLine(
  sfLine: StillFrozenLine | null | undefined,
  rawVeeqoLine?: unknown,
): boolean {
  if (sfLine) {
    if (isStillFrozenDeliveryCodeSku(sfLine.sku)) return true;
    if (isStillFrozenDeliveryProductType(sfLine.productType)) return true;
  }
  if (rawVeeqoLine !== undefined) {
    if (isStillFrozenDeliveryCodeSku(extractVeeqoLineSku(rawVeeqoLine))) {
      return true;
    }
    if (
      isStillFrozenDeliveryProductType(extractVeeqoLineProductType(rawVeeqoLine))
    ) {
      return true;
    }
  }
  return false;
}

const VARIANT_PACK_PATTERNS: ReadonlyArray<{
  regex: RegExp;
  nounLabel: string;
}> = [
  { regex: /\bmulti[\s\-]*pack[\s\-]+of[\s\-]+(\d+)\b/i, nounLabel: "Multipack of" },
  { regex: /\bcase[\s\-]+of[\s\-]+(\d+)\b/i, nounLabel: "Case of" },
  { regex: /\bpack[\s\-]+of[\s\-]+(\d+)\b/i, nounLabel: "Pack of" },
];

/**
 * Extract the physical unit multiplier from a Still Frozen Shopify `variantTitle`
 * (e.g. `"Multipack of 3"` → `{ size: 3, label: "Multipack of 3" }`).
 *
 * Returns `null` (= 1× multiplier) when `variantTitle` has no multipack/case/pack
 * multiplier or when `N === 1`. Never multiplies multiple tokens together, and
 * ignores per-package contents like `"6 ct"` or `"12 oz"`.
 */
export function parseStillFrozenVariantPack(
  variantTitle: string | null | undefined,
): ProcurementPackSize | null {
  if (!variantTitle) return null;
  const text = variantTitle.trim();
  if (!text) return null;

  for (const { regex, nounLabel } of VARIANT_PACK_PATTERNS) {
    const m = text.match(regex);
    if (m && m[1]) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n >= 2 && n <= 999) {
        return { size: n, label: `${nounLabel} ${n}` };
      }
      if (n === 1) return null;
    }
  }
  return null;
}

export interface PartitionedStillFrozenLine<TLine> {
  rawLine: TLine;
  lineItemId: string;
  sfLine: StillFrozenLine;
}

export type StillFrozenLinePartitionResult<TLine> =
  | {
      ok: true;
      procurable: Array<PartitionedStillFrozenLine<TLine>>;
      excludedServiceLineIds: Set<string>;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Match every Veeqo line item on a Still Frozen order against Shopify
 * `StillFrozenOrderDetails` and split procurable product lines from excluded
 * `SF-DLV-*` / `SF delivery code` lines.
 *
 * Fail-closed: if any Veeqo line item cannot be matched via `findStillFrozenLine`
 * (and is not an explicit `SF-DLV-*` service SKU), returns `{ ok: false }` so
 * callers never guess `Buy 1` on an unmatched multipack or mark an incomplete
 * order as `Placed`.
 */
export function partitionStillFrozenOrderLines<
  TLine extends { id?: string | number | null },
>(
  rawLines: ReadonlyArray<TLine>,
  details: StillFrozenOrderDetails,
): StillFrozenLinePartitionResult<TLine> {
  const procurable: Array<PartitionedStillFrozenLine<TLine>> = [];
  const excludedServiceLineIds = new Set<string>();

  for (const rawLine of rawLines) {
    const lineItemId = String(rawLine?.id ?? "").trim();
    if (!lineItemId) continue;

    const sfLine = findStillFrozenLine(details, rawLine);
    if (!sfLine) {
      if (isStillFrozenServiceLine(null, rawLine)) {
        excludedServiceLineIds.add(lineItemId);
        continue;
      }
      return {
        ok: false,
        error: `Still Frozen line ${lineItemId} could not be matched to Shopify order details.`,
      };
    }

    if (isStillFrozenServiceLine(sfLine, rawLine)) {
      excludedServiceLineIds.add(lineItemId);
      continue;
    }

    procurable.push({ rawLine, lineItemId, sfLine });
  }

  return { ok: true, procurable, excludedServiceLineIds };
}

export function buildProcurementStillFrozenInfo(
  details: StillFrozenOrderDetails,
  sfLine: StillFrozenLine,
  now?: Date,
): ProcurementStillFrozenInfo {
  return {
    shipDate: details.shipDate,
    deferredShipDate: isDeferredShipDate(details.shipDate, now),
    arrivalDate: details.arrivalDate,
    arrivalDay: details.arrivalDay,
    variantTitle: sfLine.variantTitle,
  };
}

/**
 * Total physical retail packages required for a Procurement card:
 *   `order quantity × pack multiplier` — applied ONCE.
 *
 * When `card.packSize !== undefined` (authoritative channel variant pack, such
 * as Still Frozen `Multipack of N`), `fallbackPack` (title regex / AI) is
 * ignored completely so a title that also mentions pack counts can never
 * multiply the quantity a second time.
 */
export function resolveTotalPhysicalUnits(
  card: {
    quantityOrdered: number;
    packSize?: ProcurementPackSize | null;
    totalPhysical?: number;
  },
  fallbackPack?: ProcurementPackSize | null,
): number {
  if (card.packSize !== undefined) {
    return card.quantityOrdered * (card.packSize?.size ?? 1);
  }
  if (typeof card.totalPhysical === "number" && Number.isFinite(card.totalPhysical)) {
    return card.totalPhysical;
  }
  return card.quantityOrdered * (fallbackPack?.size ?? 1);
}

/**
 * Physical units still needed on a Procurement card:
 *   - `0` when `bought`
 *   - `card.remaining` directly when `remain:N` (already stored in physical units, never multiplied again)
 *   - `resolveTotalPhysicalUnits(card, fallbackPack)` when untouched.
 */
export function resolveRemainingPhysicalUnits(
  card: {
    quantityOrdered: number;
    remaining: number;
    status: { kind: string; remaining?: number } | null;
    packSize?: ProcurementPackSize | null;
    totalPhysical?: number;
  },
  fallbackPack?: ProcurementPackSize | null,
): number {
  if (card.status?.kind === "bought") return 0;
  if (card.status?.kind === "remain") return card.remaining;
  return resolveTotalPhysicalUnits(card, fallbackPack);
}

const pacificYmd = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Parse a `shipBy` string into a Date safe for display and day comparisons.
 * Bare `YYYY-MM-DD` strings (Still Frozen `shipDate` / `arrivalDate`) are
 * anchored at 12:00 UTC so US timezones never shift `2026-12-09` back to Dec 8.
 */
export function parseProcurementShipByDate(
  iso: string | null | undefined,
): Date | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  const ymd = YMD_RE.exec(trimmed);
  if (ymd) {
    const d = new Date(
      Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 12, 0, 0),
    );
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function procurementShipBySortKey(
  iso: string | null | undefined,
): number {
  const d = parseProcurementShipByDate(iso);
  return d ? d.getTime() : Number.POSITIVE_INFINITY;
}

export type ProcurementShipByBucket =
  | "overdue"
  | "today"
  | "tomorrow"
  | "dayafter"
  | "later";

/**
 * Calendar-day bucket for Procurement filter chips.
 * - Bare `YYYY-MM-DD` dates (TikTok / Shopify / Still Frozen ship-by dates) are
 *   compared against today in `America/Los_Angeles`, matching the Shipping
 *   Dashboard (`todayPacific()` / `utcToPacificYMD`) so orders do not roll over
 *   to Overdue at Eastern midnight while still Today on `/shipping`.
 * - Full ISO timestamps keep the existing local-calendar day calculation used
 *   by all other channels.
 */
export function procurementShipByBucket(
  iso: string | null | undefined,
  now = new Date(),
): ProcurementShipByBucket | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  const ymd = YMD_RE.exec(trimmed);
  let diffDays: number;
  if (ymd) {
    const todayParts = YMD_RE.exec(pacificYmd.format(now));
    if (!todayParts) return null;
    const targetUtc = Date.UTC(
      Number(ymd[1]),
      Number(ymd[2]) - 1,
      Number(ymd[3]),
    );
    const todayUtc = Date.UTC(
      Number(todayParts[1]),
      Number(todayParts[2]) - 1,
      Number(todayParts[3]),
    );
    diffDays = Math.round((targetUtc - todayUtc) / 86_400_000);
  } else {
    const d = new Date(trimmed);
    if (Number.isNaN(d.getTime())) return null;
    diffDays = Math.floor(
      (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) -
        Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) /
        86_400_000,
    );
  }
  if (diffDays < 0) return "overdue";
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "tomorrow";
  if (diffDays === 2) return "dayafter";
  return "later";
}

export function formatStillFrozenCalendarDate(
  ymd: string | null | undefined,
): string | null {
  const d = parseProcurementShipByDate(ymd);
  if (!d) return null;
  return d.toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function formatStillFrozenShipSchedule(
  sf: Pick<ProcurementStillFrozenInfo, "shipDate" | "deferredShipDate"> | null | undefined,
): { badgeText: string; detailText: string; isDeferred: boolean } | null {
  if (!sf?.shipDate) return null;
  const human = formatStillFrozenCalendarDate(sf.shipDate);
  const datePart = human ? `${sf.shipDate} (${human})` : sf.shipDate;
  if (sf.deferredShipDate) {
    return {
      badgeText: `Deferred · Ship date ${sf.shipDate}`,
      detailText: `Deferred ship date: ${datePart} ET`,
      isDeferred: true,
    };
  }
  return {
    badgeText: `Ship date ${sf.shipDate}`,
    detailText: `Ship date: ${datePart} ET`,
    isDeferred: false,
  };
}

export function formatStillFrozenArrival(
  sf: Pick<ProcurementStillFrozenInfo, "arrivalDate" | "arrivalDay"> | null | undefined,
): string | null {
  if (!sf) return null;
  const day = sf.arrivalDay?.trim() || null;
  const date = sf.arrivalDate?.trim() || null;
  if (day && date) {
    return day.includes(date) ? day : `${day} (${date})`;
  }
  if (date) {
    const human = formatStillFrozenCalendarDate(date);
    return human ? `${human} (${date})` : date;
  }
  if (day) return day;
  return null;
}
