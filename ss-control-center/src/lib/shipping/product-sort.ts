/**
 * Canonical, cart-order-independent product sort key for Shipping Labels.
 *
 * Customers add the same items to their cart in different orders (e.g.
 * #1446 starts with Vit D3, #1459 starts with Vit C, #1463 starts with
 * Omega-3 — all three are the exact same 4-item set). Sorting by items[0]
 * scatters identical orders across the page. Aggregating and sorting all
 * line items canonically puts every identical order right next to each other.
 */

export interface ProductSortableLine {
  productTitle?: string | null;
  sku?: string | null;
  quantity?: number | null;
}

export interface ProductSortableOrder {
  orderNumber?: string | null;
  items: ProductSortableLine[];
}

function normTitle(line: ProductSortableLine): string {
  const raw = (line.productTitle ?? line.sku ?? "").trim().toLowerCase();
  return raw.replace(/\s+/g, " ");
}

export function canonicalProductSortKey(items: ProductSortableLine[]): string {
  const counts = new Map<string, number>();
  for (const line of items) {
    const key = normTitle(line);
    if (!key) continue;
    const qty =
      typeof line.quantity === "number" && Number.isFinite(line.quantity)
        ? Math.max(1, Math.round(line.quantity))
        : 1;
    counts.set(key, (counts.get(key) ?? 0) + qty);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([title, qty]) => `${title}×${String(qty).padStart(4, "0")}`)
    .join(" | ");
}

export function compareOrdersByProduct(
  a: ProductSortableOrder,
  b: ProductSortableOrder,
): number {
  const ka = canonicalProductSortKey(a.items);
  const kb = canonicalProductSortKey(b.items);
  const diff = ka.localeCompare(kb);
  if (diff !== 0) return diff;
  return String(a.orderNumber ?? "").localeCompare(
    String(b.orderNumber ?? ""),
    undefined,
    { numeric: true },
  );
}
