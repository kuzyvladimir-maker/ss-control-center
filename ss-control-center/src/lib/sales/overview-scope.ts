import { prisma } from "@/lib/prisma";
import type { TikTokSalesStoreFilter } from "../tiktok/stores";

interface StoreRow {
  channel: string;
  storeIndex: number | null;
}

export function overviewScope(params: URLSearchParams, stores: StoreRow[] = []) {
  const rawChannels = params.get("channels") ?? params.get("channel") ?? "all";
  const channels = new Set(rawChannels.toLowerCase().split(",").map(c => c.trim()).filter(Boolean));
  const allChannels = !channels.size || channels.has("all");
  const rawStores = params.get("storeIds");
  const ids = new Set(rawStores?.split(",").map(id => id.trim()).filter(Boolean));
  const allowed = (key: string) => allChannels || channels.has(key);
  const indexes = stores.filter(s => s.channel === "Amazon" && s.storeIndex !== null).map(s => s.storeIndex!);
  const legacyIndex = params.get("storeIndex");
  const amazonIndexes = rawStores === null ? (legacyIndex ? [Number(legacyIndex)] : null)
    : indexes.filter(i => !legacyIndex || i === Number(legacyIndex));
  const nan = (channels.size === 1 && channels.has("nan-health") || allChannels && ids.size === 1 && ids.has("nan-health"))
    && (rawStores === null || ids.has("nan-health"));
  const wantAmazon = !nan && allowed("amazon") && (amazonIndexes === null || amazonIndexes.length > 0);
  const wantWalmart = !nan && allowed("walmart") && (rawStores === null || stores.some(s => s.channel === "Walmart"));
  const wantFrozen = !nan && allowed("still-frozen") && (rawStores === null || ids.has("still-frozen"));
  const hasTikTokSalutem = ids.has("tiktok");
  const hasTikTokSirius = ids.has("tiktok-sirius");
  const tiktokStore: TikTokSalesStoreFilter | null =
    !nan && allowed("tiktok")
      ? rawStores === null
        ? "all"
        : hasTikTokSalutem && hasTikTokSirius
          ? "all"
          : hasTikTokSalutem
            ? "salutem"
            : hasTikTokSirius
              ? "sirius"
              : null
      : null;
  const wantTikTok = tiktokStore !== null;
  function allowsVeeqo(key: string) {
    if (key === "nan-health") return nan;
    return !nan && rawStores === null && allowed(key) && !["amazon", "walmart", "still-frozen", "tiktok"].includes(key);
  }
  const wantVeeqo = nan || rawStores === null && (allChannels || [...channels].some(allowsVeeqo));
  return { amazonIndexes, wantAmazon, wantWalmart, wantFrozen, wantTikTok, tiktokStore, wantVeeqo, allowsVeeqo };
}

export async function readOverviewScope(params: URLSearchParams) {
  const ids = params.get("storeIds")?.split(",").filter(Boolean) ?? [];
  const stores = ids.length ? await prisma.store.findMany({
    where: { active: true, id: { in: ids } },
    select: { channel: true, storeIndex: true },
  }) : [];
  return overviewScope(params, stores);
}
