// Channel IDs from the SSCC Veeqo account. A Shopify order number is only
// unique within its store and must never be used to identify the brand.
const shopifyChannels: Readonly<Record<string, string>> = {
  "1212612": "still-frozen",
  "775090": "nan-health",
};

export function salesChannelKey(
  channel: { id?: unknown; type_code?: unknown; name?: unknown } | null | undefined,
  fallbackId?: unknown,
): string {
  const type = String(channel?.type_code ?? "").trim().toLowerCase();
  const id = String(channel?.id ?? fallbackId ?? "").trim();
  if (type && type !== "shopify") return type;
  return Object.hasOwn(shopifyChannels, id) ? shopifyChannels[id] : type || "other";
}
