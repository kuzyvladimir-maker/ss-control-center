/** Server-side client for the NAN Shopify live shipping bridge. */
import type { NanOrderSnapshot } from "./nan-rates";

export interface NanBridgePackage {
  l: number;
  w: number;
  h: number;
  weight_lb: number;
}

interface NanLiveQuoteInput {
  orderNumber: string;
  shopifyOrderId?: string | null;
  pkg?: NanBridgePackage | null;
  shipDate?: string | null;
}

export interface NanLiveQuoteResponse {
  ok: true;
  captured_at: string;
  order_name: string;
  shopify_order_id: string | number | null;
  ship_date?: string | null;
  dest: NanOrderSnapshot["dest"];
  package: (NanBridgePackage & { in?: boolean }) | null;
  rates: Array<{
    carrier: string;
    service: string;
    price_usd: number;
    eta_text?: string;
    cheapest?: boolean;
    fastest?: boolean;
    carrier_code?: string;
    service_code?: string;
  }>;
}

interface NanAdminBuyInput extends NanLiveQuoteInput {
  carrier: string;
  service: string;
  carrierCode?: string;
  serviceCode?: string;
  expectedPrice?: number | null;
  pkg: NanBridgePackage;
}

export type NanAdminBuyResult =
  | {
      outcome: "bought";
      tracking: string | null;
      trackingUrl: string | null;
      carrier: string;
      service: string;
      price: number | null;
      pdfBase64: string | null;
      labelUrl: string | null;
    }
  | { outcome: "refused" | "unknown"; code: string; error: string };

function bridgeToken(): string {
  return (process.env.NAN_BRIDGE_SECRET || process.env.JACKIE_API_TOKEN || "").trim();
}

export function nanBridgeConfigured(): boolean {
  return bridgeToken() !== "";
}

export function isNanShipDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T14:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function computeShippingDatetime(shipDate?: string | null, now = new Date()): string {
  const earliest = now.getTime() + 10 * 60_000;
  const scheduled = isNanShipDate(shipDate) ? Date.parse(`${shipDate}T14:00:00.000Z`) : earliest;
  return new Date(Math.max(earliest, scheduled)).toISOString();
}

export function shouldUseAdminBridgeBuy(opts: {
  carrierCode?: string | null;
  carrier?: string | null;
  destCountry?: string | null;
  shopifyApiConfigured: boolean;
}): boolean {
  const country = opts.destCountry?.trim().toUpperCase();
  return /^fedex/i.test(opts.carrierCode ?? "") || /^fedex/i.test(opts.carrier ?? "") ||
    !!(country && country !== "US") || !opts.shopifyApiConfigured;
}

function quoteBody(input: NanLiveQuoteInput) {
  return {
    order_number: input.orderNumber,
    shopify_order_id: input.shopifyOrderId,
    package: input.pkg,
    ship_date: input.shipDate,
  };
}

function postBridge(path: "quote" | "buy-admin" | "fetch-pdf", body: object, timeoutMs: number) {
  const baseUrl = (process.env.NAN_BRIDGE_URL || "https://mcp.salutem.solutions/nan-shipping").trim().replace(/\/+$/, "");
  const token = bridgeToken();
  if (!token) throw new Error("NAN shipping bridge is not configured");
  return fetch(`${baseUrl}/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
}

function responseText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export async function quoteNanLive(input: NanLiveQuoteInput): Promise<NanLiveQuoteResponse> {
  const res = await postBridge("quote", quoteBody(input), 45_000);
  const json = await res.json().catch(() => null) as (NanLiveQuoteResponse & { error?: unknown }) | null;
  if (!res.ok || json?.ok !== true) {
    throw new Error(`NAN live quote failed (HTTP ${res.status}): ${responseText(json?.error) ?? "No successful quote returned"}`);
  }
  if (!Number.isFinite(Date.parse(json.captured_at)) || !Array.isArray(json.rates)) {
    throw new Error("NAN live quote returned an invalid snapshot");
  }
  return json;
}

/** A paid purchase is sent just once. An uncertain reply must keep the order locked. */
export async function buyNanViaAdmin(input: NanAdminBuyInput): Promise<NanAdminBuyResult> {
  try {
    const res = await postBridge("buy-admin", {
      ...quoteBody(input),
      carrier: input.carrier,
      service: input.service,
      carrier_code: input.carrierCode,
      service_code: input.serviceCode,
      expected_price: input.expectedPrice,
    }, 105_000);
    const json = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (res.status === 200 && json?.ok === true && json.bought === true) {
      const price = json.price;
      return {
        outcome: "bought",
        tracking: responseText(json.tracking),
        trackingUrl: responseText(json.tracking_url) ?? responseText(json.trackingUrl),
        carrier: responseText(json.carrier) ?? input.carrier,
        service: responseText(json.service) ?? input.service,
        price: typeof price === "number" && Number.isFinite(price) ? price : input.expectedPrice ?? null,
        pdfBase64: responseText(json.pdf_base64) ?? responseText(json.pdfBase64),
        labelUrl: responseText(json.label_url) ?? responseText(json.labelUrl),
      };
    }
    const error = responseText(json?.error) ?? `NAN Admin Bridge returned HTTP ${res.status}`;
    if ([400, 409, 422].includes(res.status) && json?.bought === false) {
      return { outcome: "refused", code: responseText(json.code) ?? "REFUSED", error };
    }
    return { outcome: "unknown", code: responseText(json?.code) ?? "OUTCOME_UNKNOWN", error };
  } catch (e) {
    return { outcome: "unknown", code: "OUTCOME_UNKNOWN", error: e instanceof Error ? e.message : String(e) };
  }
}

export interface NanFetchedPdf {
  orderNumber: string;
  tracking: string | null;
  pdfBase64: string;
  labelUrl: string | null;
}

/** Read-only fetch of an already-purchased NAN label's 4x6 thermal PDF via the bridge. */
export async function fetchNanLabelPdf(orderNumber: string): Promise<NanFetchedPdf> {
  const res = await postBridge("fetch-pdf", { order_number: orderNumber }, 45_000);
  const json = await res.json().catch(() => null) as Record<string, unknown> | null;
  const pdfBase64 = responseText(json?.pdf_base64) ?? responseText(json?.pdfBase64);
  if (!res.ok || json?.ok !== true || !pdfBase64) {
    throw new Error(
      `NAN label PDF fetch failed (HTTP ${res.status}): ${responseText(json?.error) ?? "No PDF returned"}`,
    );
  }
  return {
    orderNumber: responseText(json.orderNumber) ?? `#${orderNumber.replace(/^#/, "")}`,
    tracking: responseText(json.tracking),
    pdfBase64,
    labelUrl: responseText(json.label_url) ?? responseText(json.labelUrl),
  };
}
