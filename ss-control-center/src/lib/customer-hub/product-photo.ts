/**
 * The main photo of what the buyer bought, by ASIN — so the owner sees at a
 * glance which product a case is about (his request, 2026-11-29).
 *
 * Our own listing mirrors answer first. About half of the products buyers
 * write about are not in them, so the rest is asked from Amazon's catalogue:
 * one read-only call per product, remembered. A product Amazon has no photo
 * for is asked again a day later; a call that failed or took too long is not
 * remembered at all.
 */
import { prisma } from "@/lib/prisma";
import { getCatalogContent } from "@/lib/amazon/growth/catalog";

const KEY_PREFIX = "cs_product_photo_v1:";
const MISS_TTL_MS = 24 * 3600_000;
/** The card must not hang on Amazon: a slow answer is taken on the next opening. */
const CATALOG_WAIT_MS = 3000;
const ASIN_RE = /^[A-Z0-9]{10}$/;

interface Remembered {
  url: string | null;
  at: string;
}

function parse(value: string | undefined): Remembered | null {
  try {
    const v = value ? (JSON.parse(value) as Remembered) : null;
    return v && typeof v.at === "string" ? v : null;
  } catch {
    return null;
  }
}

export async function productPhoto(asin: string | null | undefined, storeIndex: number | null | undefined, now = new Date()): Promise<string | null> {
  if (!asin || !ASIN_RE.test(asin)) return null;
  const where = { asin, mainImageUrl: { not: null } };
  const mirrored =
    (await prisma.amazonListingHealthItem.findFirst({ where, select: { mainImageUrl: true } })) ||
    (await prisma.amazonListingSnapshot.findFirst({ where, orderBy: { capturedAt: "desc" }, select: { mainImageUrl: true } }));
  if (mirrored?.mainImageUrl) return mirrored.mainImageUrl;

  const key = KEY_PREFIX + asin;
  const remembered = parse((await prisma.setting.findUnique({ where: { key } }))?.value);
  if (remembered?.url) return remembered.url;
  if (remembered && now.getTime() - Date.parse(remembered.at) < MISS_TTL_MS) return null;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<"slow">((resolve) => {
    timer = setTimeout(() => resolve("slow"), CATALOG_WAIT_MS);
  });
  const found = await Promise.race([getCatalogContent(storeIndex || 1, asin), slow]);
  clearTimeout(timer);
  // null = the call failed, "slow" = it has not answered yet: neither is an answer.
  if (!found || found === "slow") return null;
  const url = found.mainImageUrl && /^https:\/\//.test(found.mainImageUrl) ? found.mainImageUrl : null;
  const value = JSON.stringify({ url, at: now.toISOString() } satisfies Remembered);
  await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } }).catch(() => undefined);
  return url;
}
