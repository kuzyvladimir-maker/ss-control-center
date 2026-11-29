/**
 * Owner REFUND RULE (2026-10-27, topic 42; narrowed 2026-11-29) — pure, no DB.
 *
 * The draft may propose money back only when:
 *   (b) there is no first carrier scan (label only — we did not ship), or
 *   (c) the buyer's OFFICIAL cancellation request predates our label, or
 *   the owner explicitly ordered the refund.
 * In (b) a REPLACEMENT is offered first.
 *
 * (a) is no longer a basis by itself (owner rulings E2/E3, 2026-11-29): a
 * buyer's statement that the product arrived thawed / spoiled / damaged, or
 * that an item is wrong or missing, opens a request for photos, not a refund
 * and not a replacement. A late delivery or visible transit damage goes to
 * Amazon's A-to-z Guarantee; a replacement or refund after the photos is a
 * separate decision of the owner. `spoilageClaimed` is still reported — it
 * tells the caller the claim is on our line and deserves photos, not a flat
 * "no refund".
 *
 * Dislike / pet won't eat / changed mind / didn't expect the cost / carrier
 * delay / late ship on an intact order → no refund. Never tell the buyer to
 * refuse the delivery. First case: Lin, 114-4815954-1015457 ("my dog will not
 * eat this food" → the engine offered a full refund because the label was 2
 * days late).
 *
 * (c) Owner, 2026-11-02 (brenda, 114-2471869-1927461): the buyer filed an
 *     official cancellation request BEFORE we bought the label. Refusing a
 *     refund is then forbidden; no replacement-first; over $50 the owner
 *     decides the refund (cancel-rules.ts).
 */
import { transitFacts, type TransitEvent } from "./transit";
import { OWNER_ASK_OVER_USD } from "./cancel-rules";

/** Buyer reports illness — stop-list, the owner decides (matrix T15). */
export const ILLNESS_RE =
  /\b(sick|ill|illness|food poisoning|poison(ed|ing)?|vomit(ed|ing)?|threw up|throwing up|diarrh(o)?ea|hospital|emergency room|doctor|allergic reaction|fda|lawyer|attorney|health department)\b/i;

/**
 * Buyer says the product arrived thawed, warm, spoiled or damaged — the
 * condition claims of rulings E2/E3. Wrong item, missing item and expiry are
 * NOT here: they follow the matrix rows T6/T7/T8.
 */
export const CONDITION_CLAIM_RE =
  /\b(thaw(ed|ing)?|melt(ed|ing)?|defrost(ed)?|(arrived|came|was|were|is|are|very|all) (all |completely |very )?(warm|hot|room temp(erature)?)|not (cold|frozen|refrigerated)|without (any )?(ice|ice packs|gel packs|cooler)|no (ice|ice packs|gel packs)|spoil(ed|t)?|rotten|rancid|mo(u)?ld(y)?|smell(s|ed|y)?|stink(s|ing)?|sour|leak(ed|ing|s)?|damaged|crushed|smashed|smushed|squished|broken|torn|punctured|soggy|swollen|bloated|ruined|unsafe)\b/i;

const PACKAGE_WORDS = "cooler|styrofoam|foam|box|boxes|package|packaging|parcel|carton|container|shipping box|outer box";
const DAMAGE_WORDS =
  "crack(?:ed|s)?|broken|broke|busted|crush(?:ed)?|smash(?:ed)?|soak(?:ed|ing)?|soggy|wet|drenched|torn|ripped|punctured|caved in|collapsed|split open|in pieces|destroyed|damaged";

/**
 * Buyer describes VISIBLE damage to the parcel itself (cracked cooler, soaked
 * or crushed box) — the carrier's handling, ruling E2. A packaging word and a
 * damage word must sit in the same sentence; "the food was damaged" alone is
 * a condition claim that first needs photos.
 */
export const TRANSIT_DAMAGE_RE = new RegExp(
  `\\b(?:${PACKAGE_WORDS})\\b[^.!?\\n]{0,60}\\b(?:${DAMAGE_WORDS})\\b|\\b(?:${DAMAGE_WORDS})\\b[^.!?\\n]{0,30}\\b(?:${PACKAGE_WORDS})\\b`,
  "i"
);

/**
 * The TEMPERATURE half of a condition claim: thawed, warm, spoiled. Only these
 * are measured against the packaging's hold time (addendum edits 3 and 5);
 * "crushed" or "torn" says nothing about how long the parcel travelled.
 */
export const TEMPERATURE_CLAIM_RE =
  /\b(thaw(ed|ing)?|melt(ed|ing)?|defrost(ed)?|(arrived|came|was|were|is|are|very|all) (all |completely |very )?(warm|hot|room temp(erature)?)|not (cold|frozen|refrigerated)|without (any )?(ice|ice packs|gel packs|cooler)|no (ice|ice packs|gel packs)|spoil(ed|t)?|rotten|rancid|mo(u)?ld(y)?|smell(s|ed|y)?|stink(s|ing)?|sour|soggy|unsafe)\b/i;

const PRODUCT_DAMAGE_WORDS = "crush(?:ed)?|smash(?:ed)?|smush(?:ed)?|squish(?:ed)?|squash(?:ed)?|flatten(?:ed)?|compress(?:ed)?|damaged|broken|torn|punctured";
const COLD_PACKS = "(?:ice|gel|cold|cooling|freezer)\\s?-?packs?";
const BY_OUR_PACKS_RE = new RegExp(
  `\\b(?:${PRODUCT_DAMAGE_WORDS})\\b[^.!?\\n]{0,40}\\b(?:by|from|under|beneath|underneath)\\b[^.!?\\n]{0,25}\\b${COLD_PACKS}\\b|\\b${COLD_PACKS}\\b[^.!?\\n]{0,40}\\b(?:crush(?:ed)?|smash(?:ed)?|smush(?:ed)?|squish(?:ed)?|squash(?:ed)?|flatten(?:ed)?)\\b`,
  "i"
);
const OUTER_INTACT_RE = new RegExp(
  `\\b(?:${PACKAGE_WORDS}|outside)\\b[^.!?\\n]{0,30}\\b(?:was|were|is|looked|looks|arrived|seemed|appeared)\\s+(?:completely |totally |perfectly |otherwise )?(?:fine|intact|ok|okay|undamaged|unharmed|in (?:good|perfect|great) (?:shape|condition)|perfect|not damaged|good)\\b`,
  "i"
);
const PRODUCT_DAMAGE_RE = new RegExp(`\\b(?:${PRODUCT_DAMAGE_WORDS})\\b`, "i");

/**
 * Addendum edit 9a (case N1): the product was crushed INSIDE packaging the
 * buyer calls intact, or by our own cooling packs. That may be our packing,
 * not the carrier's handling — the owner decides, A-to-z is not offered.
 */
export function damageInsideIntactPackaging(text: string | null | undefined): boolean {
  const t = text || "";
  if (BY_OUR_PACKS_RE.test(t)) return true;
  return OUTER_INTACT_RE.test(t) && PRODUCT_DAMAGE_RE.test(t.replace(OUTER_INTACT_RE, ""));
}

/**
 * Addendum edit 9b (case N1): the buyer reports that the A-to-z route is not
 * offered to them, or that Amazon sent them back to the seller. Repeating
 * "please request an A-to-z review" would be a dead end.
 */
export const ATOZ_UNAVAILABLE_RE =
  /\ba[- ]?(?:to|2)[- ]?z\b[^.!?\n]{0,80}\b(?:does not|doesn.t|did not|didn.t|do not|don.t|not|won.t|isn.t|is not|no|cannot|can.t|unable)\b[^.!?\n]{0,40}\b(?:apply|applies|available|offered|option|eligible|work|works|allow|allowed|cover|covered|qualif\w*)\b|\b(?:only|the only) option\b[^.!?\n]{0,60}\bcontact (?:the )?seller\b|\b(?:amazon|they|customer service)\b[^.!?\n]{0,60}\b(?:told|said|says|tells|directed|sent|referred|advised|instructed)\b[^.!?\n]{0,40}\b(?:contact|reach out to|go through|back to)\s+(?:the seller|you\b|seller)|\b(?:cannot|can.t|unable to|not able to|won.t let me)\s+(?:file|open|submit|start|request)\b[^.!?\n]{0,30}\b(?:a[- ]?to[- ]?z|claim)\b/i;

/**
 * Addendum edit 9c (case N1): a chargeback or negative-review threat. Never
 * answered in the buyer text; the card warns the owner. Legal and health
 * threats stay in ILLNESS_RE (stop-list).
 */
export const THREAT_RE =
  /\b(?:charge ?-?back|dispute (?:the|this|these|my|all)?\s*(?:charges?|payment|transaction|purchase)|dispute (?:it |this )?with my (?:bank|credit card|card)|(?:call|contact|go to|go through) my (?:bank|credit card(?: company)?)|(?:negative|bad|poor|terrible|scathing|1[- ]star|one[- ]star) (?:review|feedback|rating)|(?:1|one)[- ]star|report (?:you|this (?:seller|company))|better business bureau)\b|\bBBB\b/i;

/**
 * "Only got one of two", "half of my package" — a QUANTITY complaint, the
 * trigger of the pack-size rule (addendum edit 10).
 */
export const QUANTITY_CLAIM_RE =
  /\b(?:only (?:got|received|sent|one|1|half)|(?:received|got|sent)(?: me)? (?:only |just )?(?:one|1|a single|half)\b|one (?:out )?of (?:the |my )?(?:two|2)|1 of 2|just (?:one|1)\b|half (?:of )?(?:my|the|our) (?:order|package|shipment)|missing (?:one|1|the other|the second|half)|(?:where is|where.s) the (?:other|second|rest)|not (?:all|both)|(?:second|other) (?:pack|package|bag|one) (?:is |was )?(?:missing|not))\b/i;

/** "not damaged", "wasn't thawed" — the buyer rules the condition out. */
export function withoutNegatedClaims(text: string): string {
  return (text || "").replace(
    /\b(?:not|isn.t|wasn.t|weren.t|aren.t|no|never)\s+(?:been\s+|at all\s+)?(?:damaged|spoiled|thawed|melted|leaking|rotten|crushed|broken|opened|warm)\b/gi,
    ""
  );
}

/** Buyer says the product arrived in bad condition, or the wrong / not all of it arrived. */
export const SPOILAGE_RE =
  /\b(thaw(ed|ing)?|melt(ed|ing)?|defrost(ed)?|(arrived|came|was|were|is|are|very|all) (all |completely |very )?(warm|hot|room temp(erature)?)|not (cold|frozen|refrigerated)|without (any )?(ice|ice packs|gel packs|cooler)|no (ice|ice packs|gel packs)|spoil(ed|t)?|rotten|rancid|mo(u)?ld(y)?|smell(s|ed|y)?|stink(s|ing)?|sour|leak(ed|ing|s)?|damaged|crushed|smashed|smushed|squished|broken|torn|punctured|soggy|swollen|bloated|ruined|expired|no expiration date|wrong (item|product|flavor|flavour|size)|(was |were )?(sent|shipped|received|got) (me )?(the )?wrong|instead of|missing|only (got|received)|not (sent |send |receive |get )?what (i|we) ordered|ordered\b[^.]{0,80}\b(got|received|was (sent|shipped)|shipped))\b/i;

/** The reply offers / announces money back. */
export const REFUND_OFFER_RE =
  /\b((we|i)( will|'ll| have| can| would be (happy|glad) to| are happy to)? (issue|process|arrange|provide|initiate|give)( you)?( a)?( full| partial)? refund|refund (has been|will be|was) (issued|processed|initiated)|(issued|processed)( you)?( a)?( full| partial)? refund|(a|your) (full|partial) refund|refund (you|your order|the (full|shipping))|refund for (this|your) order)\b/i;

/** Detect an offer, not "unable to ... issue a refund for this order".
 * Contrasts start a new clause: a refusal followed by "but we will refund"
 * must still be treated as a money promise. */
export function offersRefund(text: string): boolean {
  const clauses = text.split(/[.!?;\n]+|\b(?:but|however|instead|nevertheless)\b/i);
  return clauses.some(clause => {
    for (const match of clause.matchAll(new RegExp(REFUND_OFFER_RE.source, "gi"))) {
      const prefix = clause.slice(0, match.index);
      if (/\b(?:unable|cannot|can.t|won.t|will not|not able|no|not eligible)\b/i.test(prefix) && !/^(?:we|i)\b/i.test(match[0])) continue;
      return true;
    }
    return false;
  });
}

/** Telling the buyer to refuse the delivery (owner ban). */
export const REFUSE_DELIVERY_RE =
  /\b(refus(e|ing) (the |your )?(delivery|package|shipment|parcel|order)|decline (the )?delivery|return(ed)? to sender)\b/i;

/**
 * Hinting which reasons WOULD qualify ("as there is no issue with the
 * condition", "unless it arrived damaged") — owner 27.10 15:50: the buyer
 * will simply claim that reason next.
 */
export const REFUND_REASON_HINT_RE =
  /\b((as|since|because) there (is|was) no (issue|problem) with the (condition|quality|product|item)|unless (it|the (item|product|food)) (arrived|was|is) (damaged|thawed|spoiled|defective|warm)|only (eligible|refundable|qualif\w*) (for a refund )?(if|when)|(would|could) (qualify|be eligible) for a refund (if|when)|if (it|the (item|product|food)) (had )?(arrived|was) (damaged|thawed|spoiled|warm))\b/i;

/**
 * Does the reply hint at a qualifying refund reason? The food-safety line the
 * rules REQUIRE — "please do not consume the product if it arrived warm or
 * thawed" — has the same shape as "…a refund if it arrived damaged" and used to
 * fail every draft that carried it (the third home of the "do not consume"
 * contradiction, found 2026-11-29). A sentence about consuming the product is
 * never a refund hint.
 */
export function hintsRefundReason(text: string): boolean {
  return (text || "")
    .split(/[.!?;\n]+/)
    .some((sentence) => REFUND_REASON_HINT_RE.test(sentence) && !/\b(consume|consuming|eat|eating|refreeze|feed|use it|taste)\b/i.test(sentence));
}

/** The reply refuses money back or sends the buyer to Amazon instead. */
export const REFUND_REFUSAL_RE =
  /\b((are |is )?(unable|not able) to (issue|offer|provide|process|give)( you)?( a| any)?( full| partial)? refund|(cannot|can't|can not|won't|will not) (issue|offer|provide|process|give)( you)?( a| any)?( full| partial)? refund|not (eligible|qualif\w*) for( a)? refund|no refund|refund (is|was) (denied|declined|not possible))\b/i;

/** Redirecting the buyer to an A-to-Z claim. */
export const ATOZ_REDIRECT_RE = /\b(a-to-z|a to z)( guarantee)?( claim| review| request)?\b/i;

export const REFUND_ACTIONS = new Set(["full_refund", "partial_refund"]);

export interface RefundBasisInput {
  customerMessage: string | null | undefined;
  trackingEvents?: TransitEvent[] | null;
  /** Owner's correction for this case (an explicit refund decision wins). */
  extraInstruction?: string | null;
  /** Explicit trusted owner action, never inferred from words in a prompt. */
  ownerRefundAuthorized?: boolean;
  conversationHistory?: Array<{ direction: string; text: string }>;
  /** Buyer's official cancellation request came before we bought the label. */
  cancelBeforeShipment?: boolean;
  orderTotal?: number | null;
}

export interface RefundBasis {
  /** The draft may propose money back. A buyer's claim alone never sets it. */
  allowed: boolean;
  /** The buyer claims a problem on our line (condition, wrong or missing item):
   *  photos first, the owner decides what follows. Not a refund basis. */
  spoilageClaimed: boolean;
  noFirstScan: boolean;
  ownerOrderedRefund: boolean;
  /** We already offered a replacement earlier on this order. */
  replacementOffered: boolean;
  /** (c): refusal forbidden, no replacement-first. */
  cancelBeforeShipment: boolean;
  /** (c) and the total is over $50 or unknown: the owner decides the refund. */
  ownerDecides: boolean;
  why: string;
}

export function refundBasis(i: RefundBasisInput): RefundBasis {
  const spoilageClaimed = SPOILAGE_RE.test(i.customerMessage || "");
  const events = i.trackingEvents || [];
  const noFirstScan = events.length > 0 && transitFacts(events).firstCarrierScan === null;
  const ownerOrderedRefund = i.ownerRefundAuthorized === true;
  const replacementOffered = (i.conversationHistory || []).some(
    (h) => h.direction === "outgoing" && /\b(replacement|resend|re-ship|send (you )?(a new|another|it again))\b/i.test(h.text)
  );
  const cancelBeforeShipment = Boolean(i.cancelBeforeShipment);
  const ownerDecides =
    cancelBeforeShipment && (i.orderTotal === null || i.orderTotal === undefined || i.orderTotal > OWNER_ASK_OVER_USD);
  // Owner 2026-11-29: the buyer's claim alone no longer opens a refund.
  const allowed = noFirstScan || ownerOrderedRefund || cancelBeforeShipment;
  const why = ownerOrderedRefund
    ? "owner ordered a refund"
    : cancelBeforeShipment
      ? "buyer requested cancellation before we bought the label"
      : noFirstScan
        ? "no first carrier scan (not shipped)"
        : spoilageClaimed
          ? "the buyer's claim alone does not open a refund — photos first, then the owner decides (owner 2026-11-29)"
          : "no our-fault basis (dislike / changed mind / delay / late ship on an intact order)";
  return {
    allowed,
    spoilageClaimed,
    noFirstScan,
    ownerOrderedRefund,
    replacementOffered,
    cancelBeforeShipment,
    ownerDecides,
    why,
  };
}
