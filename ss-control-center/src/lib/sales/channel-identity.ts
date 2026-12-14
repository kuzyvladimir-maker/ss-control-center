// Channel IDs from the SSCC Veeqo account. A store order number is only
// unique within its store and must never be used to identify the brand.
const verifiedChannels: Readonly<Record<string, string>> = {
  "1212612": "still-frozen",
  "775090": "nan-health",
  "1013701": "tiktok",
  "1297659": "tiktok",
};

export function salesChannelKey(
  channel: { id?: unknown; type_code?: unknown; name?: unknown } | null | undefined,
  fallbackId?: unknown,
): string {
  const type = String(channel?.type_code ?? "").trim().toLowerCase();
  const name = String(channel?.name ?? "").trim().toLowerCase();
  const id = String(channel?.id ?? fallbackId ?? "").trim();
  if (Object.hasOwn(verifiedChannels, id)) return verifiedChannels[id];
  if (type.includes("tiktok") || name.includes("tiktok")) return "tiktok";
  if (type && type !== "shopify") return type;
  return type || "other";
}
