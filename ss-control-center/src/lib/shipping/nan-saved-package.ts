import { prisma } from "@/lib/prisma";
import { resolveBoxDimensions } from "./box-presets";
import { computeFedexWeight } from "./fedex-weight";
import type { NanBridgePackage } from "./nan-bridge";
import { summarizeNanOrderItems, type NanOrderLineInput } from "./nan-product-summary";

interface PackageKey {
  packingSignature?: string | null;
  sku?: string | null;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function parseSavedBoxSize(boxSize: string | null | undefined): { l: number; w: number; h: number } | null {
  const dimensions = resolveBoxDimensions(boxSize);
  if (!dimensions) return null;
  const { length: l, width: w, height: h } = dimensions;
  return [l, w, h].every(isPositiveNumber) ? { l, w, h } : null;
}

export async function lookupSavedNanPackage(input: PackageKey): Promise<NanBridgePackage | null> {
  const signature = input.packingSignature?.trim();
  const sku = input.sku?.trim();
  try {
    if (signature) {
      const profile = await prisma.packingProfile.findUnique({ where: { signature } });
      const dimensions = parseSavedBoxSize(profile?.boxSize);
      if (dimensions && isPositiveNumber(profile?.weight)) {
        return { ...dimensions, weight_lb: profile.weight };
      }
    } else if (sku) {
      const saved = await prisma.skuShippingData.findUnique({ where: { sku } });
      if (saved) {
        const { length: l, width: w, height: h, weight: weight_lb } = saved;
        if (isPositiveNumber(l) && isPositiveNumber(w) && isPositiveNumber(h) && isPositiveNumber(weight_lb)) {
          return { l, w, h, weight_lb };
        }
      }
    }
  } catch (error) {
    console.warn("[nan-saved-package] lookup failed", error instanceof Error ? error.name : "Unknown error");
  }
  return null;
}

export async function rememberNanPackage(input: PackageKey & {
  pkg: NanBridgePackage;
  items?: Pick<NanOrderLineInput, "productTitle" | "title" | "quantity">[];
}): Promise<void> {
  try {
    const { pkg, items } = input;
    if (![pkg.l, pkg.w, pkg.h, pkg.weight_lb].every(isPositiveNumber)) return;
    const signature = input.packingSignature?.trim();
    const sku = input.sku?.trim();
    const weight = pkg.weight_lb;
    const weightFedex = computeFedexWeight(weight);

    if (signature) {
      const boxSize = `${pkg.l}x${pkg.w}x${pkg.h}`;
      const totalQty = items?.reduce((total, item) => {
        const quantity = item?.quantity;
        return total + (isPositiveNumber(quantity) ? Math.max(1, Math.round(quantity)) : 1);
      }, 0) || 1;
      await prisma.packingProfile.upsert({
        where: { signature },
        create: {
          signature,
          boxSize,
          weight,
          weightFedex,
          itemCount: items?.length || 1,
          totalQty,
          description: summarizeNanOrderItems(items ?? []).label.slice(0, 240) || null,
          source: "nan-buy",
        },
        update: { boxSize, weight, weightFedex, usedCount: { increment: 1 }, lastUsedAt: new Date() },
      });
    } else if (sku) {
      const dimensions = { length: pkg.l, width: pkg.w, height: pkg.h, weight, weightFedex };
      await prisma.skuShippingData.upsert({
        where: { sku },
        create: {
          sku,
          productTitle: items?.[0]?.productTitle ?? items?.[0]?.title ?? null,
          marketplace: "Shopify",
          category: "Dry",
          ...dimensions,
          sampleCount: 1,
        },
        update: { ...dimensions, sampleCount: { increment: 1 } },
      });
    }
  } catch (error) {
    console.warn("[nan-saved-package] save failed", error instanceof Error ? error.name : "Unknown error");
  }
}
