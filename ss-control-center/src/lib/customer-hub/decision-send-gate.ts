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

const VOLATILE = new Set(["collectedAt", "checkedAt", "tried", "priority", "at", "today"]);
/** A snapshot without the stamps of when and how it was collected: equal strings = the same facts. */
export function factsFingerprint(s: CaseDataSnapshot): string {
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as object).filter(([k]) => !VOLATILE.has(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, strip(x)])) : v;
  return createHash("sha256").update(JSON.stringify(strip(s))).digest("hex");
}

export function assertCardDecisionEvidence(
  m: { id: string; caseDataJson: string | null },
  card: { buyerMessageId: string; status: string; cardJson: string } | null,
  now = Date.now(),
) {
  if (!card || card.buyerMessageId !== m.id || !["PENDING", "PUBLISHED", "WRONG", "REWORK", "APPROVED"].includes(card.status)) throw new Error("Card is no longer actionable");
  const payload = JSON.parse(card.cardJson);
  if (payload.missingRu || payload.kind === "info" || !payload.draftEn) throw new Error("Card has no verified decision to send");
  if (payload.draftSource !== "owner_verbatim") {
    if (payload.evidenceHash !== createHash("sha256").update(m.caseDataJson || "").digest("hex")) throw new Error("Card was prepared from a different fact snapshot; re-analyze");
    assertGeneratedDecisionEvidence(m.caseDataJson, now);
  }
}
