export interface NanOrderLineInput {
  productTitle?: string | null;
  title?: string | null;
  variantTitle?: string | null;
  sku?: string | null;
  quantity?: number | null;
}

export interface NanProductSummary {
  label: string;
  totalUnits: number;
  breakdown: Array<{ name: string; count: number }>;
}

const CORE_PRODUCTS = [
  { name: "Magnesium", title: /\bmagnesium\b/i, sku: /\bMAG\b/i },
  { name: "Vit C", title: /\b(?:vitamin|vit)\s*c\b|\bliposomal\b/i, sku: /\b(?:VIT-?C|C-90)\b/i },
  { name: "Vit D3-K2", title: /\bd3[\s+\-&/]*(?:and\s*)?k2\b|\b(?:vitamin|vit)\s*d3\b/i, sku: /\b(?:D3-?K2|D3)\b/i },
  { name: "Omega-3", title: /\bomega[\s-]*3\b|\bkrill\b/i, sku: /\b(?:OMEGA|KRILL)\b/i },
];

const FULL_SET = /\b(?:4[\s-]*in[\s-]*1|all[\s-]*4|complete\s*(?:(?:wellness|health|supplement|daily)\s*)?(?:bundle|set|kit|pack)|(?:full|family|essentials?|starter|ultimate)\s*(?:bundle|set|kit)|variety\s*(?:bundle|set|pack)|core\s*4|4\s*products?|four\s*(?:pack|set|bundle|products?))\b/i;

const TITLE_PACK = /\b([2-9]|1[0-2])\s*-?\s*(?:pack|bottles?|pouches?|jars?|units?|ct\s*pack)\b|\b(?:pack\s*of\s*|set\s*of\s*|bundle\s*of\s*|x)([2-9]|1[0-2])\b/i;
const SKU_PACK = /-([2-9]|1[0-2])(?:PK|PACK)$/i;

function cleanUnknownName(value: string): string {
  return value
    .replace(/\bDietary Supplement\b/gi, "")
    .replace(/\([^)]*\b\d+(?:\.\d+)?\s*(?:g|kg|mg|ml|oz|lb|fl\s*oz)\b[^)]*\)/gi, "")
    .replace(TITLE_PACK, "")
    .replace(SKU_PACK, "")
    .replace(/[/\\:*?"<>|]/g, " ")
    .replace(/\b(?:bundle|pack)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s-]+$/g, "")
    .slice(0, 32)
    .trimEnd();
}

export function summarizeNanOrderItems(items: NanOrderLineInput[]): NanProductSummary {
  const counts = new Map<string, number>();
  const unknownNames = new Map<string, string>();

  for (const line of items) {
    if (!line || typeof line !== "object" || Array.isArray(line)) continue;

    const titles = [line.productTitle, line.title, line.variantTitle]
      .filter((value): value is string => typeof value === "string" && !!value.trim());
    const sku = typeof line.sku === "string" ? line.sku.trim().replace(/_/g, "-") : "";
    const titleSources = [...titles, sku];
    const quantity = typeof line.quantity === "number" && Number.isFinite(line.quantity)
      ? Math.max(1, Math.round(line.quantity))
      : 1;
    const matched = CORE_PRODUCTS.filter((product) =>
      titleSources.some((part) => product.title.test(part)) || product.sku.test(sku),
    );
    const isFullSet = matched.length <= 1 && titleSources.some((part) => FULL_SET.test(part.replace(/-/g, " ")));
    let names = (isFullSet ? CORE_PRODUCTS : matched).map((product) => product.name);
    let units = quantity;

    if (names.length <= 1) {
      const pack = titleSources.map((part) => part.match(TITLE_PACK)).find((match) => match !== null);
      units *= Number(pack?.[1] ?? pack?.[2] ?? sku.match(SKU_PACK)?.[1] ?? 1);
    }

    if (names.length === 0) {
      const name = titleSources.map(cleanUnknownName).find(Boolean) || "Unknown product";
      const key = name.toLowerCase();
      const displayName = unknownNames.get(key) ?? name;
      unknownNames.set(key, displayName);
      names = [displayName];
    }

    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + units);
  }

  const breakdown = [...CORE_PRODUCTS.map(({ name }) => name), ...unknownNames.values()]
    .filter((name) => counts.has(name))
    .map((name) => ({ name, count: counts.get(name)! }));
  const totalUnits = breakdown.reduce((total, { count }) => total + count, 0) || 1;
  const label = breakdown.length >= 2
    ? breakdown.map(({ count, name }) => `${count}x ${name}`).join(" + ")
    : breakdown[0]?.name ?? "";
  return { label, totalUnits, breakdown };
}

export function estimateNanEdd(shipDate: string, etaText?: string | null): string | null {
  const eta = etaText?.trim().match(/^(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?\s*(?:days?|d\.?|дн\.?|день|дня|дней)?$/i);
  if (!eta || !/^\d{4}-\d{2}-\d{2}$/.test(shipDate)) return null;

  const first = Number(eta[1]);
  const days = Number(eta[2] ?? eta[1]);
  const date = new Date(`${shipDate}T00:00:00Z`);
  if (first < 1 || days < first || days > 30 || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== shipDate) return null;

  date.setUTCDate(date.getUTCDate() + days);
  return date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : null;
}
