import { createHash } from "node:crypto";
import { nextStep, type CaseDataSnapshot } from "./case-data-gate";

/**
 * How long collected facts stand behind an approval. A parcel still on its
 * way can get a new scan any hour, and the reply quotes the scans: two hours.
 * A delivered parcel's tracking is final: a day — the owner reads a card in
 * the evening that was built in the afternoon (2026-11-29: four of five
 * waiting cards could not be approved two hours after they were written).
 */
export const EVIDENCE_MAX_AGE_MS = 2 * 3600_000;
export const EVIDENCE_FINAL_MAX_AGE_MS = 24 * 3600_000;
export const STALE_EVIDENCE = "Recollect facts before approving this generated reply";

export function evidenceMaxAgeMs(s: CaseDataSnapshot | null): number {
  return s?.decision?.delivery?.delivered === true ? EVIDENCE_FINAL_MAX_AGE_MS : EVIDENCE_MAX_AGE_MS;
}

export function assertGeneratedDecisionEvidence(json: string | null, now = Date.now()) {
  const s: CaseDataSnapshot | null = json ? JSON.parse(json) : null;
  const age = s ? now - Date.parse(s.collectedAt) : NaN;
  if (!s?.decision?.ready || nextStep(s) !== "READY" || !Number.isFinite(age) || age < -60_000 || age > evidenceMaxAgeMs(s)) {
    throw new Error(STALE_EVIDENCE);
  }
}

/** The card's facts are complete but older than the gate allows: a fresh collection can revive them. */
export function evidenceOnlyStale(json: string | null, now = Date.now()): boolean {
  const s: CaseDataSnapshot | null = json ? JSON.parse(json) : null;
  if (!s?.decision?.ready || nextStep(s) !== "READY") return false;
  const age = now - Date.parse(s.collectedAt);
  return Number.isFinite(age) && age > evidenceMaxAgeMs(s);
}

/** Stamps of when a source was asked — not facts. (`label.at`, the time a label was bought, is a fact and stays.) */
const VOLATILE = new Set(["collectedAt", "checkedAt", "tried", "today"]);
/** The parts of the decision that are facts or follow from them; its prose (rule, guidance, notes) is not compared. */
const DECISION_FACTS = ["ready", "pattern", "action", "allowedActions", "threadMode", "delivery", "pickup", "carrierEstimate", "lastMile", "buyerThreat", "deliveryOnTime", "reviewRequestAllowed"] as const;

/**
 * Two collections hold the same facts when their structured evidence, the
 * factual part of the decision, the cancellation request and the list of
 * facts found are equal. The printed fact lines (`items[].value`) are left
 * out on purpose: they carry "checked at …" inside the text, so they differ
 * on every collection of the very same scans.
 */
export function factsFingerprint(s: CaseDataSnapshot): string {
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as object).filter(([k]) => !VOLATILE.has(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, strip(x)])) : v;
  const d = (s.decision || {}) as unknown as Record<string, unknown>;
  const accepted = s.evidence?.thread?.acceptedRefund;
  if (s.decision?.pattern === "ACCEPTED_PARTIAL_REFUND" && accepted) {
    const facts = { pattern: s.decision.pattern, ready: s.decision.ready, receivedAt: s.evidence?.receivedAt,
      accepted, cancelRequest: s.cancelRequest ?? null,
      items: s.items.filter(i => ["M1", "M2", "M3", "M8"].includes(i.key)).map(i => ({ key: i.key, present: i.present })) };
    return createHash("sha256").update(JSON.stringify(strip(facts))).digest("hex");
  }
  const facts = {
    listingInquiry: s.listingInquiry ?? null,
    evidence: s.evidence ?? null,
    decision: Object.fromEntries(DECISION_FACTS.map((k) => [k, d[k] ?? null])),
    cancelRequest: s.cancelRequest ?? null,
    items: (s.items || []).map((i) => ({ key: i.key, present: i.present })),
    vpsLookup: s.vpsLookup ? { status: s.vpsLookup.status, result: s.vpsLookup.result ?? null } : null,
  };
  return createHash("sha256").update(JSON.stringify(strip(facts))).digest("hex");
}

export function assertCardDecisionEvidence(
  m: { id: string; caseDataJson: string | null; editedResponse?: string | null },
  card: { buyerMessageId: string; status: string; cardJson: string } | null,
  now = Date.now(),
) {
  if (!card || card.buyerMessageId !== m.id || !["PENDING", "PUBLISHED", "APPROVED"].includes(card.status)) throw new Error("Card is no longer actionable");
  const payload = JSON.parse(card.cardJson);
  if (payload.kind === "info") throw new Error("Card has no verified decision to send");
  const ownerAuthored = payload.draftSource === "owner_verbatim" || Boolean(m.editedResponse?.trim());
  if (!ownerAuthored && (payload.missingRu || !payload.draftEn)) throw new Error("Card has no verified decision to send");
  if (!ownerAuthored) {
    if (payload.evidenceHash !== createHash("sha256").update(m.caseDataJson || "").digest("hex")) throw new Error("Card was prepared from a different fact snapshot; re-analyze");
    if (payload.draftSource !== "owner_revision") assertGeneratedDecisionEvidence(m.caseDataJson, now);
  }
}
