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
 * May the hours sentence be used for this order? Only for a frozen shipment
 * whose trip is KNOWN and was no longer than the figure — naming 48 hours for
 * a 60-hour trip would argue against ourselves, and naming it for an unknown
 * trip would be a guess.
 */
export function packagingClaimPermitted(shipDate: string | null | undefined, transitHours: number | null | undefined): boolean {
  return typeof transitHours === "number" && Number.isFinite(transitHours) && transitHours <= packagingHoldHours(shipDate).hours;
}

/**
 * Instruction for the writer: the sentence it may use, or why it may not name
 * an hours figure for this shipment. `transitHours` is the unrounded figure.
 */
export function packagingClaimForPrompt(shipDate: string | null | undefined, transitHours: number | null | undefined): string {
  const hold = packagingHoldHours(shipDate);
  const head = `PACKAGING CLAIM (owner, 2026-11-29): never "laboratory tested", never "independent tests", never a guarantee, never an invented number of gel packs or a packaging type that is not in CONTEXT. Any statement of how long the packaging keeps the product cold is allowed ONLY as the exact sentence offered here.`;
  if (transitHours === null || transitHours === undefined)
    return `${head} Transit hours are not known for this order — do NOT name any hours figure for the packaging.`;
  const shown = Math.round(transitHours);
  if (!packagingClaimPermitted(shipDate, transitHours))
    return `${head} Transit was about ${shown} hours, longer than the ${hold.hours}-hour figure — do NOT name any hours figure for the packaging.`;
  return `${head} Transit was about ${shown} hours. You MAY use this exact sentence once, as a fact and not as a verdict on the product: "${packagingClaimSentence(hold.hours)}" No other hours figure is allowed (the ${PACKAGING_HOLD_CLAIM.extraIceNorthernHours}-hour figure needs the owner's confirmation that extra ice was packed).`;
}

const LAB_RE = /\blab(?:oratory)?[- ]?(?:test(?:ed|ing|s)?|certified|proven|verified)\b|\blaboratory\b|\bthird[- ]party (?:test|lab)/i;
const GUARANTEE_RE =
  /\bguarantee[ds]?\b[^.!?\n]{0,70}\b(?:temperature|frozen|cold|chilled|cool|fresh|hours?)\b|\b(?:temperature|frozen|cold|chilled|cool)\b[^.!?\n]{0,70}\bguarantee[ds]?\b|\b(?:rest assured|we assure you|we can assure|you can be (?:sure|certain|confident)|we promise|ensur(?:e|es|ed|ing) (?:that )?(?:it|the|your))\b[^.!?\n]{0,70}\b(?:temperature|frozen|cold|chilled|cool|fresh)\b/i;

/** The approved sentence, with or without the word "insulated"; group 1 = the hours it names. */
const APPROVED_SENTENCE_RE = /in our own tests, this (?:insulated )?packaging holds the required temperature for up to (\d{1,3}) hours/gi;

const NUMBER_WORD =
  "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|a (?:couple|few)(?: of)?|several|many)";
/** A length of time, in digits or in words: "48 hours", "seventy-two hours", "3 days". */
const DURATION_RE = new RegExp(`(?<![\\d.,/])(?:(\\d{1,3})|${NUMBER_WORD})\\s*-?\\s*(?:hours?|hrs?|days?)\\b`, "i");
const COLD_SUBJECT_RE = /\b(?:packag\w*|insulat\w*|cooler|gel packs?|ice packs?|cold packs?|dry ice|liner|styrofoam|foam|shipper)\b/i;
const COLD_STATE_RE = /\b(?:cold|frozen|chilled|cool|temperature|fresh|thaw\w*|refrigerat\w*)\b/i;
/** Verbs that claim a hold time. "The last scan" and "the shipping rate" are not such verbs. */
const HOLD_VERB_RE = /\b(?:maintain\w*|holds?|holding|keeps?|keeping|kept|stay\w*|remain\w*|lasts|lasted|lasting|(?:will|can|should|would|to) last|designed|rated|protect\w*|preserv\w*|withstand\w*|surviv\w*|good for|built (?:for|to)|made to|engineered)\b/i;
const TESTS_RE = /\b(?:test(?:s|ed|ing)?|trials?|stud(?:y|ies)|certif\w+|proven|validated|verified|experiments?)\b/i;

/**
 * Violations of the packaging-claim rule in a buyer text. Empty = clean.
 *
 * The rule is structural: a statement of HOW LONG the packaging keeps the
 * product cold, or of any TESTS behind it, may appear in one wording only —
 * the approved sentence with the approved figure. Everything else that makes
 * such a statement fails, however it is worded ("independent tests show…",
 * "it will stay chilled for seventy-two hours"). When `transitHours` is given
 * (the draft check gives it), the approved sentence itself is allowed only if
 * the order's facts permit it.
 */
export function packagingClaimViolations(
  text: string,
  shipDate: string | null | undefined,
  opts: { extraIceConfirmed?: boolean; transitHours?: number | null; frozen?: boolean } = {}
): string[] {
  const out: string[] = [];
  // "A-to-z Guarantee" is Amazon's programme, not a promise about temperature.
  const body = (text || "").replace(/a[- ]to[- ]z\s+guarantee/gi, "A-to-z programme");
  if (LAB_RE.test(body)) out.push('packaging claim says "laboratory tested" — the tests are our own (owner E4)');
  if (GUARANTEE_RE.test(body)) out.push("packaging claim is worded as a guarantee (owner E4)");
  const hold = packagingHoldHours(shipDate);
  const allowed = new Set<number>([hold.hours]);
  if (opts.extraIceConfirmed) allowed.add(PACKAGING_HOLD_CLAIM.extraIceNorthernHours);

  // 1. The approved sentence: right figure, and permitted by the order's facts.
  let approvedUsed = 0;
  for (const m of body.matchAll(APPROVED_SENTENCE_RE)) {
    const n = Number(m[1]);
    approvedUsed++;
    if (!allowed.has(n)) out.push(`packaging claim names ${n} hours — the approved figure for this ship date is ${hold.hours} hours (owner E4)`);
  }
  if (approvedUsed > 1) out.push("packaging claim: the hours sentence is used more than once (owner E4)");
  if (approvedUsed && opts.transitHours !== undefined) {
    if (opts.frozen === false) out.push("packaging claim: the hours sentence is used for an order that is not frozen — the figure is about our frozen packaging (owner E4)");
    else if (opts.transitHours === null) out.push("packaging claim: the hours sentence is used although the transit time of this order is not known (owner E4)");
    else if (!packagingClaimPermitted(shipDate, opts.transitHours))
      out.push(`packaging claim: the hours sentence is used although the trip took about ${Math.round(opts.transitHours)} hours — longer than the ${hold.hours}-hour figure (owner E4)`);
  }

  // 2. Any OTHER statement of a hold time or of tests.
  const rest = body.replace(APPROVED_SENTENCE_RE, " ");
  for (const sentence of rest.split(/[.!?\n]+/)) {
    const cold = COLD_SUBJECT_RE.test(sentence) || COLD_STATE_RE.test(sentence);
    if (!cold) continue;
    const duration = DURATION_RE.exec(sentence);
    if (duration && HOLD_VERB_RE.test(sentence)) {
      out.push(
        duration[1]
          ? `packaging claim names ${Number(duration[1])} ${/day/i.test(duration[0]) ? "days" : "hours"} in its own words — only the approved sentence "In our own tests…" may state how long the packaging holds (owner E4)`
          : `packaging claim states a hold time in its own words ("${duration[0].trim()}") — only the approved sentence "In our own tests…" may state how long the packaging holds (owner E4)`
      );
      continue;
    }
    if (TESTS_RE.test(sentence) && (COLD_SUBJECT_RE.test(sentence) || HOLD_VERB_RE.test(sentence)))
      out.push('packaging claim refers to tests in its own words — only the approved sentence "In our own tests…" is allowed (owner E4)');
  }
  return [...new Set(out)];
}
