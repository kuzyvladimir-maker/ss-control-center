/**
 * Canonical registry of connected TikTok Shop stores in SS Command Center.
 *
 * Mirrors `resolve_store_config()` on OpenClawHelper (`nan-shipping-bridge`).
 * Kept dependency-free so server routes, Veeqo normalizers, client components,
 * and `node --test` suites can all import it directly.
 */

export type TikTokStoreKey = "salutem" | "sirius";
export type TikTokSalesStoreFilter = TikTokStoreKey | "all";

export interface TikTokStoreConfig {
  readonly key: TikTokStoreKey;
  /** ID used in the global store filter (`src/lib/store-filter/shopify.ts`). */
  readonly storeFilterId: string;
  /** Full human label (matches bridge / analytics store breakdown). */
  readonly label: string;
  /** Concise store name for order cards and fulfilment overview. */
  readonly shortName: string;
  /** Veeqo `custom_integration` channel ID. */
  readonly veeqoChannelId: number;
  /** Veeqo warehouse ID when dedicated. */
  readonly warehouseId?: number;
}

/** Legacy alias for the primary TikTok Shop (Salutem Vita) Veeqo channel ID. */
export const TIKTOK_VEEQO_CHANNEL_ID = 1013701;
export const TIKTOK_SIRIUS_VEEQO_CHANNEL_ID = 1297659;

export const TIKTOK_STORES: readonly TikTokStoreConfig[] = [
  {
    key: "salutem",
    storeFilterId: "tiktok",
    label: "TikTok Shop (Salutem Vita)",
    shortName: "TikTok Shop",
    veeqoChannelId: TIKTOK_VEEQO_CHANNEL_ID,
  },
  {
    key: "sirius",
    storeFilterId: "tiktok-sirius",
    label: "Sirius TikTok (Starfit-fl)",
    shortName: "Sirius TikTok (Starfit-fl)",
    veeqoChannelId: TIKTOK_SIRIUS_VEEQO_CHANNEL_ID,
    warehouseId: 323428,
  },
] as const;

const STORE_BY_KEY: Readonly<Record<TikTokStoreKey, TikTokStoreConfig>> = {
  salutem: TIKTOK_STORES[0],
  sirius: TIKTOK_STORES[1],
};

const STORE_BY_CHANNEL_ID = new Map<number, TikTokStoreConfig>(
  TIKTOK_STORES.map((s) => [s.veeqoChannelId, s]),
);

export function normalizeTikTokStore(raw: unknown): TikTokStoreKey | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "salutem" || cleaned === "sirius") return cleaned;
  return null;
}

export function normalizeTikTokSalesStoreFilter(
  raw: unknown,
): TikTokSalesStoreFilter | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "salutem" || cleaned === "sirius" || cleaned === "all") {
    return cleaned;
  }
  return null;
}

export function tiktokStoreConfig(key: TikTokStoreKey): TikTokStoreConfig {
  return STORE_BY_KEY[key];
}

export function tiktokStoreByChannelId(
  channelId: number | string | null | undefined,
): TikTokStoreConfig | null {
  if (channelId === null || channelId === undefined || channelId === "") {
    return null;
  }
  const n = Number(channelId);
  if (!Number.isFinite(n)) return null;
  return STORE_BY_CHANNEL_ID.get(n) ?? null;
}

export function tiktokStoreLabel(key: TikTokStoreKey): string {
  return STORE_BY_KEY[key].label;
}

export interface VeeqoOrderLikeForTikTok {
  channel_id?: number | string | null;
  channel_name?: string | null;
  channel?: {
    id?: number | string | null;
    name?: string | null;
    type_code?: string | null;
    tiktok_store?: string | null;
  } | null;
}

/**
 * Resolve which TikTok Shop store a Veeqo order belongs to, or `null` if the
 * order is not a TikTok Shop order.
 */
export function resolveTikTokStoreFromVeeqoOrder(
  order: VeeqoOrderLikeForTikTok | null | undefined,
): TikTokStoreKey | null {
  if (!order) return null;
  const ch = order.channel;
  const byId = tiktokStoreByChannelId(ch?.id ?? order.channel_id);
  if (byId) return byId.key;

  const explicit = normalizeTikTokStore(ch?.tiktok_store);
  if (explicit) return explicit;

  const name = String(ch?.name ?? order.channel_name ?? "");
  const typeCode = String(ch?.type_code ?? "");
  const isTikTok = /tiktok/i.test(name) || /tiktok/i.test(typeCode);
  if (!isTikTok) return null;

  if (/sirius|starfit/i.test(name)) return "sirius";
  return "salutem";
}

/**
 * Resolve a TikTok store key from UI/API metadata strings (channel name, store
 * ID, or explicit key). Defaults to `"salutem"` for legacy callers that do not
 * carry store metadata.
 */
export function resolveTikTokStoreFromStrings(info: {
  tiktokStore?: unknown;
  storeId?: string | null;
  storeName?: string | null;
  channelName?: string | null;
  channelId?: number | string | null;
}): TikTokStoreKey {
  const explicit = normalizeTikTokStore(info.tiktokStore);
  if (explicit) return explicit;

  const byId = tiktokStoreByChannelId(info.channelId);
  if (byId) return byId.key;

  if (info.storeId === "tiktok-sirius") return "sirius";
  if (info.storeId === "tiktok") return "salutem";

  const combined = `${info.storeName ?? ""} ${info.channelName ?? ""}`;
  if (/sirius|starfit/i.test(combined)) return "sirius";
  return "salutem";
}
