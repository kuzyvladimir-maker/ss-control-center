import { getStillFrozenOrder, isDeferredShipDate, type StillFrozenOrderDetails } from "@/lib/still-frozen/order";
import { veeqoFetch } from "@/lib/veeqo/client";

export async function loadShippingOrder(id: string) {
  const order = await veeqoFetch(`/orders/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (String(order?.id ?? "") !== id) throw new Error("Could not verify the Veeqo shipping order.");
  return order;
}

export function stillFrozenLabelBlock(
  details: StillFrozenOrderDetails | null,
  merged = false,
  now?: Date,
): string | null {
  if (details?.cancelled) {
    return "This Still Frozen order was cancelled in Shopify.";
  }
  if (isDeferredShipDate(details?.shipDate ?? null, now)) {
    return `Label purchase opens on ${details?.shipDate} (ET).`;
  }
  return merged && details?.gift ? "Gift orders require their own shipping label." : null;
}

export type ShippingGiftSummary = Pick<StillFrozenOrderDetails, "gift" | "hidePrices" | "shipDate" | "arrivalDate">;

// Brief display-only cache. Purchase and print actions always read the order again.
// `lines` (SKU + Shopify product type) is server-side only: /api/shipping/dashboard
// uses it to classify untagged Still Frozen lines and never sends it to the page.
type LineType = Pick<StillFrozenOrderDetails["lines"][number], "sku" | "productType" | "temp">;
const summaries = new Map<string, { details: ShippingGiftSummary; lines: LineType[]; cancelled: boolean; expires: number }>();

export async function shippingGiftDetails(order: unknown, options?: { skipCache?: boolean }) {
  const id = order && typeof order === "object" && "id" in order ? String(order.id) : "";
  const cached = !options?.skipCache && id ? summaries.get(id) : undefined;
  if (cached && cached.expires > Date.now()) {
    return {
      stillFrozen: cached.details,
      stillFrozenUnavailable: false,
      stillFrozenLines: cached.lines,
      stillFrozenCancelled: cached.cancelled,
    };
  }
  try {
    const details = await getStillFrozenOrder(order);
    const cancelled = Boolean(details?.cancelled);
    const stillFrozen: ShippingGiftSummary | null = details && {
      gift: details.gift,
      hidePrices: details.hidePrices,
      shipDate: details.shipDate,
      arrivalDate: details.arrivalDate,
    };
    const lines: LineType[] = (details?.lines ?? []).map((l) => ({ sku: l.sku, productType: l.productType, temp: l.temp }));
    if (id && stillFrozen) {
      if (summaries.size >= 200) summaries.delete(summaries.keys().next().value!);
      summaries.set(id, { details: stillFrozen, lines, cancelled, expires: Date.now() + 30_000 });
    }
    return {
      stillFrozen,
      stillFrozenUnavailable: false,
      stillFrozenLines: details ? lines : null,
      stillFrozenCancelled: cancelled,
    };
  } catch {
    return {
      stillFrozen: null,
      stillFrozenUnavailable: true,
      stillFrozenLines: null,
      stillFrozenCancelled: false,
    };
  }
}

type MergeOrder = {
  id?: string | number;
  number?: string;
  created_at?: string;
  merged_to_id?: string | number | null;
  merged_order?: boolean;
  mergable_checksum?: string;
  channel?: { id?: string | number; type_code?: string };
  channel_id?: string | number;
  line_items?: Array<{ quantity?: number; sellable?: { sku_code?: string } }>;
};

function skuQuantities(orders: MergeOrder[]) {
  const quantities = new Map<string, number>();
  for (const order of orders) {
    if (!order.line_items?.length) return null;
    for (const line of order.line_items) {
      const sku = line.sellable?.sku_code;
      const quantity = Number(line.quantity);
      if (!sku || !Number.isSafeInteger(quantity) || quantity < 1) return null;
      quantities.set(sku, (quantities.get(sku) ?? 0) + quantity);
    }
  }
  return quantities;
}

export function completeNativeMerge(parent: MergeOrder, children: MergeOrder[]) {
  const checksum = parent.mergable_checksum;
  if (!parent.id || !checksum || children.length < 2 ||
    new Set(children.map((child) => String(child.id))).size !== children.length ||
    children.some((child) => !child.id || String(child.id) === String(parent.id) ||
      child.merged_order || String(child.merged_to_id) !== String(parent.id) ||
      child.mergable_checksum !== checksum || !(child.channel?.id ?? child.channel_id) || !child.channel?.type_code)) return false;
  const expected = skuQuantities([parent]);
  const actual = skuQuantities(children);
  return !!expected && !!actual && expected.size === actual.size &&
    [...expected].every(([sku, quantity]) => actual.get(sku) === quantity);
}

export async function loadNativeMergeChildren(parent: MergeOrder) {
  const date = new Date(parent.created_at ?? "");
  if (!Number.isFinite(date.getTime())) throw new Error("Missing creation date on the Veeqo merge.");
  // Veeqo ignores a merged_to_id list filter. Original orders predate their
  // parent, so search back from its day and verify both kinship and quantities.
  const params = new URLSearchParams({
    "created[before]": date.toISOString().slice(0, 10),
    order_by: "created_at", order_direction: "desc", page_size: "50",
  });
  const children = new Map<string, MergeOrder>();
  const deadline = Date.now() + 25_000;
  for (let page = 1; Date.now() < deadline; page++) {
    params.set("page", String(page));
    const rows = await veeqoFetch(`/orders?${params}`, { cache: "no-store" });
    if (!Array.isArray(rows)) break;
    for (const row of rows) {
      if (row?.id && String(row.merged_to_id) === String(parent.id)) children.set(String(row.id), row);
    }
    if (completeNativeMerge(parent, [...children.values()]) || rows.length < 50) break;
  }
  const fresh = await Promise.all([...children.keys()].map(loadShippingOrder));
  if (!completeNativeMerge(parent, fresh)) {
    throw new Error("Could not verify every original order in the Veeqo merge.");
  }
  return fresh;
}
