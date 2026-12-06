/** TikTok Shop (Salutem Vita) gross order totals in USD. Cancelled and unpaid
 * rows stay in the response for status reporting, while `paid` marks whether an
 * order is eligible for revenue/sales aggregation. */
export interface TikTokSale {
  id: string;
  number: string;
  date: Date;
  total: number;
  status: string;
  paid: boolean;
  units: number;
}

export interface TikTokSalesResult {
  orders: TikTokSale[];
  unavailable: boolean;
  reason?: string;
}

export function isCountableTikTokSale(order: Pick<TikTokSale, "status" | "paid">): boolean {
  return order.paid !== false && !/^cancell?ed$/i.test(order.status);
}

export async function readTikTokSales(from: Date, to: Date): Promise<TikTokSale[]> {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) throw new Error("TikTok Shop sales access is not configured");
  const response = await fetch("https://mcp.salutem.solutions/nan-shipping/tiktok-sales", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: from.toISOString(), to: to.toISOString() }),
  });
  if (!response.ok) throw new Error(`TikTok Shop sales unavailable (HTTP ${response.status})`);
  const { orders } = await response.json();
  if (!Array.isArray(orders)) throw new Error("Invalid TikTok Shop sales response");
  const ids = new Set<string>();
  return orders.map((row) => {
    const date = new Date(row.date);
    if (
      typeof row.id !== "string" || !/^\d+$/.test(row.id) || ids.has(row.id) ||
      typeof row.number !== "string" || !row.number || !Number.isFinite(date.getTime()) ||
      date < from || date > to || !Number.isFinite(row.total) || row.total < 0 ||
      !Number.isSafeInteger(row.units) || row.units < 0 || typeof row.status !== "string" || !row.status ||
      typeof row.paid !== "boolean"
    ) {
      throw new Error("Invalid TikTok Shop sales data");
    }
    ids.add(row.id);
    return {
      id: row.id,
      number: row.number,
      date,
      total: row.total,
      status: row.status,
      paid: row.paid,
      units: row.units,
    };
  });
}

export async function readTikTokSalesSafe(from: Date, to: Date): Promise<TikTokSalesResult> {
  try {
    const orders = await readTikTokSales(from, to);
    return { orders, unavailable: false };
  } catch (err) {
    const reason = err instanceof Error ? err.message : "TikTok Shop sales unavailable";
    console.error("[tiktok-sales] unavailable:", reason);
    return { orders: [], unavailable: true, reason };
  }
}
