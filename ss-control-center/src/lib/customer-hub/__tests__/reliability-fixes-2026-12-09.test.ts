import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reviewRequestViolation, READY_SENTENCES } from "../reply-policy";
import { assertCardDecisionEvidence } from "../decision-send-gate";
import { syncScreenClosures, SCREEN_CLOSE_GRACE_MS } from "../inbox-watch";

test("E7 review rule: polite feedback acknowledgements are allowed, real review solicitations stay blocked", () => {
  const complaint = "I would not have paid $30 for shipping if it wasn't discounted. I want 60% back.";
  // Acknowledgements of what the buyer just told us are NOT Amazon review requests
  assert.equal(
    reviewRequestViolation("Hello,\n\nWe appreciate your feedback on the shipping costs for this order.\n\nBest regards,\nSalutem Solutions", { customerMessage: complaint }),
    null
  );
  assert.equal(
    reviewRequestViolation("Hello,\n\nThank you for sharing your feedback and letting us know.\n\nBest regards,\nSalutem Solutions", { customerMessage: complaint }),
    null
  );
  assert.equal(
    reviewRequestViolation("Hello,\n\nWe value your feedback and are looking into this.\n\nBest regards,\nSalutem Solutions", { customerMessage: complaint }),
    null
  );
  // Real review solicitations MUST still be blocked on an open complaint
  assert.match(
    reviewRequestViolation(`Hello,\n\n${READY_SENTENCES.reviewInvite}`, { customerMessage: complaint }) || "",
    /not clearly satisfied/
  );
  assert.match(
    reviewRequestViolation("Hello,\n\nWe would appreciate a review on Amazon.", { customerMessage: complaint }) || "",
    /not clearly satisfied/
  );
  assert.match(
    reviewRequestViolation("Hello,\n\nWe would welcome your feedback on the product.", { customerMessage: complaint }) || "",
    /not clearly satisfied/
  );
  assert.match(
    reviewRequestViolation("Hello,\n\nPlease leave us a 5-star review.", { customerMessage: complaint }) || "",
    /positive review/
  );
});

test("assertCardDecisionEvidence: accepts owner_revision and owner-edited replies while keeping evidence hash check", () => {
  const incompleteSnap = JSON.stringify({
    collectedAt: new Date().toISOString(),
    items: [{ key: "M1", present: true, fact: "x", factRu: "x", tried: [] }],
    decision: { ready: false, pattern: "MISSING_FACTS", action: null, rule: "x", issues: ["missing"], threadMode: "new" },
  });
  const hash = createHash("sha256").update(incompleteSnap).digest("hex");

  // Normal generated draft on incomplete snapshot MUST still fail
  assert.throws(() =>
    assertCardDecisionEvidence(
      { id: "m1", caseDataJson: incompleteSnap },
      { buyerMessageId: "m1", status: "PUBLISHED", cardJson: JSON.stringify({ draftSource: "analysis", evidenceHash: hash, draftEn: "Hello" }) }
    )
  );

  // Owner-directed revision on same snapshot MUST pass
  assert.doesNotThrow(() =>
    assertCardDecisionEvidence(
      { id: "m1", caseDataJson: incompleteSnap },
      { buyerMessageId: "m1", status: "PUBLISHED", cardJson: JSON.stringify({ draftSource: "owner_revision", evidenceHash: hash, draftEn: "Hello" }) }
    )
  );

  // Owner-directed revision with STALE hash MUST still fail
  assert.throws(() =>
    assertCardDecisionEvidence(
      { id: "m1", caseDataJson: incompleteSnap + " " },
      { buyerMessageId: "m1", status: "PUBLISHED", cardJson: JSON.stringify({ draftSource: "owner_revision", evidenceHash: hash, draftEn: "Hello" }) }
    )
  );

  // Owner manually wrote/edited reply on a card that had missingRu MUST pass
  assert.doesNotThrow(() =>
    assertCardDecisionEvidence(
      { id: "m1", caseDataJson: incompleteSnap, editedResponse: "Hello,\n\nHere is my manual reply.\n\nBest regards,\nSalutem Solutions" },
      { buyerMessageId: "m1", status: "PUBLISHED", cardJson: JSON.stringify({ draftSource: "analysis", missingRu: "missing M4", draftEn: "" }) }
    )
  );
});

test("syncScreenClosures: fail-closed on stale/partial screen, closes absent orders older than grace period, preserves listed and claimed", async () => {
  const now = new Date("2026-12-09T14:30:00Z");
  const baseView = {
    state: "fresh",
    readStatus: "ok",
    stale: false,
    lastScanAt: "2026-12-09T14:25:00Z",
    coverage: { expected: 1, read: 1 },
    errors: [],
    threads: [{ order: "112-5583569-4745840" }],
  };

  // Partial or stale snapshot must close NOTHING
  let findCalled = false;
  const noopDb = {
    buyerMessage: {
      findMany: async () => {
        findCalled = true;
        return [];
      },
    },
  } as unknown as Parameters<typeof syncScreenClosures>[2];
  assert.deepEqual(await syncScreenClosures(now, { ...baseView, stale: true }, noopDb), []);
  assert.deepEqual(await syncScreenClosures(now, { ...baseView, readStatus: "partial" }, noopDb), []);
  assert.deepEqual(await syncScreenClosures(now, { ...baseView, coverage: { expected: 2, read: 1 } }, noopDb), []);
  assert.equal(findCalled, false);

  // Complete snapshot: closes absent non-claimed order, skips listed order and claimed task
  const closedMessages: string[] = [];
  const fakeDb = {
    buyerMessage: {
      findMany: async (args: { where: { OR: Array<{ receivedAt?: { lte: Date } }> } }) => {
        // Verify grace cutoff is observedAt - SCREEN_CLOSE_GRACE_MS
        const expectedCutoff = new Date(Date.parse(baseView.lastScanAt) - SCREEN_CLOSE_GRACE_MS);
        assert.equal(args.where.OR[0].receivedAt?.lte.getTime(), expectedCutoff.getTime());
        return [
          { id: "msg-listed", amazonOrderId: "112-5583569-4745840" },
          { id: "msg-absent-free", amazonOrderId: "112-8000696-7879404" },
          { id: "msg-absent-claimed", amazonOrderId: "114-9973587-4401856" },
        ];
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        csTask: {
          findFirst: async (q: { where: { buyerMessageId: string } }) =>
            q.where.buyerMessageId === "msg-absent-claimed" ? { id: "t-claimed" } : null,
          updateMany: async () => ({ count: 1 }),
        },
        buyerMessage: {
          updateMany: async (q: { where: { id: string } }) => {
            closedMessages.push(q.where.id);
            return { count: 1 };
          },
        },
        csCard: { updateMany: async () => ({ count: 1 }) },
      }),
  } as unknown as Parameters<typeof syncScreenClosures>[2];

  const result = await syncScreenClosures(now, baseView, fakeDb);
  assert.deepEqual(result, ["msg-absent-free"]);
  assert.deepEqual(closedMessages, ["msg-absent-free"]);
});
