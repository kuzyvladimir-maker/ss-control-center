/**
 * The reasons buyers write, in plain English — one row per T-code of the
 * analyzer (the list at the top of DECISION_MATRIX in message-analyzer.ts;
 * a test keeps the two in step).
 *
 * No imports: this file is read by the browser (History filter, Dashboard
 * labels) as well as by the server.
 *
 * `group` is what the Dashboard paints:
 *   problem — something went wrong with the order (ours or the carrier's):
 *             the list to work through when fixing the business;
 *   request — the buyer wants something, nothing necessarily went wrong;
 *   other   — a question before buying, or one more message on an old issue.
 * `delivery` marks the problems a shipping service can cause.
 */
export type ComplaintGroup = "problem" | "request" | "other";

export interface ComplaintType {
  label: string;
  group: ComplaintGroup;
  delivery?: boolean;
}

export const COMPLAINT_TYPES: Record<string, ComplaintType> = {
  T1: { label: "In transit, not received", group: "problem", delivery: true },
  T2: { label: "Delivered, not received", group: "problem", delivery: true },
  T3: { label: "Late delivery", group: "problem", delivery: true },
  T4: { label: "Thawed or spoiled", group: "problem", delivery: true },
  T5: { label: "Damaged", group: "problem", delivery: true },
  T6: { label: "Wrong item", group: "problem" },
  T7: { label: "Missing item", group: "problem" },
  T8: { label: "Expired", group: "problem" },
  T9: { label: "Shipping cost", group: "request" },
  T10: { label: "Cancellation", group: "request" },
  T11: { label: "Refund request", group: "request" },
  T12: { label: "Unauthorized purchase", group: "request" },
  T13: { label: "A-to-z claim", group: "request" },
  T14: { label: "Review threat", group: "request" },
  T15: { label: "Health concern", group: "problem" },
  T16: { label: "Postage due", group: "problem", delivery: true },
  T17: { label: "Quality", group: "problem" },
  T18: { label: "Question before buying", group: "other" },
  T19: { label: "Refund already issued", group: "request" },
  T20: { label: "Follow-up message", group: "other" },
  T21: { label: "Shipping slower than paid", group: "problem", delivery: true },
  T22: { label: "Changed mind", group: "request" },
};

/** "One more message about the same issue": a marker, not a reason of its own. */
export const FOLLOW_UP_CODE = "T20";

/** T-codes in numeric order: T1, T2 … T22. */
export const COMPLAINT_CODES: string[] = Object.keys(COMPLAINT_TYPES).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

/**
 * The T-codes of one message. The analyzer may name two ("T4+T6"); a value
 * that is not a known T-code (a Walmart event, free text, nothing) gives [].
 */
export function typeCodes(problemType: string | null | undefined): string[] {
  if (!problemType) return [];
  const out: string[] = [];
  for (const part of problemType.split(/[^A-Za-z0-9]+/)) {
    const code = part.toUpperCase();
    if (COMPLAINT_TYPES[code] && !out.includes(code)) out.push(code);
  }
  return out;
}

export function typeLabel(code: string): string {
  return COMPLAINT_TYPES[code]?.label ?? code;
}

/** A message is a complaint when any of its reasons is a problem with the order. */
export function isComplaint(codes: string[]): boolean {
  return codes.some((c) => COMPLAINT_TYPES[c]?.group === "problem");
}

/**
 * How one message of the hub was decided, as far as money goes. Read from the
 * analyzer's stored `action` and `whoShouldPay`; `null` = no money decision.
 */
export type MoneyDecision = "full_refund" | "partial_refund" | "replacement" | "declined" | "amazon";

export const MONEY_DECISION_LABEL: Record<MoneyDecision, string> = {
  full_refund: "Refund",
  partial_refund: "Partial refund",
  replacement: "Replacement",
  declined: "Refund declined",
  amazon: "Passed to Amazon",
};

export const PAYOUT_DECISIONS: MoneyDecision[] = ["full_refund", "partial_refund", "replacement"];

export function moneyDecision(action: string | null | undefined, whoShouldPay: string | null | undefined): MoneyDecision | null {
  if (action === "full_refund" || action === "partial_refund" || action === "replacement") return action;
  if (action === "redirect_amazon" || whoShouldPay === "amazon") return "amazon";
  if (action === "no_refund" || whoShouldPay === "buyer") return "declined";
  return null;
}
