import { salesChannelKey } from "../sales/channel-identity";
import { shopifyStores } from "../store-filter/shopify";
import { resolveTikTokStoreFromVeeqoOrder, tiktokStoreConfig } from "../tiktok/stores";
import { buildVeeqoItemTitle } from "../veeqo/item-title";
import { resolveShipBy } from "../shipping/ship-by";

// The home page needs a count and eight rows. Keep at most eight candidates
// per store so changing the selection never requires another Veeqo walk.
const ROW_LIMIT = 8;
const marketplaces: Record<string, string> = { amazon: "Amazon", amazon_marketplace: "Amazon", walmart: "Walmart", shopify: "Shopify", ebay: "eBay", tiktok: "TikTok", etsy: "Etsy" };

type Store = { id: string; name: string; storeIndex: number | null };
export type OverviewOrder = {
  id: string | number;
  number?: string | number;
  channel_id?: number | string;
  channel?: { id?: number | string; name?: string; type_code?: string };
  channel_name?: string;
  dispatch_date?: string | null;
  due_date?: string | null;
  created_at?: string | null;
  status?: string;
  line_items?: Array<{ sellable?: { id?: number; sku_code?: string; sku?: string; product_id?: number; product?: { id?: number; title?: string; name?: string }; title?: string; product_title?: string; tags?: Array<{ name?: string }> } }>;
};

export interface FulfilmentRow {
  id: string;
  veeqoId: string;
  storeId: string;
  storeIndex: number | null;
  storeName: string;
  marketplace: string;
  productName?: string;
  productType: "Frozen" | "Chilled" | "Dry" | null;
  shipBy: string | null;
  status: string;
}

export interface FulfilmentOverview {
  counts: Record<string, number>;
  rows: FulfilmentRow[];
}

export function fulfilmentOverview(
  orders: OverviewOrder[],
  shipped: Set<string>,
  channelToStore: (channel: string) => Store | null,
  amazonShipBy?: ReadonlyMap<string, Date | null>,
): FulfilmentOverview {
  const counts: Record<string, number> = Object.create(null);
  const rows: FulfilmentRow[] = [];
  for (const order of orders) {
    const id = String(order.number ?? order.id);
    const kind = salesChannelKey(order.channel, order.channel_id);
    if (shipped.has(id) && kind !== "still-frozen" && kind !== "nan-health" && kind !== "tiktok") continue;
    const channel = order.channel?.name ?? order.channel_name ?? "";
    const tiktokStore = kind === "tiktok" ? resolveTikTokStoreFromVeeqoOrder(order) : null;
    const shopId = tiktokStore ? tiktokStoreConfig(tiktokStore).storeFilterId : kind;
    const shop = shopifyStores.find(s => s.id === shopId);
    const store = shop ?? (order.channel?.type_code?.toLowerCase() === "shopify" || kind === "tiktok" ? null : channelToStore(channel));
    const storeId = store?.id ?? "unknown";
    counts[storeId] = (counts[storeId] ?? 0) + 1;
    const item = order.line_items?.[0]?.sellable;
    const tags = item?.tags ?? [];


    const { shipBy } = resolveShipBy(order, kind, amazonShipBy?.get(id));
    rows.push({
      id, veeqoId: String(order.id), storeId, storeIndex: store?.storeIndex ?? null,
      storeName: store?.name ?? (channel || "Unknown"),
      marketplace: shop ? (shop.channel === "TikTok" ? "TikTok" : "Shopify") : kind && kind !== "other" ? marketplaces[kind] ?? kind : /walmart/i.test(channel) ? "Walmart" : /amazon/i.test(channel) ? "Amazon" : channel || "Unknown",
      productName: buildVeeqoItemTitle(item) || undefined,
      productType: tags.some(t => /frozen/i.test(t.name ?? "")) ? "Frozen" : tags.some(t => /dry/i.test(t.name ?? "")) ? "Dry" : null,
      shipBy,
      status: order.status === "shipped" ? "Shipped" : "Ready",
    });
  }

  const deadline = (row: FulfilmentRow) => Date.parse(row.shipBy ?? "") || Infinity;
  rows.sort((a, b) => deadline(a) - deadline(b));
  const shown = new Map<string, number>();
  return { counts, rows: rows.filter(row => {
    const n = shown.get(row.storeId) ?? 0;
    if (n >= ROW_LIMIT) return false;
    shown.set(row.storeId, n + 1);
    return true;
  }) };
}

export function selectFulfilment(overview: FulfilmentOverview, stores: string[] | null) {
  const wanted = stores && new Set(stores);
  const count = Object.entries(overview.counts).reduce(
    (sum, [id, n]) => sum + (!wanted || wanted.has(id) ? n : 0), 0,
  );
  const rows = (wanted ? overview.rows.filter(row => wanted.has(row.storeId)) : overview.rows).slice(0, ROW_LIMIT);
  return { count, rows };
}
