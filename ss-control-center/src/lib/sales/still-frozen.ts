/** Shopify Admin order totals in shop USD, after discounts, including delivery and
 * tax, before refunds. The source keeps cancelled rows for status reporting. */
export interface StillFrozenSale {
  id: string;
  number: string;
  date: Date;
  total: number;
  status: string;
  units: number;
}

export function stillFrozenCompleteFrom(now: Date): Date {
  return new Date(now.getTime() - 60 * 86400_000);
}

export async function readStillFrozenSales(from: Date, to: Date): Promise<StillFrozenSale[]> {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) throw new Error("Still Frozen sales access is not configured");
  const response = await fetch("https://mcp.salutem.solutions/nan-shipping/still-frozen-sales", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: from.toISOString(), to: to.toISOString() }),
  });
  if (!response.ok) throw new Error(`Still Frozen sales unavailable (HTTP ${response.status})`);
  const { orders } = await response.json();
  if (!Array.isArray(orders)) throw new Error("Invalid Still Frozen sales response");
  const ids = new Set<string>();
  return orders.map((row) => {
    const date = new Date(row.date);
    if (typeof row.id !== "string" || !/^\d+$/.test(row.id) || ids.has(row.id) ||
        typeof row.number !== "string" || !row.number || !Number.isFinite(date.getTime()) ||
        date < from || date > to || !Number.isFinite(row.total) || row.total < 0 ||
        !Number.isSafeInteger(row.units) || row.units < 0 || typeof row.status !== "string" || !row.status) {
      throw new Error("Invalid Still Frozen sales data");
    }
    ids.add(row.id);
    return { id: row.id, number: row.number, date, total: row.total, status: row.status, units: row.units };
  });
}
