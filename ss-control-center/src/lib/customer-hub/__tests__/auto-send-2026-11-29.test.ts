/**
 * Auto-send (owner, 2026-11-29): his switch, his choice per reply of who
 * sends it, and the one-time permit the VPS sender needs before the Send
 * click. The second half pins the findings of the independent review of the
 * same day: nothing becomes automatic by default, a permit is one per claim
 * and short, a report is judged against the row as it is NOW, and a reply
 * written before the buyer's latest message never goes out.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "@/lib/prisma";
import {
  SEND_EXECUTOR_SEEN_KEY,
  SEND_PERMIT_TTL_S,
  SEND_TRANSPORT_KEY,
  SEND_TRANSPORT_LOG_KEY,
  SEND_TRANSPORT_MODE,
  autoSendState,
  bodyHash,
  claimMark,
  claimTokenOf,
  noteExecutorSeen,
  readPermit,
  setSendTransport,
  verifySentEvidence,
} from "../send-verification";
import { MAX_FILL_ATTEMPTS, buyerWords, claimTask, completeTask, isAutoSend, issueSendPermit, listTasks, nothingSent, normalizeBody, releaseAbandonedClaims, sendModeOf, setSendMode } from "../cs-tasks";
import { agentClickedThis } from "../answered";
import { arrivalKey, compareArrival, newerBuyerMessageInMail, newerBuyerMessages, ReplyOutdated, type CaseMessage, type QueueSources } from "../case-queue";

const ORDER = "114-9973587-4401856";
const BODY = "Hello,\n\nThank you for your message.\n\nBest regards,\nSalutem Solutions";
const HUB = "owner via hub:owner";

type Row = Record<string, unknown>;

/** An in-memory stand-in for the tables these rules touch. Every write moves `updatedAt`, as Prisma does. */
function fakeDb(task: Row | null, settings: Record<string, string> = {}, opts: { message?: Row; card?: Row | null; beforeTaskWrite?: () => void } = {}) {
  const row = task;
  const message: Row = { id: "m1", storeIndex: 1, amazonOrderId: ORDER, customerName: "Jason", customerMessage: "Where is my order? View Message", receivedAt: new Date("2026-11-25T17:21:49Z"), createdAt: new Date("2026-11-25T17:30:53Z"), editedResponse: null, suggestedResponse: BODY, ...opts.message };
  const card = opts.card === undefined ? { id: "c1", status: "APPROVED" } : opts.card;
  const same = (have: unknown, want: unknown) => (have instanceof Date || want instanceof Date ? (have as Date | null)?.getTime?.() === (want as Date | null)?.getTime?.() : have === want);
  const matches = (where: Row) =>
    Boolean(row) &&
    Object.entries(where).every(([k, v]) => {
      const have = row![k];
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const c = v as { in?: unknown[]; not?: unknown; lt?: Date; gte?: Date };
        if (c.in) return c.in.includes(have);
        if ("not" in c) return have !== c.not;
        if (c.lt) return (have as Date) < c.lt;
        if (c.gte) return (have as Date) >= c.gte;
      }
      return same(have, v);
    });
  const db = {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => (where.key in settings ? { value: settings[where.key] } : null),
      upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => {
        settings[where.key] = create.value;
        return {};
      },
    },
    csTask: {
      // A snapshot, like a real read: later writes do not change what was read.
      findUnique: async () => (row ? { ...row } : null),
      findUniqueOrThrow: async () => {
        if (!row) throw new Error("not found");
        return { ...row };
      },
      findMany: async ({ where }: { where: Row }) => (matches(Object.fromEntries(Object.entries(where).filter(([k]) => ["status", "kind", "claimedAt", "approvedAt"].includes(k)))) ? [{ ...row! }] : []),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        opts.beforeTaskWrite?.();
        if (!matches(where)) return { count: 0 };
        Object.assign(row!, data, { updatedAt: new Date((row!.updatedAt as Date).getTime() + 1) });
        return { count: 1 };
      },
    },
    csCard: { findFirst: async () => card, update: async () => ({}) },
    buyerMessage: { findUnique: async () => message, findMany: async () => [message], updateMany: async () => ({ count: 1 }), update: async () => ({}), upsert: async () => ({}) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return { db: db as unknown as typeof prisma, settings };
}

const payload = (over: Row = {}) => JSON.stringify({ body: BODY, attachments: [], sendMode: "auto", ...over });
const claimed = (over: Row = {}): Row => ({
  id: "t1",
  kind: "SEND",
  status: "CLAIMED",
  storeIndex: 1,
  amazonOrderId: ORDER,
  buyerMessageId: "m1",
  cardId: "c1",
  payloadJson: payload(),
  approvedAt: new Date(Date.now() - 60_000),
  approvedBy: HUB,
  claimedAt: new Date(Date.now() - 30_000),
  claimedBy: "salutem-vps#tok-1",
  completedAt: null,
  resultJson: null as string | null,
  error: null,
  updatedAt: new Date(Date.now() - 30_000),
  ...over,
});
const queued = (over: Row = {}) => claimed({ status: "QUEUED", claimedBy: null, claimedAt: null, ...over });
const ON = { [SEND_TRANSPORT_KEY]: SEND_TRANSPORT_MODE };
const open = async () => undefined;
const HASH = bodyHash(BODY);

const noClickableSend = {
  error: "send_center_not_hit_tested", claimToken: "tok-1",
  result: { phase: "fill", fieldEmpty: true, tabClosed: true, readbackMatched: true,
    cleanupErrors: [], timings: { paste_verified: 3, cleared: 5 } },
};

test("one owner approval survives a covered Send button and a lost retry acknowledgement", async () => {
  const row = claimed();
  const approval = row.approvedAt;
  const { db } = fakeDb(row, { ...ON });
  const first = await completeTask("t1", "FAILED", noClickableSend, db);
  assert.equal(row.status, "QUEUED");
  assert.equal(first.stage, "requeued");
  const retried = JSON.parse(String(row.resultJson));
  assert.equal(retried.technicalAttempts, 1);
  assert.equal(retried.retryAt, retried.at, "first technical retry is due immediately");
  const changedAt = row.updatedAt;
  const replay = await completeTask("t1", "FAILED", noClickableSend, db);
  assert.equal(replay.stage, "requeued");
  await assert.rejects(() => completeTask("t1", "FAILED", { ...noClickableSend, claimToken: "old" }, db));
  assert.equal(row.updatedAt, changedAt);
  assert.equal((await listTasks(1, "SEND", db))[0].id, "t1");
  const next = await claimTask("t1", "salutem-vps", db, open);
  assert.equal(next.approvedAt, approval);
  assert.equal(next.approvedBy, HUB);
  assert.equal(next.payloadJson, payload());
  const permit = await issueSendPermit("t1", next.claimToken, ORDER, HASH, db, open);
  assert.ok(permit.permit);
  assert.equal((await completeTask("t1", "UNKNOWN", { claimToken: next.claimToken, result: { phase: "verify", sendClickedAt: permit.issuedAt } }, db)).ok, true);
  assert.equal((await completeTask("t1", "UNKNOWN", { claimToken: next.claimToken }, db)).stage, "already_recorded");
  assert.equal((await listTasks(1, "SEND", db)).length, 0, "an uncertain Send is never offered again");
});

test("technical failures beyond six remain queued with bounded backoff under the original approval", async () => {
  const row = claimed({ resultJson: JSON.stringify({ notAttempted: 6, technicalAttempts: 6 }) });
  const { db } = fakeDb(row, { ...ON });
  await completeTask("t1", "NOT_ATTEMPTED", { claimToken: "tok-1", error: "UIA refused: message_text", result: {phase: "precheck"} }, db);
  const r = JSON.parse(String(row.resultJson));
  assert.equal(row.status, "QUEUED");
  assert.equal(r.technicalAttempts, 7);
  assert.equal(Date.parse(r.retryAt) - Date.parse(r.at), 300_000);
  await assert.rejects(() => claimTask("t1", "salutem-vps", db, open), /not due yet/);
  assert.equal(row.status, "QUEUED");
});

test("a cleared field alone never authorizes an automatic retry", async () => {
  for (const overrides of [
    { fieldEmpty: false }, { tabClosed: false }, { readbackMatched: false }, { cleanupErrors: ["failed"] },
    { timings: { paste_verified: 1 } }, { timings: { paste_verified: 2, cleared: 1 } },
    { timings: { paste_verified: null, cleared: 3 } }, { timings: { paste_verified: 1, cleared: 3, permit_requested: 2 } },
    { sendClickedAt: new Date().toISOString() }, { draftLeft: true }, { phase: "verify" },
  ]) {
    const row = claimed();
    await completeTask("t1", "FAILED", { ...noClickableSend, result: { ...noClickableSend.result, ...overrides } }, fakeDb(row, { ...ON }).db);
    assert.equal(row.status, "FAILED", JSON.stringify(overrides));
  }
  for (const over of [
    { approvedBy: "agent" }, { approvedAt: new Date(0) }, { payloadJson: payload({ sendMode: "manual" }) },
    { resultJson: JSON.stringify({ permit: { id: "p", claim: claimMark("tok-1") } }) },
    { resultJson: JSON.stringify({ permitWithdrawn: { id: "p" } }) },
  ]) {
    const row = claimed(over);
    await completeTask("t1", "FAILED", noClickableSend, fakeDb(row, { ...ON }).db);
    assert.equal(row.status, "FAILED");
  }
  const mismatched = claimed();
  await completeTask("t1", "FAILED", { ...noClickableSend, error: "wrong_recipient" }, fakeDb(mismatched, { ...ON }).db);
  assert.equal(mismatched.status, "FAILED");
  for (const evidence of [{ sendIntent: "armed" }, { timings: { paste_verified: 1 } }, { pasteEverArmed: true }]) {
    const contradictory = claimed();
    await assert.rejects(() => completeTask("t1", "NOT_ATTEMPTED", {claimToken: "tok-1", error: "UIA refused: message_text", result: { phase: "precheck", ...evidence }}, fakeDb(contradictory, { ...ON }).db), /contradicts/);
    assert.equal(contradictory.status, "CLAIMED");
  }
});

const textDidNotLand = {
  error: "readback_hash_mismatch", claimToken: "tok-1",
  result: { phase: "fill", fieldEmpty: true, tabClosed: true, cleanupErrors: [], timings: { paste_intent: 2, cleared: 9 } },
};

test("a reply whose text did not land is sent again on the same approval, four attempts in all", async () => {
  const row = claimed();
  const approval = row.approvedAt;
  const { db } = fakeDb(row, { ...ON });
  let token = "tok-1";
  for (let attempt = 1; attempt < MAX_FILL_ATTEMPTS; attempt++) {
    const done = await completeTask("t1", "FAILED", { ...textDidNotLand, claimToken: token }, db);
    assert.equal(done.stage, "requeued", `attempt ${attempt}`);
    assert.equal(row.status, "QUEUED");
    const saved = JSON.parse(String(row.resultJson));
    assert.equal(saved.fillAttempts, attempt);
    if (attempt === 1) assert.equal(saved.retryAt, saved.at, "the first repeat is due at once");
    // The wait before the next attempt is the sender's business; here it has passed.
    row.resultJson = JSON.stringify({ ...saved, retryAt: new Date(0).toISOString() });
    const next = await claimTask("t1", "salutem-vps", db, open);
    assert.equal(next.approvedAt, approval, "no new approval is invented");
    assert.equal(JSON.parse(String(row.resultJson)).fillAttempts, attempt, "the count survives the next claim");
    token = next.claimToken;
  }
  const last = await completeTask("t1", "FAILED", { ...textDidNotLand, claimToken: token }, db);
  assert.equal(last.stage, "blocked");
  assert.equal(row.status, "FAILED", "after the fourth failure the owner decides");
});

test("a broken screen step during the fill is repeated; a verdict about the conversation is not", async () => {
  for (const error of ["hands_failed:type", "hands_timeout:key", "CalledProcessError", "clipboard_not_set", "UIA request expired without a current result"]) {
    const row = claimed();
    await completeTask("t1", "FAILED", { ...textDidNotLand, error }, fakeDb(row, { ...ON }).db);
    assert.equal(row.status, "QUEUED", error);
  }
  for (const error of ["thread_history_changed", "thread_identity_mismatch", "last_buyer_message_differs", "seller_already_last", "approved_body_already_present", "mode_changed", "hands_failed:TYPE; rm", ""]) {
    const row = claimed();
    await completeTask("t1", "FAILED", { ...textDidNotLand, error }, fakeDb(row, { ...ON }).db);
    assert.equal(row.status, "FAILED", error);
  }
});

test("a failed fill is repeated only when the field is proven empty and no Send was authorised", async () => {
  for (const overrides of [
    { fieldEmpty: false }, { tabClosed: false }, { cleanupErrors: ["tab:tab_close_unproven"] }, { cleanupErrors: undefined },
    { timings: { cleared: 9 } }, { timings: { paste_intent: 9, cleared: 2 } }, { timings: { paste_intent: 2 } },
    { timings: { paste_intent: 2, cleared: 9, permit_requested: 5 } }, { timings: { paste_intent: 2, paste_verified: 4, cleared: 9 } },
    { draftLeft: true }, { sendClickedAt: new Date().toISOString() }, { phase: "draft_left" }, { phase: "verify" },
  ]) {
    const row = claimed();
    await completeTask("t1", "FAILED", { ...textDidNotLand, result: { ...textDidNotLand.result, ...overrides } }, fakeDb(row, { ...ON }).db);
    assert.equal(row.status, "FAILED", JSON.stringify(overrides));
  }
  for (const over of [
    { approvedBy: "agent" }, { approvedAt: new Date(0) }, { payloadJson: payload({ sendMode: "manual" }) },
    { resultJson: JSON.stringify({ permit: { id: "p", claim: claimMark("tok-1") } }) },
    { resultJson: JSON.stringify({ permitWithdrawn: { id: "p" } }) },
    { resultJson: JSON.stringify({ fillAttempts: MAX_FILL_ATTEMPTS - 1 }) },
  ]) {
    const row = claimed(over);
    await completeTask("t1", "FAILED", textDidNotLand, fakeDb(row, { ...ON }).db);
    assert.equal(row.status, "FAILED", JSON.stringify(over));
  }
  const foreign = claimed();
  await assert.rejects(() => completeTask("t1", "FAILED", { ...textDidNotLand, claimToken: "someone-else" }, fakeDb(foreign, { ...ON }).db));
  assert.equal(foreign.status, "CLAIMED");
});

test("a temporary evidence read failure cannot cancel an approved reply", async () => {
  const row = queued();
  const { db } = fakeDb(row, { ...ON });
  await assert.rejects(() => claimTask("t1", "salutem-vps", db, async () => { throw new Error("database timeout"); }), /database timeout/);
  assert.equal(row.status, "QUEUED");
  assert.equal((await claimTask("t1", "salutem-vps", db, open)).status, "CLAIMED");
});

test("a restarted sender can recover its abandoned pre-click claim under the original approval", async () => {
  const old = new Date(Date.now() - 2 * 3600_000);
  const row = claimed({ claimedAt: old, approvedAt: old });
  const { db } = fakeDb(row, { ...ON });
  const report = { claimToken: "tok-1", error: "interrupted_attempt", result: { phase: "precheck" } };
  assert.deepEqual((await releaseAbandonedClaims(new Date(), db)).released, ["t1"]);
  assert.equal(row.status, "FAILED");
  await assert.rejects(() => completeTask("t1", "NOT_ATTEMPTED", { ...report, claimToken: "foreign" }, db));
  await assert.rejects(() => completeTask("t1", "UNKNOWN", { ...report, result: { phase: "send", sendClickedAt: old.toISOString() } }, db));
  assert.equal(row.status, "FAILED");
  assert.equal((await completeTask("t1", "NOT_ATTEMPTED", report, db)).retryNow, true);
  assert.equal((await completeTask("t1", "NOT_ATTEMPTED", report, db)).stage, "requeued");
  assert.equal((await claimTask("t1", "salutem-vps", db, open)).approvedAt, old);
  const withdrawn = claimed({ claimedAt: old, resultJson: JSON.stringify({ permitWithdrawn: { id: "p" } }) });
  const withdrawnDb = fakeDb(withdrawn, { ...ON }).db;
  await releaseAbandonedClaims(new Date(), withdrawnDb);
  await assert.rejects(() => completeTask("t1", "NOT_ATTEMPTED", report, withdrawnDb));
  assert.equal(withdrawn.status, "FAILED");
});

// ── The switch and the sender's check-in ─────────────────────────────

test("the switch: on only with the sender's exact name; every change is logged with who made it", async () => {
  const { db, settings } = fakeDb(null);
  assert.equal((await autoSendState(db)).enabled, false);
  await setSendTransport(db, true, "hub:owner");
  assert.equal(settings[SEND_TRANSPORT_KEY], SEND_TRANSPORT_MODE);
  assert.equal((await autoSendState(db)).enabled, true);
  await setSendTransport(db, false, "hub:owner");
  const state = await autoSendState(db);
  assert.equal(state.enabled, false);
  assert.equal(state.changedBy, "hub:owner");
  assert.equal(JSON.parse(settings[SEND_TRANSPORT_LOG_KEY]).length, 2);
});

test("the sender is available overnight in both Eastern standard and daylight time", async () => {
  for (const at of ["2026-11-30T03:05:00Z", "2026-07-10T07:30:00Z"]) {
    const now = new Date(at);
    const { db } = fakeDb(null, { ...ON });
    await noteExecutorSeen(db, "live", new Date(now.getTime() - 60_000));
    const state = await autoSendState(db, now);
    assert.equal(state.nightPause, false);
    assert.equal(state.executorLive, true);
  }
});

test("the sender is shown on duty only when it checked in recently and is set to really send", async () => {
  const now = new Date("2026-11-29T20:00:00Z");
  const { db, settings } = fakeDb(null, { ...ON });
  assert.equal((await autoSendState(db, now)).executorLive, false, "never seen");
  await noteExecutorSeen(db, "dry-run", now);
  assert.equal((await autoSendState(db, now)).executorLive, false, "a dry-run sender never presses Send");
  await noteExecutorSeen(db, "live", now);
  assert.equal((await autoSendState(db, now)).executorLive, true);
  assert.equal((await autoSendState(db, new Date(now.getTime() + 21 * 60_000))).executorLive, false, "silent for 21 minutes");
  // Throttled: the same mode within five minutes does not rewrite the row.
  const before = settings[SEND_EXECUTOR_SEEN_KEY];
  await noteExecutorSeen(db, "live", new Date(now.getTime() + 60_000));
  assert.equal(settings[SEND_EXECUTOR_SEEN_KEY], before);
});

// ── Who sends ────────────────────────────────────────────────────────

test("only a reply the owner marked 'send automatically' in his own session is ever offered to the sender", async () => {
  const offered = async (t: Row, s: Record<string, string> = { ...ON }) => (await listTasks(1, "SEND", fakeDb(t, s).db)).length;
  assert.equal(await offered(queued()), 1);
  assert.equal(await offered(queued(), {}), 0, "switch off: nothing is listed");
  assert.equal(await offered(queued({ status: "MANUAL" })), 0, "he sends it himself");
  // Approved before auto-send existed: QUEUED, but no choice was ever made.
  const legacy = queued({ payloadJson: JSON.stringify({ body: BODY }) });
  assert.equal(await offered(legacy), 0);
  assert.equal(sendModeOf(legacy as never), "manual");
  assert.equal(isAutoSend(legacy as never), false);
  // Marked automatic, but approved through an agent, not in the command center.
  assert.equal(await offered(queued({ approvedBy: "owner via jackie; tg:1625" })), 0);
  // An approval older than 24 hours.
  assert.equal(await offered(queued({ approvedAt: new Date(Date.now() - 25 * 3600_000) })), 0);
});

test("a reply that is not an explicit automatic send cannot be claimed or permitted either", async () => {
  const legacy = queued({ payloadJson: JSON.stringify({ body: BODY }) });
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(legacy, { ...ON }).db, open), /did not approve this reply for automatic sending/);
  assert.equal(legacy.status, "QUEUED", "refused, not cancelled: it is still his to send");
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(queued({ status: "MANUAL" }), { ...ON }).db, open), /automatic sending|not QUEUED/);
  const held = claimed({ payloadJson: JSON.stringify({ body: BODY }) });
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, HASH, fakeDb(held, { ...ON }).db, open), /did not approve this reply for automatic sending/);
});

// ── The claim ────────────────────────────────────────────────────────

test("a claim carries one token; the label cannot smuggle a second one", async () => {
  const row = queued();
  const got = await claimTask("t1", "salutem-vps", fakeDb(row, { ...ON }).db, open);
  assert.equal(row.status, "CLAIMED");
  assert.equal(claimTokenOf(row.claimedBy as string), got.claimToken);
  await assert.rejects(() => claimTask("t1", "vps#forged", fakeDb(queued(), { ...ON }).db, open), /plain label/);
  assert.equal(claimTokenOf("a#b#real"), "real", "the token is what follows the LAST #");
  assert.equal(claimTokenOf("legacy-no-token"), "");
});

test("the sender cannot take a reply once the buyer wrote again, the card was rebuilt or the text changed: the task is cancelled", async () => {
  const again = async () => { throw new ReplyOutdated("Blocked: the buyer wrote again"); };
  const a = queued();
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(a, { ...ON }).db, again), /no longer open \(Blocked: the buyer wrote again\)/);
  assert.equal(a.status, "CANCELLED");
  const b = queued();
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(b, { ...ON }, { card: { id: "c2", status: "PENDING" } }).db, open), /newer card replaced/);
  assert.equal(b.status, "CANCELLED");
  const c = queued();
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(c, { ...ON }, { message: { editedResponse: "Another text" } }).db, open), /text of the case changed/);
  assert.equal(c.status, "CANCELLED");
  const d = queued();
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(d, { ...ON }, { card: { id: "c1", status: "SUPERSEDED" } }).db, open), /newer card replaced/);
});

test("a claim made on a stale read does not go through", async () => {
  const row = queued();
  // Between the sender's read and its write the owner took the reply back and handed it over again.
  const { db } = fakeDb(row, { ...ON }, { beforeTaskWrite: () => { row.updatedAt = new Date((row.updatedAt as Date).getTime() + 5); } });
  await assert.rejects(() => claimTask("t1", "salutem-vps", db, open), /not QUEUED \(already claimed, changed or finished\)/);
  assert.equal(row.status, "QUEUED");
});

// ── The permit ───────────────────────────────────────────────────────

test("permit: once per claim, only for the approved order and text, only while the switch is on", async () => {
  const refused = (t: Row, re: RegExp, s: Record<string, string> = { ...ON }, args: [string, string, string] = ["tok-1", ORDER, HASH], o: Parameters<typeof fakeDb>[2] = {}, gate = open) =>
    assert.rejects(() => issueSendPermit("t1", ...args, fakeDb(t, s, o).db, gate), re);
  await refused(claimed(), /switched off/, {});
  await refused(claimed(), /not the current claim/, { ...ON }, ["other", ORDER, HASH]);
  await refused(claimed(), /order/, { ...ON }, ["tok-1", "111-1111111-1111111", HASH]);
  await refused(claimed(), /text/, { ...ON }, ["tok-1", ORDER, bodyHash(BODY + " ")]);
  await refused(claimed({ approvedAt: new Date(Date.now() - 25 * 3600_000) }), /approval/);
  await refused(claimed({ claimedAt: new Date(Date.now() - 31 * 60_000) }), /claim is older/);
  await refused(queued(), /not the current claim/);
  await refused(claimed(), /no longer open \(answered by mail\)/, { ...ON }, ["tok-1", ORDER, HASH], {}, async () => { throw new Error("answered by mail"); });
  await refused(claimed(), /newer card replaced/, { ...ON }, ["tok-1", ORDER, HASH], { card: { id: "c9", status: "PUBLISHED" } });
  await refused(claimed(), /text of the case changed/, { ...ON }, ["tok-1", ORDER, HASH], { message: { suggestedResponse: "Rewritten" } });

  const row = claimed();
  const { db } = fakeDb(row, { ...ON });
  const granted = await issueSendPermit("t1", "tok-1", ORDER, HASH, db, open);
  assert.equal(Date.parse(granted.expiresAt) - Date.parse(granted.issuedAt), SEND_PERMIT_TTL_S * 1000);
  assert.ok(SEND_PERMIT_TTL_S <= 30, "short: this is how long a Send can outlive the switch");
  assert.equal(readPermit(row.resultJson as string)?.claim, claimMark("tok-1"));
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, HASH, db, open), /already issued/);
});

test("the switch is the stop: off before the permit refuses it, off while it is being written withdraws it", async () => {
  const a = fakeDb(claimed(), { ...ON });
  a.settings[SEND_TRANSPORT_KEY] = "off";
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, HASH, a.db, open), /switched off/);

  const row = claimed();
  const b = fakeDb(row, { ...ON }, { beforeTaskWrite: () => { b.settings[SEND_TRANSPORT_KEY] = "off"; } });
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, HASH, b.db, open), /was switched off/);
  assert.equal(readPermit(row.resultJson as string), null, "no usable permit is left on the task");
});

test("two permit requests of one claim: the second finds the row changed", async () => {
  const row = claimed();
  let raced = false;
  const { db } = fakeDb(row, { ...ON }, { beforeTaskWrite: () => { if (!raced) { raced = true; row.updatedAt = new Date((row.updatedAt as Date).getTime() + 9); } } });
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, HASH, db, open), /changed while the permit was being issued/);
  assert.equal(readPermit(row.resultJson as string), null);
});

// ── The report ───────────────────────────────────────────────────────

async function permitted() {
  const row = claimed();
  const { db } = fakeDb(row, { ...ON });
  const granted = await issueSendPermit("t1", "tok-1", ORDER, HASH, db, open);
  const issued = Date.parse(granted.issuedAt);
  const proof = {
    source: "seller_central_screen", method: "uia_read", storeIndex: 1, orderId: ORDER, bodySha256: HASH,
    // Hub-clock times: the permit's issuedAt plus what the sender measured since.
    sentAt: new Date(issued + 1500).toISOString(), observedAt: new Date(issued + 9000).toISOString(),
    sellerMessageVisible: true, followsBuyerMessage: true, afterReload: true, processingResponse: false, evidenceRef: "uia-thread.json", permit: granted.permit,
  };
  return { row, db, granted, issued, proof, now: new Date(issued + 10_000) };
}

test("a send is recorded only with the permit of this claim and a click inside the permit's life", async () => {
  const { row, granted, issued, proof, now } = await permitted();
  const check = (over: Row, t: Row = row, at = now) => () => verifySentEvidence(t as never, { sentVerification: { ...proof, ...over } }, at);
  assert.doesNotThrow(check({}));
  assert.throws(check({ permit: "forged" }));
  assert.throws(check({ permit: undefined }));
  assert.throws(check({ followsBuyerMessage: false }), "the seller message must stand after the buyer's");
  assert.throws(check({ afterReload: false }));
  assert.throws(check({ processingResponse: true }));
  assert.throws(check({ method: "clipboard_read" }));
  assert.throws(check({ method: "screen_read" }));
  assert.throws(check({ bodySha256: bodyHash("other text") }));
  assert.throws(check({ evidenceRef: " " }));
  // The window is the permit's own, with no minute of grace on either side.
  assert.throws(check({ sentAt: new Date(issued - 1000).toISOString() }), "a click one second before the permit existed");
  assert.throws(check({ sentAt: new Date(Date.parse(granted.expiresAt) + 5000).toISOString(), observedAt: new Date(Date.parse(granted.expiresAt) + 9000).toISOString() }, row, new Date(Date.parse(granted.expiresAt) + 20_000)), "a click after the permit expired");
  assert.throws(check({ observedAt: new Date(issued + 1000).toISOString() }), "observed before the click");
  assert.throws(check({ observedAt: new Date(now.getTime() + 30_000).toISOString() }), "an observation from the future");
  // The same permit under another claim of the task proves nothing.
  assert.throws(check({}, { ...row, claimedBy: "salutem-vps#tok-2" }));
  assert.throws(check({}, { ...row, resultJson: null }));
});

test("after a permit the sender cannot say 'nothing was attempted', and its 'failed, not clicked' stays unresolved", async () => {
  const { row, db } = await permitted();
  await assert.rejects(() => completeTask("t1", "NOT_ATTEMPTED", { result: { phase: "precheck" }, claimToken: "tok-1" }, db), /permit was issued/);
  await completeTask("t1", "FAILED", { result: { phase: "presend", sendClickedAt: null }, error: "Send control lost its place", claimToken: "tok-1" }, db);
  assert.equal(row.status, "FAILED");
  assert.equal(JSON.parse(row.resultJson as string).permitIssued.claim, claimMark("tok-1"));
  assert.equal(nothingSent(row as never), false, "a permit was out: only the sender's word says the click did not happen");
});

test("a report is judged against the task as it is now: a permit issued meanwhile makes 'nothing attempted' fail", async () => {
  const row = claimed();
  // The report was prepared on a read without a permit; the permit lands before the write.
  const { db } = fakeDb(row, { ...ON }, { beforeTaskWrite: () => { row.resultJson = JSON.stringify({ permit: { id: "p", claim: claimMark("tok-1") } }); row.updatedAt = new Date((row.updatedAt as Date).getTime() + 3); } });
  await assert.rejects(() => completeTask("t1", "NOT_ATTEMPTED", { result: { phase: "locate" }, claimToken: "tok-1" }, db), /changed while the report was being recorded/);
  assert.equal(row.status, "CLAIMED", "not back in the queue while a permit is out");
});

test("nothing-sent is decided by the phase, the click record and whether a permit was out", () => {
  const failed = (result: Row) => ({ status: "FAILED", resultJson: JSON.stringify(result) });
  for (const phase of ["preflight", "locate", "precheck", "compose", "fill", "presend", "permit"]) assert.equal(nothingSent(failed({ phase })), true, phase);
  assert.equal(nothingSent(failed({ phase: "presend", sendClickedAt: "2026-11-29T20:00:00Z" })), false);
  assert.equal(nothingSent(failed({ phase: "presend", permitIssued: { id: "p" } })), false);
  assert.equal(nothingSent(failed({ phase: "send" })), false);
  assert.equal(nothingSent(failed({ phase: "verify" })), false);
  assert.equal(nothingSent(failed({})), false, "no phase: unresolved");
  assert.equal(nothingSent({ status: "UNKNOWN", resultJson: JSON.stringify({ phase: "fill" }) }), false);
  assert.equal(nothingSent({ status: "BLOCKED", resultJson: null }), true);
});

test("a claim nobody reported on: without a permit nothing was sent; with a permit the result is unknown, never retried", async () => {
  const old = new Date(Date.now() - 50 * 60_000);
  const silent = claimed({ claimedAt: old });
  const a = await releaseAbandonedClaims(new Date(), fakeDb(silent, { ...ON }).db);
  assert.deepEqual(a, { released: ["t1"], unknown: [] });
  assert.equal(silent.status, "FAILED");
  assert.equal(nothingSent(silent as never), true, "the owner may hand it over again");

  const armed = claimed({ claimedAt: old, resultJson: JSON.stringify({ permit: { id: "p", claim: claimMark("tok-1") } }) });
  const b = await releaseAbandonedClaims(new Date(), fakeDb(armed, { ...ON }).db);
  assert.deepEqual(b, { released: [], unknown: ["t1"] });
  assert.equal(armed.status, "UNKNOWN");

  const fresh = claimed();
  assert.deepEqual(await releaseAbandonedClaims(new Date(), fakeDb(fresh, { ...ON }).db), { released: [], unknown: [] });
  assert.equal(fresh.status, "CLAIMED");
});

// ── The owner changes who sends ──────────────────────────────────────

test("handing a reply to the sender is a fresh approval in the owner's session; a running or unknown attempt is not touched", async () => {
  const stale = new Date(Date.now() - 20 * 3600_000);
  const manual = queued({ status: "MANUAL", approvedAt: stale, payloadJson: payload({ sendMode: "manual" }) });
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(manual).db, open), /switched off/);
  const on = fakeDb(manual, { ...ON }).db;
  await assert.rejects(() => setSendMode("t1", "auto", "jackie", on, open), /owner's own session/);
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", on, async () => { throw new Error("answered"); }), /answered/);
  assert.equal(manual.status, "MANUAL");
  await setSendMode("t1", "auto", "hub:owner", on, open);
  assert.equal(manual.status, "QUEUED");
  assert.equal(isAutoSend(manual as never), true);
  assert.ok((manual.approvedAt as Date).getTime() > stale.getTime(), "approval renewed by the owner's click");
  await setSendMode("t1", "manual", "hub:owner", on, open);
  assert.equal(manual.status, "MANUAL");
  assert.equal(isAutoSend(manual as never), false);

  await assert.rejects(() => setSendMode("t1", "manual", "hub:owner", fakeDb(claimed(), { ...ON }).db, open), /right now/);
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(claimed({ status: "UNKNOWN" }), { ...ON }).db, open), /unknown/);
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(claimed({ status: "SENT_VERIFIED" }), { ...ON }).db, open), /nothing to change/);
  // An attempt that provably sent nothing may be handed over again, or taken back.
  const failed = claimed({ status: "FAILED", resultJson: JSON.stringify({ phase: "locate" }) });
  await setSendMode("t1", "auto", "hub:owner", fakeDb(failed, { ...ON }).db, open);
  assert.equal(failed.status, "QUEUED");
  assert.equal(failed.claimedBy, null);
  assert.equal(failed.resultJson, null);
  // One that clicked Send and failed is not.
  const clicked = claimed({ status: "FAILED", resultJson: JSON.stringify({ phase: "verify", sendClickedAt: "2026-11-29T20:00:00Z" }) });
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(clicked, { ...ON }).db, open), /nothing to change/);
});

test("a reply approved before auto-send existed becomes automatic only by the owner's click, with one newline style", async () => {
  const legacy = queued({ payloadJson: JSON.stringify({ body: "Hello,\r\n\r\nThanks" }) });
  const { db } = fakeDb(legacy, { ...ON });
  await setSendMode("t1", "auto", "hub:owner", db, open);
  assert.equal(isAutoSend(legacy as never), true);
  assert.equal(JSON.parse(legacy.payloadJson as string).body, "Hello,\n\nThanks");
  assert.equal(legacy.approvedBy, "owner via hub:owner");
});

test("an expired approval of a queued reply is renewed only by the owner; the sender is refused until then", async () => {
  const expired = queued({ approvedAt: new Date(Date.now() - 30 * 3600_000) });
  const { db } = fakeDb(expired, { ...ON });
  await assert.rejects(() => claimTask("t1", "salutem-vps", db, open), /approval is older than 24 h/);
  await setSendMode("t1", "auto", "hub:owner", db, open);
  assert.ok(Date.now() - (expired.approvedAt as Date).getTime() < 5000);
});

// ── The buyer wrote again ────────────────────────────────────────────

const msg = (over: Partial<CaseMessage> & { id: string }): CaseMessage => ({ storeIndex: 1, storeEmail: "amazon@salutem.solutions", amazonOrderId: ORDER, gmailThreadId: "th1", gmailMessageId: null, receivedAt: null, createdAt: new Date("2026-11-25T17:30:00Z"), status: "ANALYZED", responseSentAt: null, ...over });

// Owner case, 2026-11-29: a reply was approved 17 minutes after the buyer's second message.
test("a buyer message that arrived later makes the earlier card's reply stale", async () => {
  const first = msg({ id: "m1", receivedAt: new Date("2026-11-25T17:21:49Z"), createdAt: new Date("2026-11-25T17:30:53Z") });
  let where: Row = {};
  const rows = [
    { id: "m0", receivedAt: new Date("2026-11-24T10:00:00Z"), createdAt: new Date("2026-11-24T10:05:00Z") },
    { id: "m2", receivedAt: new Date("2026-11-29T23:10:57Z"), createdAt: new Date("2026-11-29T23:20:50Z") },
    { id: "m3", receivedAt: null, createdAt: new Date("2026-11-29T23:40:00Z") },
  ];
  const db = { buyerMessage: { findMany: async (args: { where: Row }) => { where = args.where; return rows; } } } as unknown as Pick<typeof prisma, "buyerMessage">;
  assert.deepEqual((await newerBuyerMessages(first, db)).map((r) => r.id), ["m2", "m3"], "only messages after this one, oldest first");
  assert.deepEqual(where.NOT, { source: "screenshot" }, "a row read off the Seller Central screen is not a buyer message");
  assert.deepEqual(where.status, { in: ["NEW", "ANALYZED"] }, "only unanswered ones");
  assert.equal(where.direction, "incoming");
  assert.deepEqual(where.id, { not: "m1" });
  // The same order — or an orderless follow-up in the same Gmail thread; never another order's message of that thread.
  assert.deepEqual(where.OR, [{ amazonOrderId: ORDER }, { gmailThreadId: "th1", amazonOrderId: null }]);
  assert.deepEqual(await newerBuyerMessages({ ...first, amazonOrderId: null, gmailThreadId: null }, db), [], "no order and no thread: nothing to compare");
});

test("two messages of the same minute: exactly one of them is the latest", async () => {
  const at = new Date("2026-11-29T23:10:00Z");
  const a = msg({ id: "a", receivedAt: at, createdAt: new Date("2026-11-29T23:20:00Z") });
  const b = msg({ id: "b", receivedAt: at, createdAt: new Date("2026-11-29T23:20:00Z") });
  const dbFor = (other: CaseMessage) => ({ buyerMessage: { findMany: async () => [{ id: other.id, receivedAt: other.receivedAt, createdAt: other.createdAt }] } }) as unknown as Pick<typeof prisma, "buyerMessage">;
  const aSeesNewer = (await newerBuyerMessages(a, dbFor(b))).length;
  const bSeesNewer = (await newerBuyerMessages(b, dbFor(a))).length;
  assert.equal(aSeesNewer + bSeesNewer, 1, "never both stale, never both the latest");
  assert.ok(compareArrival(arrivalKey(a), arrivalKey(b)) < 0);
});

test("mail can know of a follow-up before the hub has taken it in", () => {
  const first = msg({ id: "m1", gmailMessageId: "g1" });
  const sources = (messages: { id: string; sender: string; date: string; text: string }[], stale = false) =>
    ({ mail: { accounts: [{ account: "amazon@salutem.solutions", stale, lastSuccessfulCheckAt: "2026-11-29T23:44:00Z" }], historyItems: [{ account: "amazon@salutem.solutions", order: ORDER, thread: "th1", threadIds: ["th1"], buyer: "Jason", messages }] } }) as unknown as QueueSources;
  const g1 = { id: "g1", sender: "buyer", date: "2026-11-25T17:21:49Z", text: "half of my order" };
  const g2 = { id: "g2", sender: "buyer", date: "2026-11-29T23:10:57Z", text: "I am requesting a refund" };
  assert.equal(newerBuyerMessageInMail(first, sources([g1])), null);
  assert.deepEqual(newerBuyerMessageInMail(first, sources([g1, g2])), { at: g2.date });
  assert.deepEqual(newerBuyerMessageInMail(first, sources([g1, { ...g2, date: g1.date }])), { at: g1.date }, "same second, later in the conversation");
  assert.equal(newerBuyerMessageInMail(first, sources([g1, { ...g2, sender: "seller" }])), null, "our own reply is not a follow-up");
  assert.equal(newerBuyerMessageInMail(first, sources([g1, g2], true)), null, "a stale mail history proves nothing");
  assert.equal(newerBuyerMessageInMail(first, sources([g2])), null, "mail has not seen this message: proves nothing");
  assert.equal(newerBuyerMessageInMail(msg({ id: "m1" }), sources([g1, g2])), null, "a row without a Gmail id cannot be placed in the conversation");
});

test("Amazon's confirmation right after the sender's own Send click is the agent's reply, not a manual one", () => {
  const click = JSON.stringify({ phase: "verify", sendClickedAt: "2026-11-30T01:41:01.387020+00:00" });
  // 29.11: the confirmation of the reply to the last buyer came 12 seconds after the click.
  assert.equal(agentClickedThis(click, new Date("2026-11-30T01:41:13Z")), true);
  // The mail clock may run a little behind the hub clock.
  assert.equal(agentClickedThis(click, new Date("2026-11-30T01:40:10Z")), true);
  assert.equal(agentClickedThis(click, new Date("2026-11-30T01:38:00Z")), false, "a reply from before the click is someone else's");
  assert.equal(agentClickedThis(click, new Date("2026-11-30T01:47:00Z")), false, "six minutes later is another reply");
  // The attempt stopped before the click (phase "send" is written first): a manual reply
  // three minutes later must not be credited to the agent.
  const intentOnly = JSON.stringify({ phase: "send", sendClickedAt: "2026-11-30T01:41:01Z" });
  assert.equal(agentClickedThis(intentOnly, new Date("2026-11-30T01:44:00Z")), false);
  assert.equal(agentClickedThis(JSON.stringify({ phase: "fill" }), new Date("2026-11-30T01:41:13Z")), false, "no click, no claim");
  assert.equal(agentClickedThis(JSON.stringify({ phase: "verify", sendClickedAt: 5 }), new Date("2026-11-30T01:41:13Z")), false);
  assert.equal(agentClickedThis(null, new Date("2026-11-30T01:41:13Z")), false);
  assert.equal(agentClickedThis("not json", new Date("2026-11-30T01:41:13Z")), false);
});

// ── Text ─────────────────────────────────────────────────────────────

test("the approved text has one newline style and no outer blank space", () => {
  assert.equal(normalizeBody("  Hello,\r\n\r\nThanks\rBye \n"), "Hello,\n\nThanks\nBye");
  assert.equal(bodyHash(normalizeBody("A\r\nB")), bodyHash("A\nB"));
});

test("what the reply answers is handed to the sender as the buyer's own words", () => {
  assert.equal(buyerWords("I am requesting a refund because you guys did not send me what I bought \r\n\r\n  \r\n\r\n    \t  View Message"), "I am requesting a refund because you guys did not send me what I bought");
  assert.equal(buyerWords(null), "");
});
