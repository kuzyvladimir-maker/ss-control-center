/**
 * Buy a NAN Health label through Shopify's official API or the Admin bridge.
 *
 *   POST /api/shipping/nan-buy  {orderNumber, carrierCode, serviceCode,
 *        carrier, service, price, pkg:{l,w,h,weight_lb}, product?, qty?,
 *        items?, shipDate?, etaText?, edd?, shopifyOrderId?, destCountry?, packingSignature?, sku?}
 *   GET  /api/shipping/nan-buy?order=1379   state of the last purchase
 *        (settles a purchase Shopify was still processing)
 *   GET  /api/shipping/nan-buy?config=1     purchase capabilities
 *
 * Duplicate guard — money moves here:
 *   1. Check the existing lock, then check for an OPEN fulfillment order and
 *      no tracking number when the Shopify API is configured.
 *   2. A per-order lock row (Setting `nan_label_buy:<order>`) is written
 *      BEFORE the mutation. If that write fails we don't buy.
 *   3. The mutation is sent once. An unknown outcome is recorded as such and
 *      never re-sent; only a synchronous refusal or PURCHASE_FAILED (nothing
 *      bought) frees the order for another try.
 */
import { after, NextRequest, NextResponse } from "next/server";
import { prisma, prismaBulk } from "@/lib/prisma";
import { uploadLabelPdf } from "@/lib/google-drive";
import { buildFolderPath, buildPdfFilename } from "@/lib/shipping-label-files";
import { todayNY } from "@/lib/shipping/dates";
import { normOrderNumber } from "@/lib/shipping/nan-rates";
import {
  estimateNanEdd,
  summarizeNanOrderItems,
  type NanOrderLineInput,
} from "@/lib/shipping/nan-product-summary";
import { rememberNanPackage } from "@/lib/shipping/nan-saved-package";
import {
  buyNanViaAdmin,
  fetchNanLabelPdf,
  isNanShipDate,
  nanBridgeConfigured,
  shouldUseAdminBridgeBuy,
} from "@/lib/shipping/nan-bridge";
import {
  NanShopifyConfigError,
  findNanOrder,
  nanShopifyConfigured,
  purchaseNanLabel,
  readNanPurchase,
  waitNanPurchase,
  type NanPurchaseResult,
} from "@/lib/shipping/nan-shopify-buy";

// Allow the Shopify precheck, the bridge's 105s purchase and Drive bookkeeping.
export const maxDuration = 240;

type LockState = "sending" | "pending" | "bought" | "failed" | "unknown";
interface Lock {
  state: LockState;
  at: string;
  shipDate?: string;
  edd?: string | null;
  resultId?: string;
  rate: { carrier: string; service: string; price: number | null; carrierCode: string; serviceCode: string };
  product?: string;
  qty?: number;
  packageToRemember?: Parameters<typeof rememberNanPackage>[0];
  tracking?: string | null;
  labelUrl?: string | null;
  errors?: string[];
}

const lockKey = (order: string) => `nan_label_buy:${order}`;

async function readLock(order: string): Promise<Lock | null> {
  const row = await prisma.setting.findUnique({ where: { key: lockKey(order) } });
  if (!row) return null;
  try {
    return JSON.parse(row.value) as Lock;
  } catch {
    return null;
  }
}

async function writeLock(order: string, lock: Lock): Promise<void> {
  await prisma.setting.update({
    where: { key: lockKey(order) },
    data: { value: JSON.stringify(lock) },
  });
}

/** Lock updates after the purchase are bookkeeping: a failure is logged,
 *  never turned into an error for a label that may already be bought. */
async function writeLockQuietly(order: string, lock: Lock, expected?: Lock[]): Promise<boolean> {
  try {
    if (expected) {
      const updated = await prisma.setting.updateMany({
        where: { key: lockKey(order), value: { in: expected.map((previous) => JSON.stringify(previous)) } },
        data: { value: JSON.stringify(lock) },
      });
      return updated.count === 1;
    }
    await writeLock(order, lock);
    return true;
  } catch (e) {
    console.error(`[nan-buy] lock update failed for #${order} (${lock.state}):`, e instanceof Error ? e.message : e);
    return false;
  }
}

/** Save the PDF and the plan row after either purchase path confirms success. */
async function finalizeBought(
  order: string,
  lock: Lock,
  label: {
    tracking: string | null;
    trackingUrl: string | null;
    labelUrl: string | null;
    carrier: string;
    service: string;
    price: number | null;
    pdf: Buffer | null;
    pdfError?: string | null;
  },
  shipDate: string,
  notes: string,
  sendingLock?: Lock,
) {
  const { tracking, trackingUrl, carrier, service, price, pdf } = label;
  let labelUrl = label.labelUrl;
  let pdfBase64: string | null = null;
  let driveFileId: string | null = null;
  let driveError = label.pdfError ?? null;
  const labelDate = todayNY();
  const item = {
    edd: lock.edd ?? null,
    deliveryBy: null,
    product: lock.product || `NAN #${order}`,
    qty: lock.qty || 1,
    actualShipDay: shipDate,
    channel: "NAN health",
    channelKind: "Shopify",
  };
  const driveFilename = buildPdfFilename(item);

  if (pdf && pdf.toString("utf8", 0, 5) === "%PDF-") {
    pdfBase64 = pdf.toString("base64");
    try {
      const drive = await uploadLabelPdf({
        folderSegments: buildFolderPath(item).split("/"),
        filename: driveFilename,
        pdf,
      });
      if (drive.ok) {
        labelUrl = drive.result.webViewLink;
        driveFileId = drive.result.fileId;
      } else {
        driveError = drive.reason;
      }
    } catch (e) {
      driveError = e instanceof Error ? e.message : String(e);
    }
  } else if (pdf) {
    driveError = "Shopify returned an invalid label PDF";
  }

  // Our own record, so "bought today" and the order history include NAN.
  try {
    const plan = await prismaBulk.shippingPlan.create({
      data: { date: labelDate, status: "completed" },
    });
    await prismaBulk.shippingPlanItem.create({
      data: {
        planId: plan.id,
        orderNumber: `#${order}`,
        orderId: `shopify:${order}`,
        channel: item.channel,
        channelKind: item.channelKind,
        product: item.product,
        qty: item.qty,
        productType: "Dry",
        carrier,
        service,
        price,
        edd: item.edd,
        status: "bought",
        trackingNumber: tracking,
        labelPdfUrl: labelUrl,
        labelDate,
        physicalShipDate: shipDate,
        actualShipDay: shipDate,
        notes,
      },
    });
  } catch (e) {
    console.error(`[nan-buy] #${order} bought (${tracking}) but the plan row failed:`, e instanceof Error ? e.message : e);
  }

  const { packageToRemember, ...purchaseLock } = lock;
  // POST and a status read can both confirm the same pending purchase.
  // Only the request that records the transition also counts the package.
  const expected = packageToRemember ? (sendingLock ? [lock, sendingLock] : [lock]) : undefined;
  const recorded = await writeLockQuietly(order, {
    ...purchaseLock,
    state: "bought",
    rate: { ...lock.rate, carrier, service, price },
    tracking,
    labelUrl,
    shipDate,
    edd: item.edd,
    product: item.product,
    qty: item.qty,
  }, expected);
  if (packageToRemember && recorded) {
    try {
      after(async () => {
        await rememberNanPackage(packageToRemember);
      });
    } catch {
      console.warn(`[nan-buy] could not schedule package storage for #${order}`);
    }
  }
  return {
    ok: true,
    state: "bought" as const,
    orderNumber: `#${order}`,
    tracking,
    trackingUrl,
    carrier,
    service,
    price,
    labelUrl,
    pdfBase64,
    driveFileId,
    driveError,
    driveFilename,
    productSummary: item.product,
    edd: item.edd,
    shipDate,
  };
}

async function finalize(order: string, lock: Lock, result: NanPurchaseResult, shipDate: string, sendingLock?: Lock) {
  const label = result.labels.find((l) => l.trackingNumber) ?? result.labels[0] ?? null;
  const labelUrl = label?.pdfUrl ?? null;
  let pdf: Buffer | null = null;
  let pdfError: string | null = null;
  if (labelUrl) {
    try {
      const res = await fetch(labelUrl, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) pdf = Buffer.from(await res.arrayBuffer());
      else pdfError = `label PDF download: HTTP ${res.status}`;
    } catch (e) {
      pdfError = e instanceof Error ? e.message : String(e);
    }
  }

  return finalizeBought(order, lock, {
    ...lock.rate,
    tracking: label?.trackingNumber ?? null,
    trackingUrl: label?.trackingUrl ?? null,
    labelUrl,
    pdf,
    pdfError,
  }, shipDate, "Bought via Shopify shippingLabelPurchase", sendingLock);
}

export async function POST(request: NextRequest) {
  const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const order = normOrderNumber(b?.orderNumber);
  const carrierCode = String(b?.carrierCode ?? "").trim();
  const serviceCode = String(b?.serviceCode ?? "").trim();
  const carrier = String(b?.carrier ?? "").trim() || carrierCode;
  const service = String(b?.service ?? "").trim() || serviceCode;
  const rawPkg = (b?.pkg ?? {}) as Record<string, unknown>;
  const l = Number(rawPkg.l), w = Number(rawPkg.w), h = Number(rawPkg.h), weightLb = Number(rawPkg.weight_lb);
  if (!order || !carrier || !service || ![l, w, h, weightLb].every((n) => Number.isFinite(n) && n > 0)) {
    return NextResponse.json(
      { error: "orderNumber, carrier, service and pkg {l,w,h,weight_lb} are required" },
      { status: 400 },
    );
  }
  const pkg = { l, w, h, weight_lb: weightLb };
  const packingSignature = typeof b?.packingSignature === "string" ? b.packingSignature.trim() : undefined;
  const sku = typeof b?.sku === "string" ? b.sku.trim() : undefined;
  const bridgeConfigured = nanBridgeConfigured();
  const shopifyApiConfigured = nanShopifyConfigured();
  if (!bridgeConfigured && (/^fedex/i.test(carrierCode) || /^fedex/i.test(carrier))) {
    return NextResponse.json(
      { error: "Shopify's label API can't buy FedEx — buy this one in Shopify admin.", code: "FEDEX_NOT_SUPPORTED" },
      { status: 400 },
    );
  }

  const effectiveShipDate = isNanShipDate(b?.shipDate) ? b.shipDate : todayNY();
  const edd = isNanShipDate(b?.edd)
    ? b.edd
    : estimateNanEdd(effectiveShipDate, typeof b?.etaText === "string" ? b.etaText : null);
  const legacyProduct = typeof b?.product === "string" ? b.product.trim() : "";
  const legacyQty = Number(b?.qty);
  const items: NanOrderLineInput[] | undefined = Array.isArray(b?.items) && b.items.length > 0
    ? b.items
    : legacyProduct ? [{ productTitle: legacyProduct, quantity: legacyQty || 1 }] : undefined;
  const summary = items ? summarizeNanOrderItems(items) : null;
  const expectedPrice = b?.price == null ? NaN : Number(b.price);
  const lock: Lock = {
    state: "sending",
    at: new Date().toISOString(),
    shipDate: effectiveShipDate,
    edd,
    rate: {
      carrier,
      service,
      price: Number.isFinite(expectedPrice) ? expectedPrice : null,
      carrierCode,
      serviceCode,
    },
    product: summary?.label || legacyProduct || `NAN #${order}`,
    qty: summary?.totalUnits || (Number.isFinite(legacyQty) && legacyQty ? legacyQty : 1),
    ...(packingSignature || sku ? { packageToRemember: { packingSignature, sku, pkg, items } } : {}),
  };

  let shopifyOrderId = String(b?.shopifyOrderId ?? "").trim() || null;
  let destCountry = String(b?.destCountry ?? "").trim() || null;
  let useAdminBridge: boolean;
  let fulfillmentOrderId = "";
  try {
    // 1. Our lock: a purchase that is running, done or of unknown outcome blocks.
    const prev = await readLock(order);
    if (prev && prev.state !== "failed") {
      return NextResponse.json(
        {
          error:
            prev.state === "bought"
              ? `Already bought here: ${prev.rate.carrier} ${prev.rate.service}, tracking ${prev.tracking ?? "?"}.`
              : `A purchase for #${order} is ${prev.state === "unknown" ? "of unknown outcome" : "in progress"} — check the order in Shopify, do not buy again.`,
          code: "ALREADY_ATTEMPTED",
          state: prev.state,
          tracking: prev.tracking ?? null,
        },
        { status: 409 },
      );
    }

    if (!shopifyOrderId || !destCountry) {
      const snapshot = await prisma.nanRateSnapshot.findUnique({
        where: { orderNumber: order },
        select: { shopifyOrderId: true, destJson: true },
      });
      shopifyOrderId ??= snapshot?.shopifyOrderId ?? null;
      if (!destCountry && snapshot?.destJson) {
        const dest = JSON.parse(snapshot.destJson) as { country?: unknown } | null;
        if (typeof dest?.country === "string") destCountry = dest.country;
      }
    }
    useAdminBridge =
      shouldUseAdminBridgeBuy({ carrierCode, carrier, destCountry, shopifyApiConfigured }) ||
      !carrierCode ||
      !serviceCode;
    if (useAdminBridge && !bridgeConfigured) {
      return NextResponse.json(
        { error: "The NAN Shopify Admin bridge is not configured for this purchase.", code: "NOT_CONFIGURED" },
        { status: 503 },
      );
    }
    if (!useAdminBridge && (!carrierCode || !serviceCode)) {
      return NextResponse.json(
        { error: "carrierCode and serviceCode are required for the Shopify label API" },
        { status: 400 },
      );
    }

    // 2. Shopify: still open, no label on it.
    if (shopifyApiConfigured) {
      const so = await findNanOrder(order);
      if (!so) {
        return NextResponse.json({ error: `NAN order #${order} not found in Shopify` }, { status: 404 });
      }
      if (so.trackingNumbers.length > 0 || !so.openFulfillmentOrderId) {
        return NextResponse.json(
          {
            error: `#${order} already has a label / is ${so.displayFulfillmentStatus.toLowerCase()} in Shopify${so.trackingNumbers.length ? ` (tracking ${so.trackingNumbers.join(", ")})` : ""}.`,
            code: "ALREADY_FULFILLED",
          },
          { status: 409 },
        );
      }
      fulfillmentOrderId = so.openFulfillmentOrderId;
      // Bind the bridge call to the same order that passed the Shopify check.
      shopifyOrderId = so.shopifyOrderId ?? shopifyOrderId;
    }

    // 3. Take the lock BEFORE spending money. If this write fails we stop.
    if (prev) {
      const taken = await prisma.setting.updateMany({
        where: { key: lockKey(order), value: JSON.stringify(prev) },
        data: { value: JSON.stringify(lock) },
      });
      if (taken.count !== 1) {
        return NextResponse.json({ error: "Another purchase for this order just started", code: "ALREADY_ATTEMPTED" }, { status: 409 });
      }
    } else {
      await prisma.setting.create({ data: { key: lockKey(order), value: JSON.stringify(lock) } });
    }
  } catch (e) {
    if (e instanceof NanShopifyConfigError) {
      return NextResponse.json({ error: e.message, code: "NOT_CONFIGURED" }, { status: 503 });
    }
    const unique = (e as { code?: string })?.code === "P2002";
    return NextResponse.json(
      {
        error: unique
          ? "Another purchase for this order just started"
          : `Nothing was bought — couldn't check or lock the order: ${e instanceof Error ? e.message.split("\n").pop() : e}`,
        code: unique ? "ALREADY_ATTEMPTED" : "PRECHECK_FAILED",
      },
      { status: unique ? 409 : 503 },
    );
  }

  // 4. The purchase — sent once, never re-sent.
  if (useAdminBridge) {
    const result = await buyNanViaAdmin({
      orderNumber: order,
      shopifyOrderId,
      carrier,
      service,
      carrierCode: carrierCode || undefined,
      serviceCode: serviceCode || undefined,
      expectedPrice: lock.rate.price,
      pkg,
      shipDate: effectiveShipDate,
    });
    if (result.outcome === "bought") {
      const pdf = result.pdfBase64 ? Buffer.from(result.pdfBase64, "base64") : null;
      return NextResponse.json(await finalizeBought(
        order, lock, { ...result, pdf }, effectiveShipDate, "Bought via Shopify Admin Bridge",
      ));
    }
    if (result.outcome === "refused") {
      await writeLockQuietly(order, { ...lock, state: "failed", errors: [result.error] });
      return NextResponse.json({ error: result.error, code: result.code }, { status: 422 });
    }
    await writeLockQuietly(order, { ...lock, state: "unknown", errors: [result.error] });
    return NextResponse.json(
      {
        error: "Shopify didn't confirm — label may or may not be bought. Check Shopify before retrying.",
        code: "OUTCOME_UNKNOWN",
      },
      { status: 502 },
    );
  }

  let sent: Awaited<ReturnType<typeof purchaseNanLabel>>;
  try {
    sent = await purchaseNanLabel({
      fulfillmentOrderId,
      carrierCode,
      serviceCode,
      pkg: { l, w, h, weightLb },
      shipDate: effectiveShipDate,
    });
  } catch (e) {
    await writeLockQuietly(order, { ...lock, state: "unknown", errors: [String(e instanceof Error ? e.message : e)] });
    return NextResponse.json(
      {
        error: "Shopify didn't answer — the label may or may not be bought. Do NOT buy again: check the order in Shopify first.",
        code: "OUTCOME_UNKNOWN",
      },
      { status: 502 },
    );
  }
  if ("errors" in sent) {
    await writeLockQuietly(order, { ...lock, state: "failed", errors: sent.errors });
    return NextResponse.json(
      { error: `Shopify refused, nothing bought: ${sent.errors.join("; ")}`, code: "REFUSED", errors: sent.errors },
      { status: 422 },
    );
  }

  const pending: Lock = { ...lock, state: "pending", resultId: sent.resultId };
  await writeLockQuietly(order, pending);
  const result = await waitNanPurchase(sent.resultId, 40_000);
  if (result.status === "PURCHASED") {
    return NextResponse.json(await finalize(order, pending, result, effectiveShipDate, lock));
  }
  if (result.status === "PURCHASE_FAILED") {
    await writeLockQuietly(order, { ...pending, state: "failed", errors: result.errors });
    return NextResponse.json(
      { error: `Shopify couldn't buy the label, nothing charged: ${result.errors.join("; ") || "no reason given"}`, code: "PURCHASE_FAILED" },
      { status: 422 },
    );
  }
  return NextResponse.json(
    { ok: true, state: "pending", message: "Shopify is still processing the purchase — check again in a minute.", orderNumber: `#${order}` },
    { status: 202 },
  );
}

export async function GET(request: NextRequest) {
  if (request.nextUrl.searchParams.has("config")) {
    const bridgeConfigured = nanBridgeConfigured();
    return NextResponse.json({
      configured: nanShopifyConfigured(),
      bridgeConfigured,
      supportsAllCarriers: bridgeConfigured,
    });
  }
  const order = normOrderNumber(request.nextUrl.searchParams.get("order"));
  if (!order) return NextResponse.json({ error: "order is required" }, { status: 400 });
  const reconcileParam = request.nextUrl.searchParams.get("reconcile");
  const reconcile = reconcileParam === "1" || reconcileParam === "true";
  try {
    const lock = await readLock(order);
    if (!lock) {
      return NextResponse.json(
        reconcile
          ? { ok: true, reconciled: false, state: "unlocked", verifiedUnfulfilled: true, message: "No purchase lock on this order — ready to buy." }
          : { state: null },
      );
    }
    if (lock.state === "pending" && lock.resultId) {
      const result = await readNanPurchase(lock.resultId);
      if (result.status === "PURCHASED") {
        return NextResponse.json(await finalize(order, lock, result, lock.shipDate ?? todayNY()));
      }
      if (result.status === "PURCHASE_FAILED") {
        await writeLockQuietly(order, { ...lock, state: "failed", errors: result.errors });
        return NextResponse.json({ state: "failed", errors: result.errors });
      }
    }
    if (reconcile) {
      if (lock.state === "failed") {
        return NextResponse.json({
          ok: true,
          reconciled: false,
          state: "unlocked",
          verifiedUnfulfilled: true,
          message: "Order is already unlocked — safe to buy.",
        });
      }
      if (lock.state === "bought") {
        return NextResponse.json({
          ok: true,
          reconciled: false,
          state: "bought",
          orderNumber: `#${order}`,
          tracking: lock.tracking ?? null,
          labelUrl: lock.labelUrl ?? null,
          carrier: lock.rate.carrier,
          service: lock.rate.service,
          price: lock.rate.price,
          shipDate: lock.shipDate ?? null,
          edd: lock.edd ?? null,
        });
      }
      if (lock.state === "unknown" || lock.state === "sending") {
        if (!nanShopifyConfigured()) {
          return NextResponse.json(
            { error: "Shopify Admin API is not configured to verify this order.", code: "NOT_CONFIGURED" },
            { status: 503 },
          );
        }
        const so = await findNanOrder(order);
        if (!so) {
          return NextResponse.json({ error: `NAN order #${order} not found in Shopify` }, { status: 404 });
        }
        if (so.trackingNumbers.length > 0) {
          const tracking = so.trackingNumbers[0];
          const claimed: Lock = {
            ...lock,
            state: "bought",
            tracking,
          };
          // Atomically claim the reconciliation transition BEFORE PDF fetch / Drive upload / DB row
          // so concurrent checks or an in-flight POST can never create duplicate Drive files or plan rows.
          const won = await writeLockQuietly(order, claimed, [lock]);
          if (!won) {
            const fresh = await readLock(order);
            return NextResponse.json({
              ok: fresh?.state === "bought",
              reconciled: false,
              state: fresh?.state ?? lock.state,
              orderNumber: `#${order}`,
              tracking: fresh?.tracking ?? tracking,
              labelUrl: fresh?.labelUrl ?? null,
              carrier: fresh?.rate.carrier ?? lock.rate.carrier,
              service: fresh?.rate.service ?? lock.rate.service,
              price: fresh?.rate.price ?? lock.rate.price,
              shipDate: fresh?.shipDate ?? lock.shipDate ?? null,
              edd: fresh?.edd ?? lock.edd ?? null,
            });
          }
          let pdf: Buffer | null = null;
          let labelUrl: string | null = null;
          let pdfError: string | null = null;
          if (nanBridgeConfigured()) {
            try {
              const fetched = await fetchNanLabelPdf(order);
              pdf = Buffer.from(fetched.pdfBase64, "base64");
              labelUrl = fetched.labelUrl;
            } catch (e) {
              pdfError = e instanceof Error ? e.message : String(e);
            }
          }
          const finalized = await finalizeBought(
            order,
            claimed,
            {
              ...lock.rate,
              tracking,
              trackingUrl: null,
              labelUrl,
              pdf,
              pdfError,
            },
            lock.shipDate ?? todayNY(),
            "Reconciled from Shopify Admin after unknown purchase outcome",
            claimed,
          );
          return NextResponse.json({ ...finalized, reconciled: true });
        }
        // Wait well past Vercel maxDuration (240s) for `sending` and well past the 110s bridge worker for `unknown`
        // so reconciliation can never unlock an in-flight purchase.
        const minWaitMs = lock.state === "sending" ? 300_000 : 180_000;
        const ageMs = Date.now() - Date.parse(lock.at);
        if (!Number.isFinite(ageMs) || ageMs < minWaitMs) {
          const waitMin = Math.ceil(minWaitMs / 60_000);
          return NextResponse.json({
            ok: false,
            reconciled: false,
            state: lock.state,
            message: `Purchase attempt is under ${waitMin} min old — wait a moment before checking Shopify again.`,
          });
        }
        if (so.displayFulfillmentStatus.toUpperCase() === "UNFULFILLED" && so.openFulfillmentOrderId) {
          const updated = await writeLockQuietly(
            order,
            {
              ...lock,
              state: "failed",
              errors: ["Verified in Shopify: no label was bought — safe to retry."],
            },
            [lock],
          );
          if (!updated) {
            return NextResponse.json(
              { error: "Order state changed while checking Shopify — refresh and try again." },
              { status: 409 },
            );
          }
          return NextResponse.json({
            ok: true,
            reconciled: true,
            state: "unlocked",
            verifiedUnfulfilled: true,
            message: "Verified in Shopify: no label was bought — safe to buy now.",
          });
        }
        return NextResponse.json({
          ok: false,
          reconciled: false,
          state: lock.state,
          message: `Shopify shows status ${so.displayFulfillmentStatus} with no tracking — inspect the order in Shopify before retrying.`,
        });
      }
    }
    return NextResponse.json({
      state: lock.state,
      tracking: lock.tracking ?? null,
      labelUrl: lock.labelUrl ?? null,
      shipDate: lock.shipDate ?? null,
      rate: lock.rate,
      errors: lock.errors ?? [],
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
