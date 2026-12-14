import type { TikTokSalesStoreFilter } from "../tiktok/stores";

// SSCC store IDs for the shop-scoped non-Prisma feeds (Shopify + TikTok Shop).
// Amazon/Walmart store IDs continue to come from Prisma `Store`; the fulfilment
// client (`nan-health`) has no company sales ledger.
export const shopifyStores = [
  { id: "still-frozen", name: "Still Frozen", channel: "Shopify", storeIndex: null, sellerId: null, active: true },
  { id: "tiktok", name: "TikTok Shop", channel: "TikTok", storeIndex: null, sellerId: null, active: true },
  { id: "tiktok-sirius", name: "Sirius TikTok (Starfit-fl)", channel: "TikTok", storeIndex: null, sellerId: null, active: true },
  { id: "nan-health", name: "NAN Health", channel: "Shopify", storeIndex: null, sellerId: null, active: true },
] as const;

export function includesStillFrozen(ids: string[] | null) {
  return ids === null || ids.includes("still-frozen");
}

export function selectedTikTokStore(ids: string[] | null): TikTokSalesStoreFilter | null {
  if (ids === null) return "all";
  const hasSalutem = ids.includes("tiktok");
  const hasSirius = ids.includes("tiktok-sirius");
  if (hasSalutem && hasSirius) return "all";
  if (hasSalutem) return "salutem";
  if (hasSirius) return "sirius";
  return null;
}

export function includesTikTok(ids: string[] | null) {
  return selectedTikTokStore(ids) !== null;
}
