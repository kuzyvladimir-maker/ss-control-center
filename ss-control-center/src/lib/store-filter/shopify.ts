// SSCC store IDs for the two shop-scoped Shopify feeds. Marketplace store
// IDs continue to come from Store; the fulfilment client has no sales ledger.
export const shopifyStores = [
  { id: "still-frozen", name: "Still Frozen", channel: "Shopify", storeIndex: null, sellerId: null, active: true },
  { id: "nan-health", name: "NAN Health", channel: "Shopify", storeIndex: null, sellerId: null, active: true },
] as const;

export function includesStillFrozen(ids: string[] | null) {
  return ids === null || ids.includes("still-frozen");
}
