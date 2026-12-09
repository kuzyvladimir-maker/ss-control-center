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

/** Any apology wording — "sorry", "apologize", "regret" (English + the two Spanish forms we see). */
export const APOLOGY_RE = /\b(sorry|apolog(?:y|ies|ize|ise|izes|ises|izing|ising|ized|ised|etic)|regret(?:s|ted|ful|fully)?)\b|lo sentimos|lamentamos/iu;
const APOLOGY_EXPRESSIONS_RE = new RegExp(APOLOGY_RE.source, "giu");

/**
 * Sentences the engine itself writes into a reply shape, and the checks then
 * REQUIRE or permit word for word. A fixed sentence cannot be reworded past a
 * regex; where the rules allow exactly one wording, this is where it lives.
 */
export const READY_SENTENCES = {
  /** E7 — the only review request a draft may carry. */
  reviewInvite: "If you have a moment, we would appreciate it if you shared your experience with this order — it helps us and future customers.",
  /** E3, photos-first reply. */
  packagingMayBeDamaged: "If it arrived warm, the insulated packaging may have been damaged in transit.",
  photosHelp: "This will help us review the situation and improve our process.",
  doNotConsume: "Please do not consume the product if it arrived warm or has an unusual odor.",
  photosNextStep: "Once we review the photos we will determine the appropriate next step.",
} as const;

/** Same sentence whatever the dash, the quote marks or the spacing the model used. */
function normalizeSentence(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/[‐-―-]+/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, " - ")
    .trim();
}

/** How many times `sentence` occurs in `text`, and the text without it. */
export function withoutReadySentence(text: string, sentence: string): { count: number; rest: string } {
  const body = normalizeSentence(text);
  const needle = normalizeSentence(sentence).replace(/[.!?]+$/, "");
  if (!needle) return { count: 0, rest: body };
  const parts = body.split(needle);
  return { count: parts.length - 1, rest: parts.join(" ") };
}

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

/**
 * More fault wording than autosend-policy.ts's FAULT_ADMISSION_RE knows: an
 * adverb or a passive carries the admission just as well as the noun
 * "error" — "we packed your order incorrectly", "it was shipped by mistake".
 */
const OUR_ACTION = "pack(?:ed|aged)?|ship(?:ped)?|sent|send|label(?:l?ed)?|process(?:ed)?|fulfil?l?(?:ed)?|pick(?:ed)?|prepar(?:ed)?|handl(?:ed)?|address(?:ed)?|stor(?:ed)?|load(?:ed)?";
const WRONGLY = "incorrectly|wrongly|improperly|inadequately|poorly|carelessly|by mistake|in error|by accident|mistakenly|erroneously|not (?:properly|correctly|adequately)|without (?:enough|sufficient|adequate|proper|the|any) (?:ice|gel packs|ice packs|insulation|cooling|packaging|thermal)";
const EXTRA_FAULT_RE = new RegExp(
  [
    `\\bwe\\s+(?:had\\s+|have\\s+)?(?:${OUR_ACTION})\\b[^.!?;\\n]{0,40}\\b(?:${WRONGLY})\\b`,
    `\\bwe\\s+(?:had\\s+|have\\s+)?(?:mistakenly|incorrectly|wrongly|accidentally|erroneously)\\s+(?:${OUR_ACTION})\\b`,
    `\\b(?:was|were|been|got)\\s+(?:${OUR_ACTION})\\s+(?:${WRONGLY})\\b`,
    `\\b(?:was|were|been|got)\\s+(?:mistakenly|incorrectly|wrongly|accidentally|erroneously|improperly)\\s+(?:${OUR_ACTION})\\b`,
    `\\bwe\\s+(?:forgot|neglected|overlooked|omitted|missed|mislabel(?:l?ed)?|mispacked|mis-?shipped|dropped the ball|should have)\\b`,
    `\\bwe\\s+(?:sent|shipped|packed)\\s+(?:you\\s+)?(?:the\\s+|a\\s+)?wrong\\b`,
    `\\b(?:packing|packaging|shipping|fulfil?l?ment|labell?ing|picking|warehouse|handling)\\s+(?:error|mistake|mix-?up|oversight|failure|slip)\\b`,
    `\\b(?:mistake|error|oversight|mix-?up|slip-?up)\\s+(?:on|at|in|by)\\s+(?:our|my)\\b`,
  ].join("|"),
  "i"
);

/** The reply admits fault, in any of the forms above or in FAULT_ADMISSION_RE's. */
export function admitsFault(text: string | null | undefined): boolean {
  const t = text || "";
  return FAULT_ADMISSION_RE.test(t) || EXTRA_FAULT_RE.test(t);
}

export function auditApologies(text: string): ApologyAudit {
  const sentences = (text || '').match(SENTENCE_RE) || [];
  const apologies = sentences.filter((s) => APOLOGY_RE.test(s));
  return {
    // Counted per EXPRESSION, not per sentence: "We regret the delay and
    // apologize for the inconvenience" is two apologies in one sentence.
    count: ((text || '').match(APOLOGY_EXPRESSIONS_RE) || []).length,
    faultApology: apologies.some((s) => FAULT_APOLOGY_RE.test(s) || admitsFault(s)),
  };
}

/** Inside one sentence keep the clause with the first apology, drop later clauses that apologise again. */
function oneApologyPerSentence(sentence: string): string {
  if ((sentence.match(APOLOGY_EXPRESSIONS_RE) || []).length < 2) return sentence;
  const tail = /[.!?;]?\s*$/.exec(sentence)?.[0] ?? '';
  const body = sentence.slice(0, sentence.length - tail.length);
  const parts = body.split(/(,?\s+(?:and|but)\s+|;\s*|,\s+)/);
  let kept = false;
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i];
    const separator = i > 0 ? parts[i - 1] : '';
    if (APOLOGY_RE.test(clause)) {
      if (kept) continue;
      kept = true;
    }
    out.push(out.length ? separator + clause : clause);
  }
  return out.join('') + tail;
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
      if (FAULT_APOLOGY_RE.test(sentence) || admitsFault(sentence)) return '';
      if (kept) return '';
      kept = true;
      return oneApologyPerSentence(sentence);
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Drop every apology. Kept for texts that must carry none at all. */
export function removeApologies(text: string) {
  return text.replace(/[^.!?;\n]*(?:\bsorry\b|\bapolog(?:y|ies|ize|ise|izing|ising|ized|ised)\b|\bregret(?:s|ted|ful|fully)?\b|lo sentimos|lamentamos)[^.!?;\n]*[.!?;]?\s*/giu, '').trim();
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
  /\b(?:return|send|ship|mail|post|bring|drop off|deliver)\s+(?:back\s+)?(?:the|your|this|it|them|these)\s*(?:product|item|items|order|package|parcel|food|box)?\s*(?:back\s+)?(?:to (?:us|our \w+|the (?:warehouse|facility|seller|sender|shipper|store|return \w+)|this address|the (?:following )?address)|back|for a refund|through|via|using)\b|\b(?:start|request|open|initiate|begin|submit)\s+(?:a|the|your)\s+return\b|\breturn(?:ed)?\s+(?:it|them|the (?:product|item|items|order|package|food))\b|\b(?:prepaid\s+)?return\s+(?:shipping\s+)?label\b|\bonce\s+(?:we\s+)?(?:receive|get)\s+(?:the|your)\s+(?:return|returned)|\bour return(?:s)? (?:address|department|center)\b/i;

export function invitesReturn(text: string): boolean {
  return assertedIn(text, RETURN_INVITE_RE, /\b(?:unable|cannot|can.t|won.t|will not|not able|not|no|never|without|non-?|do not need|don.t need|need not|no need)\b/i);
}

/** Offers / announces a replacement or a resend. */
const REPLACEMENT_OFFER_RE =
  /\b(?:replacements?|replac(?:e|ing) (?:it|them|the|your|this)|re-?ship(?:ment|ping|ped)?|resend(?:ing)?|re-?send|(?:send|ship|mail|dispatch|get)(?:ing)?\s+(?:you\s+)?(?:out\s+)?(?:a|an|another|the)?\s*(?:new|fresh|second|different|another|additional|extra)\s+(?:one|box|order|package|parcel|shipment|item|items|set|batch|pack|unit|product)|(?:send|ship)(?:ing)?\s+(?:you\s+)?(?:another|a\s+new|out\s+a\s+new)|(?:send|ship)(?:ing)?\s+(?:it|them|your order|the order|the items?|the products?)\s+(?:out\s+)?again|new shipment|second shipment)\b/i;

export function offersReplacement(text: string): boolean {
  return assertedIn(text, REPLACEMENT_OFFER_RE, NOT_RE);
}

/** Sending the buyer to the carrier. Allowed only for a parcel waiting at a pickup point. */
const CARRIER_REFERRAL_RE =
  /\b(?:contact|call|phone|e-?mail|message|write to|reach out (?:directly )?to|get in touch (?:directly )?with|check (?:directly )?with|speak (?:directly )?(?:to|with)|talk (?:directly )?(?:to|with)|follow up (?:directly )?with|inquire (?:directly )?with|ask|take (?:it|this|the matter) up (?:directly )?with|file (?:a|the|your) (?:claim|complaint|report) with|open (?:a|the|your) (?:claim|case|trace|investigation) with)\s+(?:directly\s+)?(?:the\s+|your\s+local\s+|your\s+)?(?:carrier|courier|ups|fedex|usps|post office|postal service|shipping company|delivery company|delivery driver|driver)\b/i;

export function refersToCarrier(text: string): boolean {
  return CARRIER_REFERRAL_RE.test(text || '');
}

/** A verdict on food safety, or a denial of the buyer's claim. Never in a draft. */
export const FOOD_VERDICT_RE =
  /\b(?:safe (?:to (?:eat|consume|use)|for consumption)|perfectly (?:safe|fine)|still (?:good|safe|fine)|(?:could|can|would)(?: not|n.t) (?:have )?spoil\w*|will not spoil|physically impossible|stayed frozen|remained frozen the whole|unsafe to (?:eat|consume))\b/i;

// ── Review requests (E7) ────────────────────────────────────────────────

/**
 * Acknowledgements of what the buyer already wrote ("We appreciate your feedback",
 * "Thank you for sharing your experience") — polite listening, NOT asking for an Amazon review.
 */
const FEEDBACK_ACK_RE =
  /\b(?:thank(?:s| you) for|we\s+(?:truly\s+|really\s+|greatly\s+)?(?:appreciate|value)|appreciate\s+you)\s+(?:sharing\s+|providing\s+|giving\s+|sending\s+)?(?:your\s+)?(?:feedback|thoughts|input|experience|candid feedback|honest feedback)\b/gi;

/**
 * The reply ASKS for a review or feedback. "Thank you for your feedback" and
 * "We appreciate your feedback" are acknowledgements, not requests.
 */
export const REVIEW_REQUEST_RE =
  /\b(?:leav|writ|post|shar|provid|giv|submit|add|drop)(?:e|ed|es|ing|s)?\b[^.!?\n]{0,50}\b(?:reviews?|feedback|ratings?|your experience|experience with (?:us|this order|your order|our)|your thoughts)\b|\b(?:(?:would|['’]d)\s+(?:(?:also|greatly|really|truly)\s+)?(?:appreciate|welcome|love|like)|welcome)\b[^.!?\n]{0,40}\b(?:your |a |any |some )?(?:review|feedback|rating)\b|\b(?:appreciate|value|love|like)\b[^.!?\n]{0,40}\b(?:a |any |some |your )?(?:review|rating)\b|\b(?:review|rate) (?:us|your (?:order|purchase|experience))\b|\b(?:5|five)[- ]?stars?\b/i;

function withoutFeedbackAck(text: string): string {
  return (text || '').replace(FEEDBACK_ACK_RE, ' ');
}

/** Asking for a POSITIVE one, or tying it to anything — forbidden by Amazon. */
export const POSITIVE_REVIEW_RE =
  /\b(?:positive|good|great|favou?rable|kind|nice|five[- ]star|5[- ]?stars?|top|glowing|high)\s+(?:review|feedback|rating|experience)\b|\b(?:5[- ]?stars?|five stars?)\b|\b(?:in (?:exchange|return) for|if you (?:leave|write|change|remove|update))\b[^.!?\n]{0,60}\b(?:review|feedback|rating)\b|\b(?:change|remove|update|revise|delete)\s+(?:your|the)\s+(?:review|feedback|rating)\b/i;

/** A thank-you. By itself it is politeness, not a resolved case. */
const THANKS_RE = /\b(?:thank(?:s| you)|thx|much appreciated|appreciate (?:it|your|the|you))\b/i;

/**
 * EXPLICIT satisfaction or a confirmed resolution — the parcel is with the
 * buyer, or the buyer says the matter is settled or that they are happy.
 */
const RESOLUTION_RE =
  /\b(?:(?:it|they|the (?:package|order|box|item|parcel)s?) (?:has |have |just |finally )?(?:arrived|came|showed up)|(?:received|got|found) (?:it|them|the (?:package|order|box|item|parcel)s?|my (?:package|order|parcel))|all (?:good|set)|(?:issue|problem|everything|matter) (?:is |was |has been )?(?:resolved|solved|fine|sorted|settled|good)|no (?:further )?(?:issues?|problems?)|perfect|wonderful|great service|(?:very |so |really )?(?:happy|pleased|satisfied|delighted) with|love (?:it|them|the)|works? (?:great|well|perfectly))\b/i;

/** Anything that makes the message a complaint or an open request. */
const OPEN_ISSUE_RE =
  /\?|\b(?:but|however|still|yet|never|not|no longer|nothing|refund|return|cancel|replace|replacement|a-to-z|claim|complain\w*|disappoint\w*|unacceptable|upset|angry|terrible|awful|worst|late|delay\w*|missing|wrong|damaged|broken|crushed|thaw\w*|melt\w*|warm|spoil\w*|rotten|mold\w*|smell\w*|leak\w*|expired|sick|ill|waiting|where is|when will|didn.t|did not|hasn.t|has not|haven.t|have not|wasn.t|was not|isn.t|is not|can.t|cannot|won.t|in advance|please|could you|can you|would you|will you|let me know|look(?:ing)? into|looking forward|asap|as soon as|update me|keep me posted)\b/i;

/**
 * The buyer is content: a thank-you or an explicit confirmation, and nothing
 * that reads as a complaint or a pending request ("thank you in advance for
 * checking" is a request). Selects the short thank-you reply — it does NOT by
 * itself open a review request, see buyerConfirmedResolution.
 */
export function buyerClearlySatisfied(message: string | null | undefined): boolean {
  const text = (message || '').replace(/\s*View Message\s*$/i, '').trim();
  if (!text || text.length > 400) return false;
  return (THANKS_RE.test(text) || RESOLUTION_RE.test(text)) && !OPEN_ISSUE_RE.test(text);
}

/**
 * The buyer states EXPLICITLY that they are satisfied or that the matter is
 * resolved. Only then may a reply carry the neutral review invitation (owner
 * E7): politeness alone ("thank you", "thanks in advance") never opens it.
 */
export function buyerConfirmedResolution(message: string | null | undefined): boolean {
  const text = (message || '').replace(/\s*View Message\s*$/i, '').trim();
  return buyerClearlySatisfied(text) && RESOLUTION_RE.test(text);
}

export interface ReviewRequestContext {
  /** The buyer's current message. */
  customerMessage: string | null | undefined;
  /** Earlier messages of the thread, both directions. */
  conversationHistory?: Array<{ direction: string; text: string }>;
}

/** Was a review already requested by us earlier in this thread? */
export function reviewAskedBefore(history: ReviewRequestContext['conversationHistory']): boolean {
  return (history || []).some((h) => h.direction === 'outgoing' && REVIEW_REQUEST_RE.test(withoutFeedbackAck(h.text || '')));
}

/**
 * Null when the reply carries no review request or carries the allowed one;
 * otherwise the reason it is not allowed. The allowed one is the READY
 * sentence, once: any other wording of a request, or a second request, fails.
 */
export function reviewRequestViolation(reply: string, ctx: ReviewRequestContext): string | null {
  const checked = withoutFeedbackAck(reply || '');
  if (!REVIEW_REQUEST_RE.test(checked)) return null;
  if (POSITIVE_REVIEW_RE.test(reply)) return 'reply asks for a positive review or ties it to something — Amazon forbids it (owner E7)';
  if (!buyerConfirmedResolution(ctx.customerMessage)) return 'reply asks for a review although the buyer is not clearly satisfied — it needs an explicit statement that they are happy or that the matter is resolved; never in an open complaint, never on a bare thank-you (owner E7)';
  if (reviewAskedBefore(ctx.conversationHistory)) return 'a review was already requested in this thread — at most once (owner E7)';
  const ready = withoutReadySentence(checked, READY_SENTENCES.reviewInvite);
  if (ready.count > 1) return 'reply asks for a review more than once — one neutral sentence is the limit (owner E7)';
  if (REVIEW_REQUEST_RE.test(ready.rest)) return ready.count === 1 ? 'reply asks for a review more than once — one neutral sentence is the limit (owner E7)' : 'reply asks for a review in its own words — only the one ready neutral sentence is allowed (owner E7)';
  return null;
}

// ── Addendum of 2026-11-29 (clean chat export), edits 4, 12, 16, 17 ──────

/**
 * The reply claims WE shipped / handed over on time. Allowed only when the
 * carrier's first scan is on or before Ship by (service-promise.ts,
 * onTimeClaimAllowed). "Delivered on time" is a different statement and does
 * not match.
 */
const TIMELY_RE =
  /\bon[- ]time\b|\bon schedule\b|\bas scheduled\b|\bin a timely (?:manner|fashion)\b|\btimely\b|\bpunctually\b|\bwithout (?:any )?delay\b|\b(?:within|by|before|inside|ahead of)\s+(?:the\s+|its\s+|your\s+|our\s+|amazon.s\s+)?(?:required\s+|scheduled\s+|expected\s+|stated\s+|promised\s+)?(?:ship(?:ping|ment)?[- ]?(?:by\s+)?(?:date|deadline|window)|handling (?:time|window)|ship[- ]by)\b|\bon the (?:scheduled|planned|required|expected) (?:ship(?:ping|ment)? )?(?:date|day)\b/gi;
/** What WE do with an order before the carrier has it. */
const OUTBOUND_VERB_RE =
  /\b(?:shipped|dispatched|sent|mailed|fulfilled|handed|tendered|released|processed|packed|prepared|went out|left|dropped off|picked up|collected|got (?:it|them|your order|the order|your package|the package) out|out the door)\b/gi;
/** What the CARRIER does at the far end — "delivered on time" is a different statement. */
const INBOUND_VERB_RE = /\b(?:deliver(?:ed|y|ies)?|arriv(?:ed|al|e|es)|received|reach(?:ed)?)\b/gi;
const ON_TIME_NOUN_RE = /\b(?:on[- ]time|timely|punctual)\s+(?:shipment|shipping|dispatch|hand-?over|fulfil?lment|processing)\b/i;

/**
 * The reply claims WE shipped / handed over on time, in whatever words: "on
 * time", "on schedule", "as scheduled", "by the ship-by date". The claim is
 * read per sentence — a timeliness phrase whose nearest verb before it is an
 * outbound one ("shipped", "handed over", "got your order out"). "Delivered on
 * time" is a different statement and does not match.
 */
export function claimsShippedOnTime(text: string): boolean {
  return (text || '').split(/[.!?\n]+/).some((sentence) => {
    if (ON_TIME_NOUN_RE.test(sentence)) return true;
    for (const timely of sentence.matchAll(new RegExp(TIMELY_RE.source, 'gi'))) {
      const before = sentence.slice(0, timely.index);
      const last = (re: RegExp) => Math.max(-1, ...[...before.matchAll(new RegExp(re.source, 'gi'))].map((m) => m.index ?? -1));
      const outbound = last(OUTBOUND_VERB_RE);
      if (outbound >= 0 && outbound > last(INBOUND_VERB_RE)) return true;
    }
    return false;
  });
}

/**
 * The reply says the parcel was DELIVERED on time / within the window. True
 * only when a date proves it (decision-facts.ts → deliveryOnTime).
 */
export function claimsDeliveredOnTime(text: string): { any: boolean; namesServicePromise: boolean } {
  let any = false;
  let namesServicePromise = false;
  for (const sentence of (text || '').split(/[.!?\n]+/)) {
    if (/\b(?:if|unless|whether|once|until)\b/i.test(sentence) && !/\bdelivered\b[^,;]{0,40}\b(?:on[- ]time|within)\b/i.test(sentence)) continue;
    const window = /\b(?:deliver(?:ed|y)|arriv(?:ed|al))\b[^.!?\n]{0,60}?\b(?:on[- ]time|on schedule|as scheduled|as promised|within (?:the|its|your|amazon.s) (?:\w+\s){0,3}?(?:window|time ?frame|estimate|date|promise|period)|(?:by|before|on or before|ahead of) (?:the|its|your|amazon.s) (?:\w+\s){0,3}?(?:date|deadline|promise|window|estimate))\b|\b(?:on[- ]time|timely)\s+(?:delivery|arrival)\b/i.exec(sentence);
    if (!window || /\b(?:not|never|wasn.t|was not|isn.t|did not|didn.t|no longer|late|after)\b/i.test(sentence.slice(0, window.index + window[0].length))) continue;
    any = true;
    // "As promised", "the promised date", "the service's window" — the purchased service's own promise, unless the sentence names Amazon's window.
    if (/\bpromise[ds]?\b|\bguaranteed\b|\bservice.s\b/i.test(sentence) && !/\bamazon/i.test(sentence)) namesServicePromise = true;
  }
  return { any, namesServicePromise };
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

// ── Review fixes of 2026-11-29 (third pass): statements checked against facts ──

/**
 * Money back or a new shipment, in ANY wording — offered, promised or refused.
 * For reply shapes that must stay silent on both (photos first, owner still
 * deciding) a vocabulary ban cannot be reworded past: "we would be happy to
 * send you a fresh box" and "we will credit your original payment method"
 * both passed the old offer detectors.
 */
const MONEY_OR_REPLACEMENT_RE =
  /\b(?:refund\w*|reimburs\w*|compensat\w*|money back|credit(?:s|ed|ing)?(?!\s+cards?)|store credit|repay\w*|replac(?:e|es|ed|ing|ement|ements)|re-?ship\w*|re-?send\w*|free of charge|at no (?:additional |extra )?(?:cost|charge))\b/i;

export function mentionsMoneyOrReplacement(text: string): boolean {
  return MONEY_OR_REPLACEMENT_RE.test(text || '') || offersReplacement(text);
}

/** The reply asks the buyer for photos. */
export function requestsPhotos(text: string): boolean {
  return (text || '')
    .split(/[.!?\n]+/)
    .some((sentence) => /\b(?:photos?|pictures?|images?|photographs?)\b/i.test(sentence) && /\b(?:please|could you|can you|would you|kindly|send|share|provide|attach|upload|reply with|forward|take)\b/i.test(sentence));
}

/**
 * The reply says the order HAS shipped, is in transit or is on its way. With
 * only a label and no carrier scan none of these is a fact ("will ship" is a
 * plan and does not match).
 */
const SHIPPED_CLAIM_RE =
  /\b(?:has|have|had)\s+(?:been\s+|already\s+)*shipped\b|\b(?:was|were)\s+(?:already\s+)?shipped\b|\bshipped\s+(?:on|via|with|using|out|promptly|yesterday|today)\b|\b(?:we|i)\s+(?:have\s+|already\s+)*shipped\b|\b(?:is|are|was|were)\s+(?:currently\s+|already\s+|still\s+|now\s+)?(?:in transit|on (?:its|the|their) way|en route|with the carrier|moving through)\b|\b(?:handed|given|tendered|released)\s+(?:over\s+)?to\s+(?:the\s+)?(?:carrier|courier|ups|fedex|usps)\b/i;

export function claimsShippedOrInTransit(text: string): boolean {
  return (text || '').split(/[.!?;\n]+/).some((clause) => {
    const m = SHIPPED_CLAIM_RE.exec(clause);
    return Boolean(m) && !/\b(?:not|never|hasn.t|has not|haven.t|have not|wasn.t|was not|yet to|once|when|after|as soon as|until|if)\b/i.test(clause.slice(0, m!.index + m![0].length));
  });
}

// ── Dates ───────────────────────────────────────────────────────────────

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_NAME = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_TOKEN = `(?:20\\d{2}-\\d{2}-\\d{2}|${MONTH_NAME}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+20\\d{2})?|(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_NAME}\\b(?:,?\\s+20\\d{2})?|\\d{1,2}/\\d{1,2}(?:/(?:20)?\\d{2})?)`;

export interface StatedDate {
  /** "MM-DD" — the year is compared only when the text gives one. */
  md: string;
  year: number | null;
  raw: string;
  index: number;
}

function parseDateToken(raw: string): { md: string; year: number | null } | null {
  const pad = (n: number) => String(n).padStart(2, '0');
  const valid = (m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31;
  let m: RegExpExecArray | null;
  if ((m = /^(20\d{2})-(\d{2})-(\d{2})$/.exec(raw))) return valid(+m[2], +m[3]) ? { md: `${m[2]}-${m[3]}`, year: +m[1] } : null;
  if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/((?:20)?\d{2}))?$/.exec(raw))) return valid(+m[1], +m[2]) ? { md: `${pad(+m[1])}-${pad(+m[2])}`, year: m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null } : null;
  const monthOf = (name: string) => MONTHS.findIndex((x) => x.startsWith(name.toLowerCase().replace(/\.$/, '').slice(0, 3))) + 1;
  if ((m = new RegExp(`^(${MONTH_NAME})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d{2}))?$`, 'i').exec(raw))) return valid(monthOf(m[1]), +m[2]) ? { md: `${pad(monthOf(m[1]))}-${pad(+m[2])}`, year: m[3] ? +m[3] : null } : null;
  if ((m = new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_NAME})(?:,?\\s+(20\\d{2}))?$`, 'i').exec(raw))) return valid(monthOf(m[2]), +m[1]) ? { md: `${pad(monthOf(m[2]))}-${pad(+m[1])}`, year: m[3] ? +m[3] : null } : null;
  return null;
}

/**
 * Every calendar date a text states, whatever the spelling: "August 5",
 * "Aug. 5th", "5 August", "2026-08-05", "8/5/2026", and "8/5" after a date
 * word. Until this fix the fact check saw month-name dates only, so an ISO
 * date passed unchecked.
 */
export function statedDates(text: string | null | undefined): StatedDate[] {
  const out: StatedDate[] = [];
  const source = text || '';
  for (const m of source.matchAll(new RegExp(`(?<![\\w/:])${DATE_TOKEN}(?![\\w/])`, 'gi'))) {
    const raw = m[0];
    const index = m.index ?? 0;
    // "you may 5…" is not May; a bare "1/2" is a fraction unless a date word leads to it.
    if (/^may\b/.test(raw)) continue;
    if (/^\d{1,2}\/\d{1,2}$/.test(raw) && !/\b(?:on|by|until|since|from|before|after|dated?)\s+$/i.test(source.slice(Math.max(0, index - 12), index))) continue;
    const parsed = parseDateToken(raw.trim());
    if (parsed) out.push({ ...parsed, raw, index });
  }
  return out;
}

/** Does the text state this ISO day ("2026-08-12") in any spelling? */
export function statesDate(text: string, isoDay: string): boolean {
  const md = isoDay.slice(5, 10);
  const year = Number(isoDay.slice(0, 4));
  return statedDates(text).some((d) => d.md === md && (d.year === null || d.year === year));
}

export type DateRole = 'delivery' | 'handover';

/**
 * Dates a text ties to a ROLE: the day the parcel was delivered, or the day
 * the carrier took it. A date that is a fact in another role (Deliver by, the
 * promised date) must not be borrowed: "the parcel arrived on August 10" is
 * false when the delivery scan is of August 5, even though August 10 is the
 * order's real Deliver by.
 */
export function roleDates(text: string | null | undefined): Array<StatedDate & { role: DateRole }> {
  const out: Array<StatedDate & { role: DateRole }> = [];
  const roles: Array<[DateRole, RegExp]> = [
    ['delivery', /\b(?:delivered|arrived|dropped off|received by)\b/gi],
    ['handover', /\b(?:picked up|collected|accepted|handed over to|handed to|tendered to|shipped|dispatched)\b/gi],
  ];
  for (const sentence of (text || '').split(/(?<=[.!?\n])/)) {
    const dates = statedDates(sentence);
    if (!dates.length) continue;
    const verbs = roles.flatMap(([role, re]) => [...sentence.matchAll(new RegExp(re.source, 'gi'))].map((m) => ({ role, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length })));
    for (const d of dates) {
      // The nearest role verb BEFORE the date, in the same sentence, owns it.
      const verb = verbs.filter((v) => v.end <= d.index).sort((a, b) => b.index - a.index)[0];
      if (!verb) continue;
      const between = sentence.slice(verb.end, d.index);
      const before = sentence.slice(Math.max(0, verb.index - 40), verb.index);
      if (between.length > 60) continue;
      const word = sentence.slice(verb.index, verb.end).toLowerCase();
      // "Arrived at a facility in Louisville on August 5" is a transit scan, not the delivery.
      if (word === "arrived" && /^\s+(?:at|in)\s+(?!your\b|the (?:delivery )?address\b|the door\b)/i.test(between)) continue;
      // "Picked up by the customer on August 7" is the buyer collecting it — a delivery.
      const role: DateRole = verb.role === "handover" && /^\s+by\s+(?:the\s+)?(?:customer|recipient|buyer|you)\b/i.test(between) ? "delivery" : verb.role;
      // A deadline, a plan or a condition is not a statement of what happened.
      if (/\b(?:by|before|until|no later than|promised|expected|estimated|scheduled|window|deadline|deliver by|ship by|should|would)\b/i.test(between)) continue;
      if (/\b(?:to be|will be|would be|should be|could be|can be|not|n.t|if|once|until|unless|expected|scheduled|supposed|promised|estimated|due)\b[^,;]*$/i.test(before)) continue;
      out.push({ ...d, role });
    }
  }
  return out;
}

// ── Delivery statements ─────────────────────────────────────────────────

const DELIVERED_STATEMENT_RE =
  /\b(?:was|were|has been|have been|had been|got|been)\s+(?:successfully\s+|already\s+)?delivered\b|\b(?:ups|fedex|usps|the carrier|the courier|the post office|they)\s+delivered\b|\b(?:package|parcel|order|shipment|box|it)\s+(?:has\s+|had\s+|already\s+|finally\s+)*arrived\b(?!\s+(?:at|in)\s+(?!your\b|the (?:delivery )?address\b|the door\b))|\bconfirm(?:s|ed)? (?:the )?delivery\b|\b(?:marked|shown|showing|shows|listed|scanned) (?:it |the (?:package|parcel|order) )?(?:as )?delivered\b|\bdelivery (?:was|has been) (?:completed|made|confirmed)\b/i;
const PICKUP_POINT_WORDS_RE = /\b(?:access point|pick ?-?up (?:point|location)|for (?:customer )?pick ?-?up|available for pick ?-?up|ready for pick ?-?up|held (?:at|for)|parcel locker|locker|post office|carrier facility|collection point)\b/i;

export interface DeliveryStatement {
  sentence: string;
  /** The sentence places the parcel at a pickup point, not with the buyer. */
  atPickupPoint: boolean;
}

/** Sentences that state the parcel was delivered or has arrived (not plans, conditions or negations). */
export function deliveryStatements(text: string | null | undefined): DeliveryStatement[] {
  const out: DeliveryStatement[] = [];
  for (const sentence of (text || '').split(/[.!?\n]+/)) {
    for (const clause of sentence.split(/[,;]|\b(?:but|however)\b/i)) {
      const m = DELIVERED_STATEMENT_RE.exec(clause);
      if (!m) continue;
      const lead = clause.slice(0, m.index + m[0].length);
      if (/\b(?:not|never|n.t|if|once|when|until|unless|whether|before|after|as soon as|to be|will be|would be|should be|could be|expected|scheduled|yet)\b/i.test(lead)) continue;
      out.push({ sentence: sentence.trim(), atPickupPoint: PICKUP_POINT_WORDS_RE.test(sentence) });
      break;
    }
  }
  return out;
}

// ── Transit hours ───────────────────────────────────────────────────────

/**
 * Hour counts a reply states about the trip ("after just 18 hours",
 * "approximately 44 hours in transit"). The approved packaging sentence is a
 * different claim and is checked in packaging-claims.ts.
 */
export function statedTransitHours(text: string | null | undefined): number[] {
  const out: number[] = [];
  for (const sentence of (text || '').split(/[.!?\n]+/)) {
    if (/\bin our own tests\b/i.test(sentence)) continue;
    if (!/\b(?:transit|in transit|en route|on the road|deliver(?:ed|y)|arriv(?:ed|al)|trip|journey|travel(?:l?ed|l?ing)?|took|taking|pick(?:ed)? ?-?up|from (?:pickup|the carrier)|door to door|shipping time)\b/i.test(sentence)) continue;
    for (const m of sentence.matchAll(/(?<![\d.,/-])(\d{1,3})(?:\.\d+)?\s*-?\s*(?:hours?|hrs?)\b/gi)) {
      // "within 24 hours" of a future action is a promise about us, not a trip length.
      if (/\b(?:within|in the next|next|every|allow(?: up to)?|up to)\s*$/i.test(sentence.slice(Math.max(0, (m.index ?? 0) - 16), m.index))) continue;
      out.push(Number(m[1]));
    }
  }
  return out;
}

// ── Final send gate ─────────────────────────────────────────────────────

export function assertSendPolicy(text: string, total: number | null, ownerRefundAuthorized = false) {
  const apologies = auditApologies(text);
  if (apologies.faultApology) throw new Error('Buyer reply contains an apology that admits fault; revise before sending');
  if (apologies.count > 1) throw new Error('Buyer reply contains more than one apology (one courtesy apology is the limit); revise before sending');
  if (admitsFault(text) || /something (went|has gone) wrong/i.test(text)) throw new Error('Buyer reply admits fault; revise before sending');
  const banned = textRuleViolations(text);
  if (banned.length) throw new Error(`Buyer ${banned[0]}; revise before sending`);
  if (!/Salutem Solutions\s*$/.test(text)) throw new Error('Buyer reply must end with Salutem Solutions');
  if (offersRefund(text) && (total === null || total > 50) && !ownerRefundAuthorized) throw new Error('Ask the owner to authorize this refund over $50 (or unknown total) before promising it');
}
