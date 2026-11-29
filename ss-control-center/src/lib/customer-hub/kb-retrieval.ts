/**
 * Knowledge-base retrieval — pure functions, no DB access.
 *
 * Before 2026-10-19 the analyzer looked up KB examples with
 * `scenario contains <first 100 chars of the buyer message>`, which almost
 * never matched, so drafts were written without any worked example
 * (see docs/wiki/customer-hub-autopilot-architecture.md §3).
 *
 * Now:
 *   1. predictProblemTypes() — cheap keyword pre-classifier over the
 *      trigger-phrase table (CUSTOMER_HUB_ALGORITHM_v3.0.md §5), run
 *      BEFORE the LLM call.
 *   2. rankKnowledgeBase() — the caller loads KB rows for those types
 *      (the table is small), we rank them in memory by token overlap with
 *      the buyer message, same productType/channel, and source
 *      (owner examples beat hand seeds).
 */

/** T-type → trigger phrases (lower-case). Mirrors the algorithm doc §5. */
export const TRIGGER_PHRASES: Record<string, string[]> = {
  T1: ["where is", "where's my", "haven't received", "have not received", "not received", "when will", "tracking", "still waiting", "status of my order"],
  T2: ["never got", "didn't receive", "did not receive", "says delivered", "marked delivered", "shows delivered", "not delivered"],
  T3: ["took too long", "delayed", "late", "delay", "still not here"],
  T4: ["thawed", "melted", "warm", "spoiled", "rancid", "defrosted", "not frozen", "no ice", "ice packs"],
  T5: ["damaged", "broken", "crushed", "leaked", "leaking", "smashed", "dented"],
  T6: ["wrong item", "wrong product", "different item", "incorrect", "not what i ordered", "wrong flavor"],
  T7: ["missing", "incomplete", "only got", "only received", "short"],
  T8: ["expired", "best by", "expiration", "expiry"],
  T9: ["shipping cost", "too expensive", "shipping fee", "overcharged for shipping"],
  T10: ["cancel", "don't want", "do not want", "changed my mind"],
  T11: ["refund", "return", "money back", "reimburse"],
  T12: ["didn't order", "did not order", "not my order", "fraud", "unauthorized"],
  T13: ["a-to-z", "a to z", "atoz", "guarantee claim", "file a claim"],
  T14: ["1 star", "one star", "bad review", "negative review", "leave a review", "report you"],
  T15: ["sick", "food poisoning", "fda", "lawyer", "hospital", "allergic reaction", "vomit"],
  T16: ["pay extra", "postage due"],
  T17: ["taste", "quality", "doesn't work", "does not work", "stale"],
  T18: ["ingredients", "allergen", "allergy", "shelf life", "gluten", "do you have", "is this", "can you ship", "in stock"],
  T19: ["already refunded", "got refund", "received refund", "got a refund"],
};

export interface PredictedType {
  problemType: string;
  hits: number;
}

/**
 * Predict likely problem types from the buyer text. Returns types ordered
 * by number of trigger hits (most first). `shippingMismatch` always adds
 * T21 first — the canonical mismatch scenario must reach the prompt.
 */
export function predictProblemTypes(
  text: string | null | undefined,
  opts: { shippingMismatch?: boolean } = {}
): PredictedType[] {
  const lower = (text || "").toLowerCase();
  const out: PredictedType[] = [];
  for (const [type, phrases] of Object.entries(TRIGGER_PHRASES)) {
    let hits = 0;
    for (const p of phrases) if (lower.includes(p)) hits++;
    if (hits > 0) out.push({ problemType: type, hits });
  }
  out.sort((a, b) => b.hits - a.hits);
  if (opts.shippingMismatch) out.unshift({ problemType: "T21", hits: 99 });
  return out;
}

const STOPWORDS = new Set(
  "a an and are as at be but by can do for from has have hi hello i if in is it its me my no not of on or our please so that the their them there they this to was we were what when will with you your order amazon thank thanks dear regards".split(
    " "
  )
);

export function tokenize(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of (text || "").toLowerCase().split(/[^a-z0-9']+/)) {
    const t = raw.replace(/'/g, "");
    if (t.length < 3 || STOPWORDS.has(t)) continue;
    out.add(t);
  }
  return out;
}

/** Overlap coefficient |A∩B| / min(|A|,|B|) — robust to length mismatch. */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / Math.min(a.size, b.size);
}

export interface RankableKbRow {
  problemType: string;
  scenario: string;
  customerSaid: string;
  productType?: string | null;
  source?: string | null;
  tags?: string | null;
  channel?: string | null;
}

export interface RankInput {
  customerMessage: string | null | undefined;
  productType?: string | null;
  channel?: string | null;
  predicted: PredictedType[];
}

export interface RankedCase<T> {
  row: T;
  score: number;
}

/**
 * Score = text overlap (0..1)
 *       + 0.35 if the row's type is the top predicted type, 0.2 if any predicted
 *       + 0.1 same productType, −0.3 different channel
 *       + 0.15 owner example (source=owner_chatgpt / owner_edit)
 */
export function rankKnowledgeBase<T extends RankableKbRow>(
  rows: T[],
  input: RankInput,
  limit = 4
): RankedCase<T>[] {
  const msgTokens = tokenize(input.customerMessage);
  const topType = input.predicted[0]?.problemType;
  const predictedSet = new Set(input.predicted.map((p) => p.problemType));

  const scored = rows.map((row) => {
    let score = overlap(msgTokens, tokenize(`${row.customerSaid} ${row.scenario}`));
    if (row.problemType === topType) score += 0.35;
    else if (predictedSet.has(row.problemType)) score += 0.2;
    if (input.productType && row.productType && row.productType === input.productType) score += 0.1;
    if (input.channel && row.channel && row.channel !== input.channel) score -= 0.3;
    if (row.source === "owner_chatgpt" || row.source === "owner_edit") score += 0.15;
    return { row, score: Math.round(score * 1000) / 1000 };
  });

  return scored
    .filter((s) => s.score > 0.2)
    .sort((a, b) => ownerPriority(b.row.tags) - ownerPriority(a.row.tags) || b.score - a.score)
    .slice(0, limit);
}

/**
 * Examples that would pull the writer back to rules the owner has since
 * replaced (rulings of 2026-11-29). They stay in the table — nothing is
 * deleted — but are never shown to the model again. Pure: the caller passes
 * the row, no DB.
 *
 * Hidden:
 *   • a replacement or refund chosen for a condition, delay, damage, expiry,
 *     health, postage-due or repeat case (T3/T4/T5/T8/T15/T16/T20) — a
 *     replacement is no longer the hub's proposal there, and money is the
 *     owner's decision;
 *   • a reply that admits fault, tells the buyer to refuse the delivery,
 *     invites a return, sends the buyer to the carrier, says "laboratory
 *     tested" or "safe to eat", or asks for a positive review;
 *   • reasoning built on the dropped "3 days in transit" rule.
 * Returns the reason, or null when the example is still usable.
 */
const HUB_NEVER_PROPOSES_FOR = new Set(["T3", "T4", "T5", "T8", "T15", "T16", "T20"]);
const OLD_TEXT_RULES: Array<[RegExp, string]> = [
  [/\brefus(?:e|ing) (?:the |your )?(?:delivery|package|shipment|parcel|order)\b/i, "tells the buyer to refuse the delivery"],
  [/\blab(?:oratory)?[- ]?tested\b|\blaborator(?:y|ies)\b/i, "says laboratory tested"],
  // Addendum of 2026-11-29 (edit 12): wording the send check now rejects.
  [/\bnon[- ]?refundable\b/i, "says food is non-refundable"],
  [/\bour (?:own |internal )?(?:rule|practice)\b|\bwe (?:always|usually|normally) ship (?:one|a single|a larger)\b/i, "states an internal rule"],
  [/\bsafe (?:to (?:eat|consume)|for consumption)\b|\bstill (?:be )?safe\b/i, "gives a food-safety verdict"],
  [/\b(?:our|my) (?:own )?(?:error|mistake|fault|oversight)\b|\bon our (?:side|end|part)\b|\b(?:fulfil?lment|packing|shipping) (?:error|mistake)\b|\bwe (?:made|have made) an? (?:error|mistake)\b/i, "admits fault"],
  [/\b(?:you can|you may|please|feel free to)\s+(?:return|send back)\b|\b(?:start|request|open|initiate) a return\b|\breturn it (?:through|via)\b|\breturn (?:shipping )?label\b/i, "invites a return"],
  [/\b(?:contact|call|reach out to|check with)\s+(?:the\s+|your\s+local\s+)?(?:carrier|ups|fedex|usps|post office)\b/i, "sends the buyer to the carrier"],
  [/\b(?:positive|5[- ]?star|five[- ]star)\s*(?:review|feedback|experience|rating)?\b/i, "asks for a positive review"],
];

export function conflictsWithCurrentRules(row: {
  problemType: string;
  correctAction: string;
  correctResponse?: string | null;
  reasoning?: string | null;
  tags?: string | null;
}): string | null {
  const action = (row.correctAction || "").toLowerCase();
  if (HUB_NEVER_PROPOSES_FOR.has(row.problemType) && /replac|refund|resend|send_missing/.test(action) && !/no_refund/.test(action))
    return `${row.problemType} example proposes ${row.correctAction} — the hub no longer proposes it`;
  const text = `${row.correctResponse || ""}`;
  for (const [re, why] of OLD_TEXT_RULES) if (re.test(text)) return `example reply ${why}`;
  if (/\b(?:3|three)[- ]day rule\b|>\s*3\s*d|\b(?:more than|over|after) (?:3|three) days\b|wait\/refuse/i.test(`${row.reasoning || ""} ${row.tags || ""}`))
    return "example reasoning uses a rule that was dropped (3 days in transit / refuse the delivery)";
  return null;
}

/** One canonical action for the many spellings in the examples table. */
export type ExampleAction = "refund" | "replacement" | "redirect_amazon" | "no_refund" | "clarify" | "investigate" | "cancel" | "info";

export function canonicalExampleAction(action: string | null | undefined): ExampleAction {
  const a = (action || "").toLowerCase();
  if (/no_refund|no refund|declin|deny|denied|refus/.test(a)) return "no_refund";
  if (/refund/.test(a)) return "refund";
  if (/replac|resend|re-?ship|send_missing/.test(a)) return "replacement";
  if (/redirect|amazon|atoz|a-to-z|a_to_z/.test(a)) return "redirect_amazon";
  if (/clarif|photo|ask/.test(a)) return "clarify";
  if (/investigat|owner|escalat/.test(a)) return "investigate";
  if (/cancel/.test(a)) return "cancel";
  return "info";
}

/** Which example actions agree with one action of the current decision. */
const EXAMPLE_ACTIONS_FOR: Record<string, ExampleAction[]> = {
  redirect_amazon: ["redirect_amazon"],
  clarify: ["clarify"],
  no_refund: ["no_refund"],
  investigate: ["investigate"],
  replacement: ["replacement"],
  full_refund: ["refund", "cancel"],
  partial_refund: ["refund"],
  none: ["info"],
  reassure: ["info"],
};

/** The part of a decision the example filter needs (decision-facts.ts → DecisionPlan). */
export interface ExampleDecisionContext {
  pattern: string;
  action: string | null;
  /** MATRIX_PATTERN only: the actions the proven facts permit. */
  allowedActions?: string[];
}

/**
 * Does an example agree with what the CURRENT decision has proven? An example
 * is a worked answer to another order: its action is right for this one only
 * if this order's facts lead to the same action.
 *   • a preselected action → only examples with that action;
 *   • the fallback branch (no action preselected) → only examples whose action
 *     is among the pinned permitted ones.
 * Until this filter an owner example "thawed → redirect to Amazon" was shown
 * for a bare thawing complaint whose A-to-z conditions were proven by nothing,
 * and the fallback branch had no action to check the draft against.
 * Returns the reason the example is hidden, or null when it may be shown.
 */
export function exampleConflictsWithDecision(row: { problemType: string; correctAction: string }, decision: ExampleDecisionContext | null | undefined): string | null {
  if (!decision) return null;
  const example = canonicalExampleAction(row.correctAction);
  const permitted = decision.action
    ? EXAMPLE_ACTIONS_FOR[decision.action] ?? []
    : [...new Set((decision.allowedActions ?? []).flatMap((a) => EXAMPLE_ACTIONS_FOR[a] ?? []))];
  if (!decision.action && !decision.allowedActions) return null;
  return permitted.includes(example)
    ? null
    : `${row.problemType} example chose ${row.correctAction}; the facts of this order ${decision.action ? `lead to ${decision.action}` : `permit only ${(decision.allowedActions ?? []).join(", ")}`} (${decision.pattern})`;
}

export function ownerPriority(tags?: string | null) {
  const set = new Set((tags || "").split(","));
  return set.has("owner-corrected") ? 2 : set.has("owner-approved") ? 1 : 0;
}
