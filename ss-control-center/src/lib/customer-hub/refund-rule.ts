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
/** Containers that can only be the OUTER packaging — "package" and "parcel" also mean the order itself. */
const CONTAINER_WORDS = "cooler|styrofoam|foam|box|boxes|carton|container|packaging|shipping box|outer box|insulation|liner";
/** Damage that is visible on a container. "Damaged" alone is not: it describes nothing. */
const VISIBLE_DAMAGE_WORDS =
  "crack(?:ed|s)?|broken|broke|busted|crush(?:ed)?|smash(?:ed)?|soak(?:ed|ing)?|soggy|wet|drenched|leaking|dripping|torn|ripped|punctured|dented|caved in|collapsed|split open|in pieces|destroyed|mangled";
const DAMAGE_NOUNS = "cracks?|holes?|dents?|tears?|rips?|punctures?|gash(?:es)?";
const AUX = "(?:(?:itself|also|both)\\s+)?(?:(?:was|were|is|are|had been|has been|have been|arrived|came|comes|got|looked|looks|seemed|appeared|showed up|been)\\s+)?";
const ADVERBS = "(?:(?:all|completely|totally|badly|very|pretty|quite|partially|partly|severely|visibly|clearly|absolutely|just|so|really|literally|a bit|slightly)\\s+)*";
/** "inside the box", "in the cooler", "opened the box": the container is a PLACE there, not the damaged thing. */
const AS_A_PLACE = "(?<!\\b(?:inside|in|within|into|from|out of|opened|open|opening)\\s+(?:of\\s+)?(?:the|my|our|a|an|that|this|its)?\\s?(?:outer\\s|shipping\\s|styrofoam\\s|foam\\s|insulated\\s)?)";

/**
 * Buyer describes VISIBLE damage OF THE OUTER PACKAGING (cracked cooler,
 * soaked or crushed box) — the carrier's handling, ruling E2. The damage must
 * be said of the packaging itself:
 *   "the cooler arrived cracked", "the box was completely soaked",
 *   "a crushed box", "there was a hole in the cooler".
 * A packaging word that only says WHERE the product was does not count —
 * "the product inside the box was broken" is a condition claim that first
 * needs photos (until this fix any box word near any damage word sent the
 * buyer to A-to-z). "The package was damaged" names no visible damage and is
 * not enough either.
 */
export const TRANSIT_DAMAGE_RE = new RegExp(
  [
    // the container … (was) … crushed
    `${AS_A_PLACE}\\b(?:${PACKAGE_WORDS})\\b\\s+${AUX}${ADVERBS}(?:${VISIBLE_DAMAGE_WORDS})\\b`,
    // the cooler / box … (was) … damaged — only for words that cannot mean the order
    `${AS_A_PLACE}\\b(?:${CONTAINER_WORDS})\\b\\s+${AUX}${ADVERBS}damaged\\b`,
    // a crushed box, the damaged cooler
    `\\b(?:${VISIBLE_DAMAGE_WORDS})\\s+(?:(?:outer|shipping|styrofoam|foam|cardboard|insulated)\\s+)?(?:${PACKAGE_WORDS})\\b`,
    `\\bdamaged\\s+(?:(?:outer|shipping|styrofoam|foam|cardboard|insulated)\\s+)?(?:${CONTAINER_WORDS})\\b`,
    // a hole in the cooler; the box had a hole
    `\\b(?:${DAMAGE_NOUNS})\\s+(?:in|on|along)\\s+(?:the\\s+|my\\s+|its\\s+)?(?:(?:side|lid|top|bottom|corner|edge)\\s+of\\s+(?:the\\s+|my\\s+)?)?(?:(?:outer|shipping|styrofoam|foam|cardboard|insulated)\\s+)?(?:${PACKAGE_WORDS})\\b`,
    `${AS_A_PLACE}\\b(?:${PACKAGE_WORDS})\\b\\s+(?:had|has|with|came with|arrived with)\\s+(?:a\\s+|an\\s+|several\\s+|multiple\\s+|two\\s+|some\\s+)?(?:big\\s+|large\\s+|huge\\s+|small\\s+|long\\s+)?(?:${DAMAGE_NOUNS})\\b`,
  ].join("|"),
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

/**
 * The buyer says the WRONG item came, or that an item is MISSING — claims that,
 * if confirmed, are our own error (matrix Table C). They are never the
 * carrier's delay: with a late delivery in the same message the case is mixed
 * and goes to the owner.
 */
export const UNWANTED_SUBSTITUTE_RE = /\b(?:unacceptable|unwanted|incorrect|unauthori[sz]ed)\s+(?:substitut(?:e|ion)|replacement)\s+for\b/i;
export const WRONG_ITEM_CLAIM_RE =
  /\b(?:wrong (?:item|items|product|products|order|flavou?r|size|thing|one|package|food|brand|kind|type)|(?:sent|shipped|received|got|gave|given)(?: me| us)? (?:the |a |an )?(?:wrong|incorrect|different)|incorrect (?:item|product|order)|not (?:the |what )(?:item |product )?(?:i|we) ordered|not what (?:i|we) (?:ordered|asked for)|(?:different|another) (?:item|product|flavou?r|brand) (?:than|from)|someone else.s order)\b/i;
export const MISSING_ITEM_CLAIM_RE =
  /\b(?:missing (?:an? |one |two |three |some |the |several |\d+ )?(?:items?|pieces?|packs?|bags?|box(?:es)?|bottles?|cans?|parts?|products?|of (?:the|my))|(?:items?|pieces?|packs?|bags?|box(?:es)?|bottles?|cans?|products?) (?:is|are|was|were) missing|incomplete|short(?:ed)? (?:me )?(?:one|an item|\d)|not (?:all|everything) (?:was|were|of|i|we)|(?:did not|didn.t) (?:get|receive) (?:all|everything|the (?:rest|other|second))|the box was empty|empty box)\b/i;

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
  /\b((we|i)( will|'ll| have| can| would be (happy|glad) to| are happy to)? (issue|process|arrange|provide|initiate|give)( you)?(?: (?:a|an|the|your))?( full| partial)? refund|refund (has been|will be|was) (issued|processed|initiated)|(issued|processed)( you)?(?: (?:a|an|the|your))?( full| partial)? refund|(a|your) (full|partial) refund|refund (you|your order|the (full|shipping))|refund for (this|your) order)\b/i;

/** Money back in words other than "refund": a credit, a reimbursement, "your money back". */
export const MONEY_BACK_OFFER_RE =
  /\b(?:we|i)(?: will|'ll| can| would be (?:happy|glad) to| are happy to| have)? (?:credit(?:ed)?|reimburse[d]?|compensate[d]?|repa(?:y|id))\b|\b(?:a|your|the|full|partial) (?:credit|reimbursement|compensation)\b(?!\s+cards?)|\b(?:credit|money|funds|amount|payment)\b[^.!?\n]{0,40}\b(?:back )?to your (?:original )?(?:payment method|card|account|bank)\b|\b(?:your|the) money back\b|\bstore credit\b/i;

const PRICED_REFUND_RE = /(?:\$\s*\d[\d,]*(?:\.\d{1,2})?|\b\d{1,3}(?:[.,]\d{1,2})?\s*%)\s+(?:refund|back|credit)\b|\b(?:refund|credit|reimburse) (?:you )?\$\s*\d/i;

/** Detect an offer, not "unable to ... issue a refund for this order".
 * Contrasts start a new clause: a refusal followed by "but we will refund"
 * must still be treated as a money promise. */
export function offersRefund(text: string): boolean {
  const clauses = text.split(/\.(?!\d)|[!?;\n]+|\b(?:but|however|instead|nevertheless)\b/i);
  return clauses.some(clause => {
    for (const match of [...clause.matchAll(new RegExp(REFUND_OFFER_RE.source, "gi")), ...clause.matchAll(new RegExp(MONEY_BACK_OFFER_RE.source, "gi")), ...clause.matchAll(new RegExp(PRICED_REFUND_RE.source, "gi"))]) {
      const prefix = clause.slice(0, match.index);
      if (/\b(?:unable|cannot|can.t|won.t|will not|not able|no|not eligible)\b/i.test(prefix) && !/^(?:we|i)\b/i.test(match[0])) continue;
      return true;
    }
    return false;
  });
}

/**
 * Telling the buyer to refuse the delivery (owner ban) — in any verb: refuse,
 * reject, decline, turn away, "do not accept"; "reject the parcel at the door".
 */
export const REFUSE_DELIVERY_RE =
  /\b(?:refus(?:e|ing|al of)|reject(?:ing)?|declin(?:e|ing)|turn(?:ing)? (?:away|down)|(?:do not|don.t|not) accept(?:ing)?)\s+(?:the |your |this |that )?(?:delivery|package|shipment|parcel|order|box)\b(?! cancel)|\b(?:refus(?:e|ing)|reject(?:ing)?|declin(?:e|ing)|turn(?:ing)? away)\s+(?:it|them)\s+(?:at the door|on arrival|upon (?:arrival|delivery)|when (?:it|they) arrives?|from the (?:carrier|driver|courier))\b|\breturn(?:ed)? to sender\b/i;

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
 * never a refund hint, and neither is a sentence with no money wording in it.
 */
const MONEY_WORDING_RE = /\b(?:refund\w*|reimburs\w*|compensat\w*|money back|credit\w*|replace(?:ment)?s?|return(?:s|ed|able)?|eligible|qualif\w*)\b/i;

export function hintsRefundReason(text: string): boolean {
  return (text || "")
    .split(/[.!?;\n]+/)
    .some(
      (sentence) =>
        REFUND_REASON_HINT_RE.test(sentence) &&
        // A hint is about MONEY: a sentence with no money wording is not one.
        // The engine's own required line — "If it arrived warm, the insulated
        // packaging may have been damaged in transit" — was rejected here and
        // left every photos-first card without a draft.
        MONEY_WORDING_RE.test(sentence) &&
        !/\b(consume|consuming|eat|eating|refreeze|feed|use it|taste)\b/i.test(sentence)
    );
}

// "Credit card" is a means of payment, not money back.
const MONEY_BACK_WORDS = "refund\\w*|reimburs\\w*|compensat\\w*|money back|credit(?!\\s+cards?)\\w*|repay\\w*";

/**
 * The reply refuses money back. Built from two halves that must sit in one
 * sentence — a refusal ("unable", "must decline", "deny", "not eligible") and
 * money back ("refund", "reimbursement", "compensation", "credit") — instead of
 * a list of whole phrases: "We must decline reimbursement" matched none of the
 * old phrases.
 */
export const REFUND_REFUSAL_RE = new RegExp(
  [
    `\\b(?:unable|not able|cannot|can.?t|can not|won.?t|will not|(?:do not|don.?t|never) (?:offer|issue|provide|give|process|grant|do)|not (?:in a position|going)|(?:must|have to|has to|need to|will|would) (?:respectfully )?(?:decline|deny|refuse|reject)|declin(?:e|es|ed|ing)|den(?:y|ies|ied|ying)|refus(?:e|es|ed|ing|al)|reject(?:s|ed|ing|ion)?)\\b[^.!?;:\\n]{0,60}\\b(?:${MONEY_BACK_WORDS})\\b`,
    `\\b(?:${MONEY_BACK_WORDS})\\b[^.!?\\n]{0,40}\\b(?:denied|declined|refused|rejected|not possible|unavailable|not available|not eligible|ineligible|out of the question|cannot be|can.?t be|will not be|won.?t be)\\b`,
    `\\bnot (?:eligible|qualif\\w*|entitled) (?:for|to)\\b[^.!?\\n]{0,20}\\b(?:${MONEY_BACK_WORDS})\\b`,
    `\\bno (?:refund|reimbursement|compensation|credit)\\b`,
  ].join("|"),
  "i"
);

/**
 * ANY naming of Amazon's A-to-z Guarantee — the form the bans look for:
 * "A-to-z", "A to Z", "AtoZ", "A2Z", "A-2-Z", "A–Z Guarantee".
 */
export const ATOZ_REDIRECT_RE = /\ba[\s\-‐-―]*(?:to|2)[\s\-‐-―]*z\b|\ba[\-‐-―]z\s+(?:guarantee|claim|review)\b|\bamazon(?:.s)?\s+guarantee\s+(?:claim|review)\b/i;

/** The words a mandatory A-to-z referral is built from (decision-facts.ts writes them into the reply shape). */
export const ATOZ_REFERRAL_PHRASE = "request an A-to-z Guarantee review";

const ATOZ_NEGATION_RE =
  /\b(?:unavailable|not available|isn.t available|not offered|not eligible|ineligible|not covered|does not apply|doesn.t apply|not applicable|cannot|can.t|can not|unable|no longer|not possible|not an option|won.t|will not|do not|don.t|need not|no need|instead of)\b/i;

/**
 * Does the reply RECOMMEND the A-to-z review — the sentence itself, not a
 * mention? "An A-to-z Guarantee review is unavailable for this order" names
 * the programme and sends the buyer nowhere; it used to satisfy the mandatory
 * referral. Required: one sentence that asks the buyer to request the review
 * from Amazon Customer Service, with no negation in it.
 */
export function recommendsAtozReview(text: string | null | undefined): boolean {
  return (text || "")
    .split(/[.!?\n]+/)
    .some(
      (sentence) =>
        /\brequest(?:ing)?\s+an?\s+a[\s-]*to[\s-]*z\s+guarantee\s+(?:review|claim)\b/i.test(sentence) &&
        /\bamazon\s+customer\s+(?:service|support)\b/i.test(sentence) &&
        !ATOZ_NEGATION_RE.test(sentence)
    );
}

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
