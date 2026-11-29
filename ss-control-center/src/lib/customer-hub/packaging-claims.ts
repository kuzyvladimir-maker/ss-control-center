/**
 * What a buyer reply may say about our cold packaging — pure, no DB.
 *
 * Owner ruling E4 (2026-11-29). True and allowed: by OUR OWN tests (not a
 * third-party laboratory) the packaging holds the required temperature for
 * 48 hours in summer and 72 hours in winter; with extra ice, for northern
 * states, up to 96 hours. Never "laboratory tested", never a guarantee.
 */

// ════════════════════════════════════════════════════════════════════════
// THE ONE PLACE FOR THE HOURS AND THE SEASON RULE. Change them here only.
//
// The owner gave the figures but did not define the seasons by month. Until he
// does: 48 hours is the default all year, and 72 hours applies only to
// shipments handed to the carrier in December, January or February.
// ════════════════════════════════════════════════════════════════════════
export const PACKAGING_HOLD_CLAIM = {
  /** Whose tests these are. Never present them as laboratory results. */
  testedBy: "our own tests",
  /** Default ("summer") figure, used for every month not listed as winter. */
  defaultHours: 48,
  /** Winter figure. */
  winterHours: 72,
  /** Ship months counted as winter (1 = January). ASSUMPTION, see above. */
  winterShipMonths: [12, 1, 2] as readonly number[],
  /** With extra ice for northern states. Usable only when the owner confirms
   *  on the card that extra ice was packed — the hub has no such fact. */
  extraIceNorthernHours: 96,
} as const;

export interface PackagingHold {
  hours: number;
  season: "winter" | "default";
}

/** Hours the packaging claim may name for a shipment handed over on `shipDate`. */
export function packagingHoldHours(shipDate: string | null | undefined): PackagingHold {
  const month = shipDate && /^\d{4}-\d{2}/.test(shipDate) ? Number(shipDate.slice(5, 7)) : null;
  return month !== null && PACKAGING_HOLD_CLAIM.winterShipMonths.includes(month)
    ? { hours: PACKAGING_HOLD_CLAIM.winterHours, season: "winter" }
    : { hours: PACKAGING_HOLD_CLAIM.defaultHours, season: "default" };
}

/** The one approved sentence. */
export function packagingClaimSentence(hours: number): string {
  return `In our own tests, this insulated packaging holds the required temperature for up to ${hours} hours.`;
}

/**
 * Instruction for the writer: the sentence it may use, or why it may not name
 * an hours figure for this shipment. The figure is offered only when the
 * parcel was in the carrier's hands for no longer than it — naming 48 hours
 * for a 60-hour trip would argue against ourselves.
 */
export function packagingClaimForPrompt(shipDate: string | null | undefined, transitHours: number | null | undefined): string {
  const hold = packagingHoldHours(shipDate);
  const head = `PACKAGING CLAIM (owner, 2026-11-29): never "laboratory tested", never a guarantee, never an invented number of gel packs or a packaging type that is not in CONTEXT.`;
  if (transitHours === null || transitHours === undefined)
    return `${head} Transit hours are not known for this order — do NOT name any hours figure for the packaging.`;
  if (transitHours > hold.hours)
    return `${head} Transit was about ${transitHours} hours, longer than the ${hold.hours}-hour figure — do NOT name any hours figure for the packaging.`;
  return `${head} Transit was about ${transitHours} hours. You MAY use this exact sentence once, as a fact and not as a verdict on the product: "${packagingClaimSentence(hold.hours)}" No other hours figure is allowed (the ${PACKAGING_HOLD_CLAIM.extraIceNorthernHours}-hour figure needs the owner's confirmation that extra ice was packed).`;
}

const LAB_RE = /\blab(?:oratory)?[- ]?(?:test(?:ed|ing|s)?|certified|proven|verified)\b|\blaboratory\b|\bthird[- ]party (?:test|lab)/i;
const GUARANTEE_RE =
  /\bguarantee[ds]?\b[^.!?\n]{0,70}\b(?:temperature|frozen|cold|chilled|fresh|hours?)\b|\b(?:temperature|frozen|cold|chilled)\b[^.!?\n]{0,70}\bguarantee[ds]?\b/i;
const HOURS_CLAIM_RE =
  /\b(?:maintain|hold|keep|stay|remain|last|design|test|rate|protect)\w*\b[^.!?\n]{0,90}?\b(\d{2,3})\s*-?\s*hours?\b/gi;

/** Violations of the packaging-claim rule in a buyer text. Empty = clean. */
export function packagingClaimViolations(
  text: string,
  shipDate: string | null | undefined,
  opts: { extraIceConfirmed?: boolean } = {}
): string[] {
  const out: string[] = [];
  // "A-to-z Guarantee" is Amazon's programme, not a promise about temperature.
  const body = (text || "").replace(/a[- ]to[- ]z\s+guarantee/gi, "A-to-z programme");
  if (LAB_RE.test(body)) out.push('packaging claim says "laboratory tested" — the tests are our own (owner E4)');
  if (GUARANTEE_RE.test(body)) out.push("packaging claim is worded as a guarantee (owner E4)");
  const hold = packagingHoldHours(shipDate);
  const allowed = new Set<number>([hold.hours]);
  if (opts.extraIceConfirmed) allowed.add(PACKAGING_HOLD_CLAIM.extraIceNorthernHours);
  for (const m of body.matchAll(HOURS_CLAIM_RE)) {
    const n = Number(m[1]);
    if (!allowed.has(n)) out.push(`packaging claim names ${n} hours — the approved figure for this ship date is ${hold.hours} hours (owner E4)`);
  }
  return [...new Set(out)];
}
