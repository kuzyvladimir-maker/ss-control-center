import { utcToEasternYMD } from "@/lib/shipping/dates";

/** Customer-selected fulfillment instructions from the Still Frozen Shopify store. */
export interface StillFrozenLine {
  id: string | null;
  sku: string;
  variantTitle: string;
  productType: string;
  // Product canon temperature from the Shopify metafield custom.temp
  // ("frozen", "chilled", …); "" when the product has none.
  temp: string;
  title: string;
}

export interface StillFrozenOrderDetails {
  gift: boolean;
  hidePrices: boolean;
  giftNote: string;
  from: string;
  shipDate: string | null;
  arrivalDate: string | null;
  arrivalDay: string | null;
  cancelled?: boolean;
  cancelledAt?: string | null;
  lines: StillFrozenLine[];
}

function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {};
}

const string = (raw: unknown) => typeof raw === "string" ? raw : "";
const yes = (raw: string | undefined) => raw?.trim().toLowerCase() === "yes";

function attributes(raw: unknown) {
  const result = new Map<string, string>();
  if (!Array.isArray(raw)) throw new Error("Shopify order attributes unavailable.");
  for (const item of raw) {
    const a = record(item);
    const key = string(a.key ?? a.name);
    if (key && typeof a.value === "string") result.set(key, a.value);
  }
  return result;
}

function isoDate(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const d = new Date(value + "T00:00:00Z");
    if (Number.isFinite(d.valueOf()) && d.toISOString().slice(0, 10) === value) return value;
  }
  throw new Error("Invalid date in Still Frozen order instructions.");
}

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function dateFromArrivalDay(value: string | null) {
  if (!value) return null;
  const match = /^(?:[a-z]+,\s*)?([a-z]+)\s+(\d{1,2}),\s*(\d{4})$/i.exec(value.trim());
  if (!match) return null;
  const month = months.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
  return month ? isoDate([match[3], String(month).padStart(2, "0"), match[2].padStart(2, "0")].join("-")) : null;
}

export function isDeferredShipDate(shipDate: string | null, now = new Date()): boolean {
  return !!shipDate && shipDate > utcToEasternYMD(now);
}

function lineId(value: unknown) {
  const id = String(value ?? "").replace(/^gid:\/\/shopify\/LineItem\//, "");
  return /^\d+$/.test(id) ? id : null;
}

/** Accept both Shopify's REST webhook and Admin GraphQL representations. */
export function parseStillFrozenOrder(raw: unknown): StillFrozenOrderDetails {
  const order = record(raw);
  const attrs = attributes(order.customAttributes ?? order.note_attributes);
  const rawLines = order.line_items ?? record(order.lineItems).nodes;
  if (!Array.isArray(rawLines)) throw new Error("Shopify order lines unavailable.");
  let gift = yes(attrs.get("Gift"));
  const lines = rawLines.map(item => {
    const line = record(item);
    const props = attributes(line.customAttributes ?? line.properties ?? []);
    if (yes(props.get("_sf_gift"))) gift = true;
    return {
      id: lineId(line.id), sku: string(line.sku),
      variantTitle: string(line.variantTitle ?? line.variant_title),
      productType: string(record(line.product).productType ?? line.product_type),
      temp: string(record(record(line.product).temp).value).trim().toLowerCase(),
      title: string(line.title),
    };
  });
  const arrivalDay = attrs.get("Arrival day") || null;
  const cancelledAtRaw = string(order.cancelledAt ?? order.cancelled_at).trim();
  const cancelledAt = cancelledAtRaw || null;
  const financialStatus = string(
    order.displayFinancialStatus ?? order.financial_status,
  )
    .trim()
    .toUpperCase();
  const cancelled =
    Boolean(cancelledAt) ||
    financialStatus === "REFUNDED" ||
    financialStatus === "VOIDED";
  return {
    gift, hidePrices: yes(attrs.get("Hide prices on packing slip")),
    giftNote: attrs.get("Gift note") ?? "", from: attrs.get("From") ?? "",
    shipDate: isoDate(attrs.get("Ship date")),
    arrivalDate: isoDate(attrs.get("Arrival date")) ?? dateFromArrivalDay(arrivalDay),
    arrivalDay, cancelled, cancelledAt, lines,
  };
}

export function findStillFrozenLine(details: StillFrozenOrderDetails, rawVeeqoLine: unknown): StillFrozenLine | null {
  const line = record(rawVeeqoLine);
  const id = lineId(line.remote_id);
  const sellable = record(line.sellable);
  const sku = string(sellable.sku_code ?? sellable.sku ?? line.sku);
  if (id) {
    const match = details.lines.find(item => item.id === id);
    return match && (!sku || !match.sku || match.sku === sku) ? match : null;
  }
  const matches = sku ? details.lines.filter(item => item.sku === sku) : [];
  return matches.length === 1 ? matches[0] : null;
}

// The IDs are the Still Frozen store's Veeqo channels (native Shopify 1212612
// and direct-imported 1281567), independent of the order number.
const stillFrozenChannels = new Set(["1212612", "1281567"]);
function isStillFrozenChannel(raw: Record<string, unknown>) {
  const channel = record(raw.channel);
  const id = String(channel.id ?? raw.channel_id ?? "");
  if (stillFrozenChannels.has(id)) return true;
  const store = string(channel.name).trim().toLowerCase().replace(/\s+/g, "");
  if (store === "stillfrozen") {
    if (!id && string(channel.type_code).toLowerCase() === "shopify") return true;
    throw new Error("Still Frozen channel identity has changed. Verify before fulfillment.");
  }
  if (!id && !store && Array.isArray(raw.line_items) && raw.line_items.some(item => {
    const line = record(item);
    return /^SF-(?:DLV-|\d+-)/.test(string(record(line.sellable).sku_code ?? line.sku));
  })) throw new Error("Still Frozen channel identity unavailable.");
  return false;
}

const pending = new Map<string, Promise<StillFrozenOrderDetails>>();
export function stillFrozenOrderNumber(rawOrder: unknown): string {
  const raw = record(rawOrder);
  const ref = String(raw.number || raw.sales_record_number || "").trim();
  if (!/^#?\d{1,20}$/.test(ref)) throw new Error("Still Frozen order number unavailable.");
  return "#" + ref.replace(/^#/, "");
}

export async function readStillFrozenPacking(number: string, giftTextDigest?: string) {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) throw new Error("Still Frozen order lookup is not configured.");
  const response = await fetch("https://mcp.salutem.solutions/nan-shipping/still-frozen-order", {
    method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ orderNumber: number, giftTextDigest }),
  });
  if (!response.ok) throw new Error("Still Frozen order lookup unavailable (" + response.status + ").");
  const order = record(await response.json());
  if (order.name !== number) throw new Error("Still Frozen order identity mismatch.");
  return order;
}

export interface StillFrozenOpenOrderLine extends StillFrozenLine {
  quantity: number;
  imageUrl: string | null;
}

export interface StillFrozenOpenOrder {
  id: string;
  legacyResourceId: string;
  name: string;
  createdAt: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  totalPrice: number;
  currencyCode: string;
  shippingService: string | null;
  shippingPrice: number;
  riskLevel: string | null;
  dest: {
    city: string | null;
    state: string | null;
    country: string | null;
  };
  details: StillFrozenOrderDetails;
  lines: StillFrozenOpenOrderLine[];
}

export function parseStillFrozenOpenOrders(raw: unknown): StillFrozenOpenOrder[] {
  const root = record(raw);
  const list = Array.isArray(root.orders) ? root.orders : Array.isArray(raw) ? raw : [];
  const out: StillFrozenOpenOrder[] = [];
  for (const item of list) {
    const o = record(item);
    const name = string(o.name).trim();
    const legacyResourceId = string(o.legacyResourceId).trim();
    if (!name || !legacyResourceId) continue;
    const details = parseStillFrozenOrder(o);
    const rawLines = Array.isArray(record(o.lineItems).nodes)
      ? (record(o.lineItems).nodes as unknown[])
      : [];
    const lines: StillFrozenOpenOrderLine[] = rawLines.map((rl, idx) => {
      const l = record(rl);
      const base = details.lines[idx] ?? {
        id: lineId(l.id),
        sku: string(l.sku),
        variantTitle: string(l.variantTitle),
        productType: string(record(l.product).productType),
        temp: string(record(record(l.product).temp).value).trim().toLowerCase(),
        title: string(l.title),
      };
      return {
        ...base,
        quantity: Math.max(1, Number(l.quantity) || 1),
        imageUrl: typeof l.imageUrl === "string" && l.imageUrl.trim() ? l.imageUrl.trim() : null,
      };
    });
    const dest = record(o.dest);
    out.push({
      id: string(o.id),
      legacyResourceId,
      name,
      createdAt: typeof o.createdAt === "string" ? o.createdAt : null,
      displayFinancialStatus:
        typeof o.displayFinancialStatus === "string" ? o.displayFinancialStatus : null,
      displayFulfillmentStatus:
        typeof o.displayFulfillmentStatus === "string" ? o.displayFulfillmentStatus : null,
      totalPrice: Number(o.totalPrice) || 0,
      currencyCode: string(o.currencyCode) || "USD",
      shippingService: typeof o.shippingService === "string" ? o.shippingService : null,
      shippingPrice: Number(o.shippingPrice) || 0,
      riskLevel: typeof o.riskLevel === "string" ? o.riskLevel : null,
      dest: {
        city: typeof dest.city === "string" && dest.city.trim() ? dest.city.trim() : null,
        state: typeof dest.state === "string" && dest.state.trim() ? dest.state.trim() : null,
        country: typeof dest.country === "string" && dest.country.trim() ? dest.country.trim() : null,
      },
      details,
      lines,
    });
  }
  return out;
}

export async function readStillFrozenOpenOrders(): Promise<StillFrozenOpenOrder[]> {
  const token = process.env.JACKIE_API_TOKEN?.trim();
  if (!token) return [];
  const response = await fetch("https://mcp.salutem.solutions/nan-shipping/still-frozen-open-orders", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!response.ok) {
    throw new Error("Still Frozen open orders unavailable (" + response.status + ").");
  }
  return parseStillFrozenOpenOrders(await response.json());
}

export async function getStillFrozenOrder(rawVeeqoOrder: unknown): Promise<StillFrozenOrderDetails | null> {
  const raw = record(rawVeeqoOrder);
  if (!isStillFrozenChannel(raw)) return null;
  const number = stillFrozenOrderNumber(raw);
  let task = pending.get(number);
  if (!task) {
    task = readStillFrozenPacking(number).then(parseStillFrozenOrder).finally(() => pending.delete(number));
    pending.set(number, task);
  }
  const details = await task;
  if (details.cancelled) return details;
  const lines = Array.isArray(raw.line_items) ? raw.line_items : [];
  for (const line of lines) {
    if (!findStillFrozenLine(details, line)) {
      throw new Error("Still Frozen order line identity mismatch.");
    }
  }
  return details;
}
