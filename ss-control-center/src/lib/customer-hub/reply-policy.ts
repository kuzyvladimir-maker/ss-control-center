/**
 * Buyer-text rules that hold for EVERY reply — pure, no DB.
 *
 * Owner rulings of 2026-11-29 (they replace the 2026-11-06 "no apologies"
 * wording): polite, tactful, facts only; ONE courtesy apology for the
 * inconvenience is allowed, an apology that admits fault is not; the signature
 * stays "Salutem Solutions"; a neutral review request is allowed only to a
 * clearly satisfied buyer, once per thread, never for a positive review.
 */
import { FAULT_ADMISSION_RE } from './autosend-policy';
import { offersRefund } from './refund-rule';

export const CUSTOMER_SIGN_OFF = 'Salutem Solutions';

/** Any apology or "sorry" wording (English + the two Spanish forms we see). */
export const APOLOGY_RE = /\b(sorry|apolog(?:y|ies|ize|ise|izing|ising|ized|ised))\b|lo sentimos|lamentamos/iu;

export const OWNER_REPLY_RULES =
  'CURRENT OWNER RULES (2026-11-29), override older examples and voice guides: polite, tactful, facts only. At most ONE courtesy apology in the whole reply ("we\'re sorry for the inconvenience" / "we apologize for the delay") — never an apology that admits fault, never a second one. No admission of fault in any wording. Sign every buyer reply Salutem Solutions. A replacement is never proposed by the draft unless the selected rule says so; refunds over $50 require an explicit owner decision — otherwise ask the owner in the internal brief and do not promise money. Drafting or correcting never authorizes sending; only an explicit owner send instruction does.';

// ── Apologies (E6) ──────────────────────────────────────────────────────

/** An apology that concedes we did something wrong. */
const FAULT_APOLOGY_RE =
  /\b(?:for|about)\s+(?:the|our|this|that|my|any|such an?)?\s*(?:[a-z-]+\s){0,2}(?:error|mistake|oversight|mix-?up|failure|fault|negligence|blunder)\b|\b(?:sorry|apologi[sz]e)\b[^.!?;\n]{0,40}\b(?:that\s+)?we\s+(?:sent|shipped|packed|made|forgot|missed|failed|overlooked|did not|didn't|neglected)\b|\bapologi[sz]e\s+for\s+(?:sending|shipping|packing|missing|forgetting|overlooking|failing|not\s+\w+ing)\b/i;

const SENTENCE_RE = /[^.!?;\n]+[.!?;]?\s*/g;

export interface ApologyAudit {
  /** Sentences that apologise at all. */
  count: number;
  /** At least one of them admits fault. */
  faultApology: boolean;
}

export function auditApologies(text: string): ApologyAudit {
  const sentences = (text || '').match(SENTENCE_RE) || [];
  const apologies = sentences.filter((s) => APOLOGY_RE.test(s));
  return {
    count: apologies.length,
    faultApology: apologies.some((s) => FAULT_APOLOGY_RE.test(s) || FAULT_ADMISSION_RE.test(s)),
  };
}

/**
 * Keep the first courtesy apology; drop every apology that admits fault and
 * every further apology. Line breaks between paragraphs are preserved.
 */
export function limitApologies(text: string): string {
  if (!text) return text;
  let kept = false;
  return text
    .replace(SENTENCE_RE, (sentence) => {
      if (!APOLOGY_RE.test(sentence)) return sentence;
      if (FAULT_APOLOGY_RE.test(sentence) || FAULT_ADMISSION_RE.test(sentence)) return '';
      if (kept) return '';
      kept = true;
      return sentence;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Drop every apology. Kept for texts that must carry none at all. */
export function removeApologies(text: string) {
  return text.replace(/[^.!?;\n]*(?:\bsorry\b|\bapolog(?:y|ies|ize|ise|izing|ising|ized|ised)\b|lo sentimos|lamentamos)[^.!?;\n]*[.!?;]?\s*/giu, '').trim();
}

export function salutemClosing(text: string) {
  const clean = text.trim().replace(/(?:best regards|kind regards|sincerely|atentamente|saludos|cordialmente),?\s*\n[^\n]*\s*$/i, '').replace(/(?:Customer Support Team|Customer Service Team|Salutem Solutions)\s*$/i, '').trim();
  return `${clean}\n\nBest regards,\n${CUSTOMER_SIGN_OFF}`;
}

// ── Phrases banned in hub drafts without exception ──────────────────────

/** True when `re` matches in a clause that does not negate it. */
function assertedIn(text: string, re: RegExp, negation: RegExp): boolean {
  const clauses = (text || '').split(/[.!?;\n]+|\b(?:but|however|instead|nevertheless)\b/i);
  return clauses.some((clause) => {
    for (const match of clause.matchAll(new RegExp(re.source, 'gi'))) {
      if (!negation.test(clause.slice(0, match.index))) return true;
    }
    return false;
  });
}

const NOT_RE = /\b(?:unable|cannot|can.t|won.t|will not|not able|not|no|never|without|non-?)\b/i;

/** "Return the product / send it back / start a return" — food is never asked back. */
const RETURN_INVITE_RE =
  /\b(?:return|send|ship|mail)\s+(?:back\s+)?(?:the|your|this|it|them|these)\s*(?:product|item|items|order|package|parcel|food|box)?\s*(?:back\s+)?(?:to us|back|for a refund|through|via|using)\b|\b(?:start|request|open|initiate|begin|submit)\s+(?:a|the|your)\s+return\b|\breturn(?:ed)?\s+(?:it|them|the (?:product|item|items|order|package|food))\b|\b(?:prepaid\s+)?return\s+(?:shipping\s+)?label\b|\bonce\s+(?:we\s+)?(?:receive|get)\s+(?:the|your)\s+(?:return|returned)/i;

export function invitesReturn(text: string): boolean {
  return assertedIn(text, RETURN_INVITE_RE, /\b(?:unable|cannot|can.t|won.t|will not|not able|not|no|never|without|non-?|do not need|don.t need|need not|no need)\b/i);
}

/** Offers / announces a replacement or a resend. */
const REPLACEMENT_OFFER_RE =
  /\b(?:replacement|re-?ship(?:ment|ping)?|resend(?:ing)?|send(?:ing)?\s+(?:you\s+)?(?:a\s+new|another|out\s+a\s+new|it\s+again|the\s+order\s+again))\b/i;

export function offersReplacement(text: string): boolean {
  return assertedIn(text, REPLACEMENT_OFFER_RE, NOT_RE);
}

/** Sending the buyer to the carrier. Allowed only for a parcel waiting at a pickup point. */
const CARRIER_REFERRAL_RE =
  /\b(?:contact|call|reach out to|get in touch with|check with|speak (?:to|with)|file (?:a|the) claim with|open (?:a|the) (?:claim|case|trace|investigation) with)\s+(?:the\s+|your\s+local\s+|your\s+)?(?:carrier|courier|ups|fedex|usps|post office|postal service|shipping company|delivery company)\b/i;

export function refersToCarrier(text: string): boolean {
  return CARRIER_REFERRAL_RE.test(text || '');
}

/** A verdict on food safety, or a denial of the buyer's claim. Never in a draft. */
export const FOOD_VERDICT_RE =
  /\b(?:safe (?:to (?:eat|consume|use)|for consumption)|perfectly (?:safe|fine)|still (?:good|safe|fine)|(?:could|can|would)(?: not|n.t) (?:have )?spoil\w*|will not spoil|physically impossible|stayed frozen|remained frozen the whole|unsafe to (?:eat|consume))\b/i;

// ── Review requests (E7) ────────────────────────────────────────────────

/**
 * The reply ASKS for a review or feedback. "Thank you for your feedback" is an
 * acknowledgement, not a request, and does not match.
 */
export const REVIEW_REQUEST_RE =
  /\b(?:leav|writ|post|shar|provid|giv|submit|add|drop)(?:e|ed|es|ing|s)?\b[^.!?\n]{0,50}\b(?:reviews?|feedback|ratings?|your experience|experience with (?:us|this order|your order|our)|your thoughts)\b|\b(?:appreciate|welcome|value|love|like)\b[^.!?\n]{0,40}\b(?:your |a |any |some )?(?:review|feedback|rating)\b|\b(?:review|rate) (?:us|your (?:order|purchase|experience))\b|\b(?:5|five)[- ]?stars?\b/i;

/** Asking for a POSITIVE one, or tying it to anything — forbidden by Amazon. */
export const POSITIVE_REVIEW_RE =
  /\b(?:positive|good|great|favou?rable|kind|nice|five[- ]star|5[- ]?stars?|top|glowing|high)\s+(?:review|feedback|rating|experience)\b|\b(?:5[- ]?stars?|five stars?)\b|\b(?:in (?:exchange|return) for|if you (?:leave|write|change|remove|update))\b[^.!?\n]{0,60}\b(?:review|feedback|rating)\b|\b(?:change|remove|update|revise|delete)\s+(?:your|the)\s+(?:review|feedback|rating)\b/i;

/** The buyer is clearly satisfied: thanks us or confirms the issue is resolved. */
const SATISFIED_RE =
  /\b(?:thank(?:s| you)|thx|much appreciated|appreciate (?:it|your|the|you)|(?:it|they|the (?:package|order|box|item)s?) (?:has |have |just )?(?:arrived|came|showed up)|(?:received|got|found) (?:it|them|the (?:package|order|box|item)s?|my (?:package|order))|all (?:good|set)|(?:issue|problem|everything) (?:is |was |has been )?(?:resolved|solved|fine|sorted)|no (?:further )?(?:issues?|problems?)|perfect|wonderful|great service)\b/i;

/** Anything that makes the message a complaint or an open request. */
const OPEN_ISSUE_RE =
  /\?|\b(?:but|however|still|yet|never|not|no longer|nothing|refund|return|cancel|replace|replacement|a-to-z|claim|complain\w*|disappoint\w*|unacceptable|upset|angry|terrible|awful|worst|late|delay\w*|missing|wrong|damaged|broken|crushed|thaw\w*|melt\w*|warm|spoil\w*|rotten|mold\w*|smell\w*|leak\w*|expired|sick|ill|waiting|where is|when will|didn.t|did not|hasn.t|has not|haven.t|have not|wasn.t|was not|isn.t|is not|can.t|cannot|won.t)\b/i;

export function buyerClearlySatisfied(message: string | null | undefined): boolean {
  const text = (message || '').replace(/\s*View Message\s*$/i, '').trim();
  if (!text || text.length > 400) return false;
  return SATISFIED_RE.test(text) && !OPEN_ISSUE_RE.test(text);
}

export interface ReviewRequestContext {
  /** The buyer's current message. */
  customerMessage: string | null | undefined;
  /** Earlier messages of the thread, both directions. */
  conversationHistory?: Array<{ direction: string; text: string }>;
}

/** Was a review already requested by us earlier in this thread? */
export function reviewAskedBefore(history: ReviewRequestContext['conversationHistory']): boolean {
  return (history || []).some((h) => h.direction === 'outgoing' && REVIEW_REQUEST_RE.test(h.text || ''));
}

/**
 * Null when the reply carries no review request or carries an allowed one;
 * otherwise the reason it is not allowed.
 */
export function reviewRequestViolation(reply: string, ctx: ReviewRequestContext): string | null {
  if (!REVIEW_REQUEST_RE.test(reply || '')) return null;
  if (POSITIVE_REVIEW_RE.test(reply)) return 'reply asks for a positive review or ties it to something — Amazon forbids it (owner E7)';
  if (!buyerClearlySatisfied(ctx.customerMessage)) return 'reply asks for a review although the buyer is not clearly satisfied — never in an open complaint (owner E7)';
  if (reviewAskedBefore(ctx.conversationHistory)) return 'a review was already requested in this thread — at most once (owner E7)';
  return null;
}

// ── Addendum of 2026-11-29 (clean chat export), edits 4, 12, 16, 17 ──────

/**
 * The reply claims WE shipped / handed over on time. Allowed only when the
 * carrier's first scan is on or before Ship by (service-promise.ts,
 * onTimeClaimAllowed). "Delivered on time" is a different statement and does
 * not match.
 */
const ON_TIME_CLAIM_RE =
  /\b(?:shipped|dispatched|sent(?: out)?|mailed|fulfilled|handed(?: over)?|left our (?:facility|warehouse))\b(?:(?!deliver|arriv)[^.!?\n]){0,70}\bon[- ]time\b|\bon[- ]time\s+(?:shipment|shipping|dispatch|hand-?over|fulfil?lment)\b|\b(?:shipped|dispatched|handed over)\b[^.!?\n]{0,30}\b(?:within|by|before)\s+(?:the\s+|its\s+|your\s+)?(?:required\s+|scheduled\s+|expected\s+)?ship(?:ping|ment)?[- ]?(?:by\s+)?(?:date|deadline|window)\b/i;

export function claimsShippedOnTime(text: string): boolean {
  return ON_TIME_CLAIM_RE.test(text || '');
}

/** The reply leans on Amazon Buy Shipping. Needs a confirmed Buy Shipping label AND an on-time first scan. */
const BUY_SHIPPING_RE = /\bbuy shipping\b|\bshipping (?:service|label) (?:was )?purchased (?:through|from|via) amazon\b|\bamazon.s (?:own )?shipping service\b/i;

export function mentionsBuyShipping(text: string): boolean {
  return BUY_SHIPPING_RE.test(text || '');
}

/**
 * Our internal rules, practices and root causes stay internal (owner, chat
 * messages 89 and 279: "no need to tell the buyer this is our rule").
 */
const INTERNAL_RULE_RE =
  /\b(?:our|company|internal|in-house|store|warehouse)\s+(?:own\s+|internal\s+|standard\s+|usual\s+|normal\s+)?(?:rules?|practices?|procedures?|protocols?|guidelines?)\b|\b(?:company|internal|in-house|store|warehouse)\s+polic(?:y|ies)\b|\b(?:standard|usual|normal|common) practice\b|\bwe (?:always|usually|normally|typically|generally|routinely)\s+(?:ship|send|pack|substitute|combine|replace)\s+(?:one|a single|a larger|a bigger|the larger|the bigger|2|two|them|it|these|such)\b|\broot cause\b|\bbecause we (?:used|chose|selected|picked|packed|printed|labell?ed|forgot|ran out)\b/i;

export function mentionsInternalRule(text: string): boolean {
  return INTERNAL_RULE_RE.test(text || '');
}

/**
 * "Food is non-refundable" is not an Amazon policy fact (addendum 2.7): food
 * is not RETURNABLE; a refund is our decision per order. The refusal of one
 * order ("we are unable to issue a refund for this order") does not match.
 */
const FOOD_NON_REFUNDABLE_RE =
  /\bnon[- ]?refundable\b|\b(?:food|perishables?|grocer(?:y|ies)|pet food|frozen (?:food|items?|products?))(?:\s+(?:products?|items?|orders?))?\s+(?:is|are|cannot be|can.t be)\s+(?:not\s+|never\s+)?(?:refundable|refunded|eligible for (?:a\s+)?refunds?)\b|\bwe (?:do not|don.t|never) (?:offer|issue|provide|give|do) refunds? (?:on|for) (?:food|perishables?|grocer(?:y|ies)|pet food)\b/i;

export function saysFoodNonRefundable(text: string): boolean {
  const m = FOOD_NON_REFUNDABLE_RE.exec(text || '');
  if (!m) return false;
  // "food … is refundable" without a negation is not the banned claim.
  return /non[- ]?refundable|\bnot\b|\bnever\b|cannot|can.t|do not|don.t/i.test(m[0]);
}

/** "Positive" review wording — banned whether or not the sentence is a request. */
const POSITIVE_WORDING_RE = /\bpositive\s+(?:reviews?|feedback|ratings?|experiences?|comments?)\b|\b(?:5|five)[- ]?stars?\b/i;

export function hasPositiveReviewWording(text: string): boolean {
  return POSITIVE_WORDING_RE.test(text || '');
}

/** Any "laboratory" wording about our packaging (the first pass caught only "laboratory tested"). */
const LABORATORY_RE = /\blaborator(?:y|ies)\b|\blab[- ]?(?:test|certif|proven|verif|result|report|analy)\w*/i;

export function mentionsLaboratory(text: string): boolean {
  return LABORATORY_RE.test(text || '');
}

/** Markdown the buyer would see as raw symbols (case N3: `**bold**` in a draft). */
const MARKDOWN_RE = /\*\*[^*\n]+\*\*|(?<![A-Za-z0-9_])__[^_\n]+__(?![A-Za-z0-9_])|^\s{0,3}#{1,6}\s+\S|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)/m;

export function hasMarkdown(text: string): boolean {
  return MARKDOWN_RE.test(text || '');
}

/** Remove markdown marks, keep the words. Seller Central shows plain text only. */
export function stripMarkdown(text: string): string {
  if (!text) return text;
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_])__([^_\n]+)__(?![A-Za-z0-9_])/g, '$1')
    .replace(/^(\s{0,3})#{1,6}\s+(?=\S)/gm, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1');
}

/** The reply answers or mentions the buyer's chargeback / review threat (addendum edit 9c). */
const ANSWERS_THREAT_RE =
  /\bcharge ?-?backs?\b|\bdisput(?:e|es|ed|ing)\b[^.!?\n]{0,30}\b(?:charges?|payment|transaction)\b|\b(?:negative|bad|poor)\s+(?:reviews?|feedback|ratings?)\b|\bleav(?:e|ing)\s+(?:a|an|any|your)?\s*reviews?\b|\byour (?:bank|credit card)\b/i;

export function answersThreat(text: string): boolean {
  return ANSWERS_THREAT_RE.test(text || '');
}

/**
 * Bans that need no case facts — checked on every draft AND at the final send
 * gate (addendum edit 12). Empty = clean.
 */
export function textRuleViolations(text: string): string[] {
  const out: string[] = [];
  if (mentionsInternalRule(text)) out.push('reply states an internal rule, practice or root cause — these stay internal (owner, chat messages 89 and 279)');
  if (mentionsLaboratory(text)) out.push('reply says "laboratory" / "laboratory tested" — the packaging tests are our own (owner E4)');
  if (saysFoodNonRefundable(text)) out.push('reply says food is non-refundable — not a policy fact; food is not returnable, a refund is decided per order');
  if (hasPositiveReviewWording(text)) out.push('reply uses "positive" review wording or names a star rating — Amazon forbids it (owner E7)');
  if (hasMarkdown(text)) out.push('reply contains markdown (bold, heading, code or link marks) — the buyer sees plain text only');
  return out;
}

// ── Final send gate ─────────────────────────────────────────────────────

export function assertSendPolicy(text: string, total: number | null, ownerRefundAuthorized = false) {
  const apologies = auditApologies(text);
  if (apologies.faultApology) throw new Error('Buyer reply contains an apology that admits fault; revise before sending');
  if (apologies.count > 1) throw new Error('Buyer reply contains more than one apology (one courtesy apology is the limit); revise before sending');
  if (FAULT_ADMISSION_RE.test(text) || /something (went|has gone) wrong/i.test(text)) throw new Error('Buyer reply admits fault; revise before sending');
  const banned = textRuleViolations(text);
  if (banned.length) throw new Error(`Buyer ${banned[0]}; revise before sending`);
  if (!/Salutem Solutions\s*$/.test(text)) throw new Error('Buyer reply must end with Salutem Solutions');
  if (offersRefund(text) && (total === null || total > 50) && !ownerRefundAuthorized) throw new Error('Ask the owner to authorize this refund over $50 (or unknown total) before promising it');
}
