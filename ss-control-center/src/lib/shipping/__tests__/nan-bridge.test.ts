import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  buyNanViaAdmin,
  computeShippingDatetime,
  fetchNanLabelPdf,
  nanBridgeConfigured,
  quoteNanLive,
  shouldUseAdminBridgeBuy,
} from "../nan-bridge";

process.env.NAN_BRIDGE_URL = " https://nan-bridge.test/nan-shipping/// ";
process.env.NAN_BRIDGE_SECRET = " bridge-token ";
process.env.JACKIE_API_TOKEN = " fallback-token ";

const input = {
  orderNumber: "1445",
  shopifyOrderId: "12345",
  pkg: { l: 12, w: 10, h: 8, weight_lb: 5 },
  shipDate: "2026-12-01",
};
const buyInput = {
  ...input,
  carrier: "FedEx",
  service: "Ground Economy",
  carrierCode: "fedex",
  serviceCode: "fedex_ground_economy",
  expectedPrice: 9.33,
};

function mockFetch(t: TestContext, respond: () => Response) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return respond();
  });
  return calls;
}

test("computes the selected shipping date or the safe ten-minute minimum", () => {
  const now = new Date("2026-11-29T13:55:00.000Z");
  assert.equal(computeShippingDatetime("2026-12-01", now), "2026-12-01T14:00:00.000Z");
  assert.equal(computeShippingDatetime("2026-11-29", new Date("2026-11-29T13:30:00.000Z")), "2026-11-29T14:00:00.000Z");
  for (const date of ["2026-11-29", "2026-11-28", "2027-02-29", "2026-12-1", null, undefined]) {
    assert.equal(computeShippingDatetime(date, now), "2026-11-29T14:05:00.000Z");
  }
});

test("uses the bridge for FedEx, international destinations and absent API credentials", () => {
  const api = { shopifyApiConfigured: true };
  assert.equal(shouldUseAdminBridgeBuy({ ...api, carrierCode: "fedex_ground", destCountry: "US" }), true);
  assert.equal(shouldUseAdminBridgeBuy({ ...api, carrier: "FeDeX", destCountry: "US" }), true);
  assert.equal(shouldUseAdminBridgeBuy({ ...api, carrierCode: "ups_shipping", destCountry: "us" }), false);
  assert.equal(shouldUseAdminBridgeBuy({ ...api, carrier: "UPS", destCountry: "CA" }), true);
  assert.equal(shouldUseAdminBridgeBuy({ ...api, carrier: "DHL", destCountry: "IL" }), true);
  assert.equal(shouldUseAdminBridgeBuy({ ...api, carrier: "UPS", destCountry: "" }), false);
  assert.equal(shouldUseAdminBridgeBuy({ shopifyApiConfigured: false, carrier: "USPS", destCountry: "US" }), true);
});

test("quotes live with the selected package and date", async (t) => {
  const quote = {
    ok: true,
    captured_at: "2026-11-29T17:00:00.000Z",
    order_name: "#1445",
    shopify_order_id: "12345",
    ship_date: input.shipDate,
    dest: { country: "US" },
    package: { ...input.pkg, in: true },
    rates: [{ carrier: "FedEx", service: "Ground Economy", price_usd: 9.33 }],
  };
  const calls = mockFetch(t, () => Response.json(quote));
  const timeout = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  assert.equal(nanBridgeConfigured(), true);
  assert.deepEqual(await quoteNanLive(input), quote);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://nan-bridge.test/nan-shipping/quote");
  assert.equal(calls[0].init?.method, "POST");
  assert.deepEqual(calls[0].init?.headers, {
    Authorization: "Bearer bridge-token",
    "Content-Type": "application/json",
  });
  assert.deepEqual(timeout.mock.calls[0].arguments, [45_000]);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    order_number: input.orderNumber,
    shopify_order_id: input.shopifyOrderId,
    package: input.pkg,
    ship_date: input.shipDate,
  });
});

test("quote errors include HTTP status and bridge refusal", async (t) => {
  mockFetch(t, () => Response.json({ ok: false, error: "Shopify unavailable" }, { status: 503 }));
  await assert.rejects(quoteNanLive(input), /HTTP 503.*Shopify unavailable/);
});

test("returns a confirmed purchase and sends just one POST with no redirect", async (t) => {
  const bought = {
    tracking: "123456789",
    tracking_url: "https://fedex.test/123456789",
    carrier: buyInput.carrier,
    service: buyInput.service,
    price: buyInput.expectedPrice,
    pdf_base64: Buffer.from("%PDF-test").toString("base64"),
    label_url: "https://shopify.test/label.pdf",
  };
  const calls = mockFetch(t, () => Response.json({ ok: true, bought: true, ...bought }));
  const timeout = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  assert.deepEqual(await buyNanViaAdmin(buyInput), {
    outcome: "bought",
    tracking: bought.tracking,
    trackingUrl: bought.tracking_url,
    carrier: bought.carrier,
    service: bought.service,
    price: bought.price,
    pdfBase64: bought.pdf_base64,
    labelUrl: bought.label_url,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://nan-bridge.test/nan-shipping/buy-admin");
  assert.equal(calls[0].init?.method, "POST");
  assert.equal(calls[0].init?.redirect, "error");
  assert.deepEqual(timeout.mock.calls[0].arguments, [105_000]);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    order_number: input.orderNumber,
    shopify_order_id: input.shopifyOrderId,
    package: input.pkg,
    ship_date: input.shipDate,
    carrier: buyInput.carrier,
    service: buyInput.service,
    carrier_code: buyInput.carrierCode,
    service_code: buyInput.serviceCode,
    expected_price: buyInput.expectedPrice,
  });
});

test("a 422 with bought:false is a clean refusal", async (t) => {
  const calls = mockFetch(t, () => Response.json(
    { ok: false, bought: false, code: "PRICE_CHANGED", error: "The price changed" },
    { status: 422 },
  ));
  assert.deepEqual(await buyNanViaAdmin(buyInput), {
    outcome: "refused",
    code: "PRICE_CHANGED",
    error: "The price changed",
  });
  assert.equal(calls.length, 1);
});

test("a 502 stays unknown even if its body says bought:false", async (t) => {
  const calls = mockFetch(t, () => Response.json(
    { ok: false, bought: false, error: "Shopify did not confirm" },
    { status: 502 },
  ));
  assert.deepEqual(await buyNanViaAdmin(buyInput), {
    outcome: "unknown",
    code: "OUTCOME_UNKNOWN",
    error: "Shopify did not confirm",
  });
  assert.equal(calls.length, 1);
});

test("a network timeout stays unknown and does not send a second POST", async (t) => {
  const calls = mockFetch(t, () => {
    throw new DOMException("The operation timed out", "TimeoutError");
  });
  assert.deepEqual(await buyNanViaAdmin(buyInput), {
    outcome: "unknown",
    code: "OUTCOME_UNKNOWN",
    error: "The operation timed out",
  });
  assert.equal(calls.length, 1);
});

test("fetches the existing label from a snake_case bridge response", async (t) => {
  const pdfBase64 = Buffer.from("%PDF-test").toString("base64");
  const labelUrl = "https://shopify.test/label.pdf";
  const calls = mockFetch(t, () => Response.json({
    ok: true,
    tracking: "123456789",
    pdf_base64: pdfBase64,
    label_url: labelUrl,
  }));
  assert.deepEqual(await fetchNanLabelPdf("1449"), {
    orderNumber: "#1449",
    tracking: "123456789",
    pdfBase64,
    labelUrl,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://nan-bridge.test/nan-shipping/fetch-pdf");
  assert.equal(calls[0].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { order_number: "1449" });
});

test("accepts a camelCase label response", async (t) => {
  const pdfBase64 = Buffer.from("%PDF-test").toString("base64");
  const labelUrl = "https://shopify.test/label.pdf";
  mockFetch(t, () => Response.json({ ok: true, orderNumber: "#1449", pdfBase64, labelUrl }));
  assert.deepEqual(await fetchNanLabelPdf("1449"), {
    orderNumber: "#1449",
    tracking: null,
    pdfBase64,
    labelUrl,
  });
});

test("rejects a bridge HTTP error even when the body contains a PDF", async (t) => {
  mockFetch(t, () => Response.json({
    ok: true,
    pdfBase64: Buffer.from("%PDF-test").toString("base64"),
    error: "Shopify unavailable",
  }, { status: 503 }));
  await assert.rejects(fetchNanLabelPdf("1449"), /HTTP 503.*Shopify unavailable/);
});

test("rejects a successful bridge response without PDF data", async (t) => {
  mockFetch(t, () => Response.json({ ok: true, tracking: "123456789" }));
  await assert.rejects(fetchNanLabelPdf("1449"), /HTTP 200.*No PDF returned/);
});
