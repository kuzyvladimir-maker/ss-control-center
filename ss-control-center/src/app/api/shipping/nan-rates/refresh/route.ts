/**
 * POST /api/shipping/nan-rates/refresh {order, shopifyOrderId?, package?, shipDate?, packingSignature?, sku?}
 * Re-quote in Shopify now, or queue a refresh for the collector if unavailable.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  isNanShipDate,
  nanBridgeConfigured,
  quoteNanLive,
  type NanBridgePackage,
  type NanLiveQuoteResponse,
} from "@/lib/shipping/nan-bridge";
import { normOrderNumber, normalizeNanRates } from "@/lib/shipping/nan-rates";
import { lookupSavedNanPackage } from "@/lib/shipping/nan-saved-package";

export const maxDuration = 60;

function cleanPackage(p: unknown): NanBridgePackage | undefined {
  if (!p || typeof p !== "object") return undefined;
  const o = p as Record<string, unknown>;
  const n = (k: string) => Number(o[k]);
  const pkg = { l: n("l"), w: n("w"), h: n("h"), weight_lb: n("weight_lb") };
  return Object.values(pkg).every((v) => Number.isFinite(v) && v > 0)
    ? pkg
    : undefined;
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const orderNumber = normOrderNumber(body?.order);
  if (!orderNumber) {
    return NextResponse.json({ error: "order is required" }, { status: 400 });
  }
  const shipDate = body?.shipDate;
  if (shipDate != null && !isNanShipDate(shipDate)) {
    return NextResponse.json({ error: "shipDate must be a valid YYYY-MM-DD date" }, { status: 400 });
  }
  const shopifyOrderId = body?.shopifyOrderId ? String(body.shopifyOrderId) : undefined;
  const pkg = cleanPackage(body?.package);
  if (body?.package != null && !pkg) {
    return NextResponse.json({ error: "package must have positive l, w, h and weight_lb" }, { status: 400 });
  }
  const packageOverrideJson = pkg ? JSON.stringify(pkg) : undefined;
  const packingSignature = typeof body?.packingSignature === "string" ? body.packingSignature.trim() : undefined;
  const sku = typeof body?.sku === "string" ? body.sku.trim() : undefined;

  let bridgeError: string | undefined;
  if (nanBridgeConfigured()) {
    const previous = !pkg || !shopifyOrderId
      ? await prisma.nanRateSnapshot.findUnique({
          where: { orderNumber },
          select: { packageOverrideJson: true, shopifyOrderId: true },
        })
      : null;
    const knownOrderId = shopifyOrderId ?? previous?.shopifyOrderId;
    let savedPkg: NanBridgePackage | undefined;
    if (!pkg && previous?.packageOverrideJson) {
      try {
        savedPkg = cleanPackage(JSON.parse(previous.packageOverrideJson));
      } catch {
        console.warn(`[nan-rates/refresh] Invalid package override for #${orderNumber}`);
      }
    }
    const rememberedPkg = !pkg && !savedPkg && (packingSignature || sku)
      ? await lookupSavedNanPackage({ packingSignature, sku })
      : null;
    let res: NanLiveQuoteResponse | undefined;
    try {
      const quote = await quoteNanLive({
        orderNumber,
        shopifyOrderId: knownOrderId,
        pkg: pkg ?? savedPkg ?? rememberedPkg ?? undefined,
        shipDate,
      });
      if (normOrderNumber(quote.order_name) !== orderNumber) {
        throw new Error("NAN live quote returned a different order");
      }
      res = quote;
    } catch (e) {
      bridgeError = e instanceof Error ? e.message : String(e);
    }
    if (res) {
      const capturedAt = new Date(res.captured_at);
      const rates = normalizeNanRates(res.rates);
      const liveOrderId = res.shopify_order_id == null ? knownOrderId ?? null : String(res.shopify_order_id);
      const dest = res.dest ?? null;
      const quotedPkg = res.package ?? null;
      const data = {
        capturedAt,
        shopifyOrderId: liveOrderId,
        destJson: dest ? JSON.stringify(dest) : null,
        packageJson: quotedPkg ? JSON.stringify(quotedPkg) : null,
        ratesJson: JSON.stringify(rates),
        refreshRequestedAt: null,
        ...(packageOverrideJson ? { packageOverrideJson } : {}),
      };
      await prisma.nanRateSnapshot.upsert({
        where: { orderNumber },
        create: { orderNumber, ...data },
        update: data,
      });
      return NextResponse.json({
        ok: true,
        live: true,
        orderNumber,
        shipDate: res.ship_date ?? shipDate ?? null,
        snapshot: {
          orderNumber,
          shopifyOrderId: liveOrderId,
          capturedAt: capturedAt.toISOString(),
          refreshRequestedAt: null,
          dest,
          pkg: quotedPkg,
          rates,
        },
      });
    }
  }

  const now = new Date();
  await prisma.nanRateSnapshot.upsert({
    where: { orderNumber },
    create: {
      orderNumber,
      refreshRequestedAt: now,
      shopifyOrderId: shopifyOrderId ?? null,
      packageOverrideJson: packageOverrideJson ?? null,
    },
    update: {
      refreshRequestedAt: now,
      ...(shopifyOrderId ? { shopifyOrderId } : {}),
      ...(packageOverrideJson ? { packageOverrideJson } : {}),
    },
  });
  return NextResponse.json({
    ok: true,
    live: false,
    orderNumber,
    refreshRequestedAt: now.toISOString(),
    ...(bridgeError ? { bridgeError } : {}),
  });
}
