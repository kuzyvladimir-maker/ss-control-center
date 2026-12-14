import {
  normalizeTikTokSalesStoreFilter,
  normalizeTikTokStore,
  type TikTokSalesStoreFilter,
  type TikTokStoreKey,
} from "../tiktok/stores";

const DEFAULT_BRIDGE_BASE_URL = "https://mcp.salutem.solutions/nan-shipping";

/** TikTok Shop gross order totals in USD across connected stores
 *  (Salutem Vita + Sirius TikTok / Starfit-fl). Cancelled and unpaid rows stay
 *  in the response for status reporting, while `paid` marks whether an order is
 *  eligible for revenue/sales aggregation. */
export interface TikTokSale {
  id: string;
  number: string;
  date: Date;
  total: number;
  status: string;
  paid: boolean;
  units: number;
  store: TikTokStoreKey;
}

export interface TikTokSalesResult {
  orders: TikTokSale[];
  unavailable: boolean;
  reason?: string;
}

export interface ReadTikTokSalesOptions {
  store?: TikTokSalesStoreFilter;
}

export function isCountableTikTokSale(order: Pick<TikTokSale, "status" | "paid">): boolean {
  return order.paid !== false && !/^cancell?ed$/i.test(order.status);
}

function salesBridgeUrl(): string {
  const rawBase = (process.env.NAN_BRIDGE_URL || DEFAULT_BRIDGE_BASE_URL).trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new Error("Invalid TikTok Shop sales bridge URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("TikTok Shop sales bridge must use HTTPS");
  }
  return `${rawBase}/tiktok-sales`;
}

export async function readTikTokSales(
  from: Date,
  to: Date,
  options: ReadTikTokSalesOptions = {},
): Promise<TikTokSale[]> {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) throw new Error("TikTok Shop sales access is not configured");
  const requestedStore = options.store === undefined
    ? "all"
    : normalizeTikTokSalesStoreFilter(options.store);
  if (!requestedStore) {
    throw new Error("Invalid TikTok Shop store filter");
  }

  const response = await fetch(salesBridgeUrl(), {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: from.toISOString(), to: to.toISOString(), store: requestedStore }),
  });
  if (!response.ok) throw new Error(`TikTok Shop sales unavailable (HTTP ${response.status})`);
  const { orders } = await response.json();
  if (!Array.isArray(orders)) throw new Error("Invalid TikTok Shop sales response");
  const seen = new Set<string>();
  const defaultRowStore: TikTokStoreKey = requestedStore === "sirius" ? "sirius" : "salutem";
  return orders.map((row) => {
    const date = new Date(row.date);
    const parsedStore = row.store === undefined ? defaultRowStore : normalizeTikTokStore(row.store);
    const dedupeKey = parsedStore ? `${parsedStore}:${String(row.id ?? "")}` : "";
    if (
      !parsedStore ||
      typeof row.id !== "string" || !/^\d+$/.test(row.id) || seen.has(dedupeKey) ||
      typeof row.number !== "string" || !row.number || !Number.isFinite(date.getTime()) ||
      date < from || date > to || !Number.isFinite(row.total) || row.total < 0 ||
      !Number.isSafeInteger(row.units) || row.units < 0 || typeof row.status !== "string" || !row.status ||
      typeof row.paid !== "boolean"
    ) {
      throw new Error("Invalid TikTok Shop sales data");
    }
    seen.add(dedupeKey);
    return {
      id: row.id,
      number: row.number,
      date,
      total: row.total,
      status: row.status,
      paid: row.paid,
      units: row.units,
      store: parsedStore,
    };
  });
}

export async function readTikTokSalesSafe(
  from: Date,
  to: Date,
  options: ReadTikTokSalesOptions = {},
): Promise<TikTokSalesResult> {
  try {
    const orders = await readTikTokSales(from, to, options);
    return { orders, unavailable: false };
  } catch (err) {
    const reason = err instanceof Error ? err.message : "TikTok Shop sales unavailable";
    console.error("[tiktok-sales] unavailable:", reason);
    return { orders: [], unavailable: true, reason };
  }
}
