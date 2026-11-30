import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getProduct } from "@/lib/veeqo/client";
import { cardItemClass, strictestCardClass } from "@/lib/shipping/temp-class/card-class";
import type { FulfilmentOverview, OverviewOrder } from "./fulfilment";

type Tag = "Frozen" | "Dry" | null;
export function productTag(tags: Array<{ name?: string }> = []): Tag {
  const names = tags.map(tag => tag.name?.toLowerCase());
  return names.includes("frozen") ? "Frozen" : names.includes("dry") ? "Dry" : null;
}

const savedTag = unstable_cache(async (id: number) => productTag((await getProduct(id))?.tags),
  ["home-veeqo-temperature-v1"], { revalidate: 300 });

// Resolve types only for rows the dashboard can display. Manual SKU classes
// and product overrides avoid Veeqo probes; full packing/rate data is unused.
export async function fillOverviewTypes(overview: FulfilmentOverview, source: OverviewOrder[]) {
  const orders = new Map(source.map(order => [String(order.id), order]));
  const skus = new Set<string>();
  const pids = new Set<number>();
  const items = overview.rows.map(row => {
    const order = orders.get(row.veeqoId);
    const walmart = row.marketplace === "Walmart";
    return (order?.line_items ?? []).map(line => {
      const s = line.sellable;
      const sku = (s?.sku_code ?? s?.sku ?? "").trim();
      const pid = s?.product?.id ?? s?.product_id ?? s?.id;
      if (sku && !walmart) skus.add(sku);
      if (typeof pid === "number" && !walmart) pids.add(pid);
      return { sku, pid, walmart, inlineTag: productTag(s?.tags) };
    });
  });
  const [manual, overrides] = await Promise.all([
    skus.size ? prisma.skuTemperatureClass.findMany({ where: { sku: { in: [...skus] } }, select: { sku: true, class: true } }).catch(() => []) : [],
    pids.size ? prisma.productTypeOverride.findMany({ where: { productId: { in: [...pids] } }, select: { productId: true, type: true } }).catch(() => []) : [],
  ]);
  const classes = new Map(manual.map(row => [row.sku, row.class]));
  const tags = new Map<number, Tag>();
  for (const row of overrides) if (row.type === "Frozen" || row.type === "Dry") tags.set(row.productId, row.type);
  const missing = new Set<number>();
  for (const item of items.flat()) {
    if (item.pid != null && !item.walmart && !classes.has(item.sku) && !tags.has(item.pid) && !item.inlineTag) missing.add(item.pid);
  }
  const ids = [...missing];
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i, i + 4).map(async id => {
      try {
        tags.set(id, process.env.VERCEL ? await savedTag(id) : productTag((await getProduct(id))?.tags));
      } catch { /* An unknown classification is displayed as unknown. */ }
    }));
  }
  overview.rows.forEach((row, i) => {
    row.productType = strictestCardClass(items[i].map(item => cardItemClass({
      isWalmart: item.walmart, sku: item.sku, manualBySku: classes,
      tagType: (item.pid != null ? tags.get(item.pid) : null) ?? item.inlineTag,
    })));
  });
}
