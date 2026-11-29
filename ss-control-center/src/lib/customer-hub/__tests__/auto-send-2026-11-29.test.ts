/**
 * Auto-send (owner, 2026-11-29): his switch, his choice per reply of who
 * sends it, and the one-time permit the VPS sender needs before the Send click.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "@/lib/prisma";
import {
  SEND_EXECUTOR_SEEN_KEY,
  SEND_TRANSPORT_KEY,
  SEND_TRANSPORT_LOG_KEY,
  SEND_TRANSPORT_MODE,
  autoSendState,
  bodyHash,
  claimMark,
  noteExecutorSeen,
  readPermit,
  setSendTransport,
  verifySentEvidence,
} from "../send-verification";
import { claimTask, completeTask, issueSendPermit, listTasks, nothingSent, normalizeBody, sendModeOf, setSendMode } from "../cs-tasks";
import { newerBuyerMessages } from "../case-queue";

const ORDER = "114-9973587-4401856";
const BODY = "Hello,\n\nThank you for your message.\n\nBest regards,\nSalutem Solutions";

/** An in-memory stand-in for the two tables these rules touch. */
function fakeDb(task: Record<string, unknown> | null, settings: Record<string, string> = {}) {
  const row = task;
  const matches = (where: Record<string, unknown>) =>
    Boolean(row) &&
    Object.entries(where).every(([k, v]) => {
      const have = row![k];
      if (v && typeof v === "object" && !(v instanceof Date) && "in" in (v as object)) return ((v as { in: unknown[] }).in || []).includes(have);
      if (v && typeof v === "object" && !(v instanceof Date) && "not" in (v as object)) return have !== (v as { not: unknown }).not;
      if (v instanceof Date || have instanceof Date) return (have as Date | null)?.getTime?.() === (v as Date | null)?.getTime?.();
      return have === v;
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
      findUnique: async () => row,
      findUniqueOrThrow: async () => {
        if (!row) throw new Error("not found");
        return row;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) => (row && row.status === where.status ? [row] : []),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(row!, data);
        return { count: 1 };
      },
    },
    buyerMessage: { findUnique: async () => ({ id: "m1", storeIndex: 1 }), updateMany: async () => ({ count: 1 }), update: async () => ({}), upsert: async () => ({}) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return { db: db as unknown as typeof prisma, settings };
}

const claimed = (over: Record<string, unknown> = {}) => ({
  id: "t1",
  kind: "SEND",
  status: "CLAIMED",
  storeIndex: 1,
  amazonOrderId: ORDER,
  buyerMessageId: "m1",
  cardId: null,
  payloadJson: JSON.stringify({ body: BODY }),
  approvedAt: new Date(Date.now() - 60_000),
  approvedBy: "owner via hub:test",
  claimedAt: new Date(Date.now() - 30_000),
  claimedBy: "salutem-vps#tok-1",
  completedAt: null,
  resultJson: null as string | null,
  error: null,
  ...over,
});
const ON = { [SEND_TRANSPORT_KEY]: SEND_TRANSPORT_MODE };
const open = async () => undefined;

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

test("a reply the owner sends himself is never offered to the sender", async () => {
  const manual = claimed({ status: "MANUAL", claimedBy: null, claimedAt: null });
  assert.equal(sendModeOf(manual), "manual");
  assert.deepEqual(await listTasks(1, "SEND", fakeDb(manual, { ...ON }).db), []);
  const queued = claimed({ status: "QUEUED", claimedBy: null, claimedAt: null });
  assert.equal(sendModeOf(queued), "auto");
  assert.equal((await listTasks(1, "SEND", fakeDb(queued, { ...ON }).db)).length, 1);
  assert.deepEqual(await listTasks(1, "SEND", fakeDb(queued).db), [], "switch off: nothing is listed");
});

test("permit: once per claim, only for the approved order and text, only while the switch is on", async () => {
  const hash = bodyHash(BODY);
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, hash, fakeDb(claimed()).db, open), /switched off/);
  await assert.rejects(() => issueSendPermit("t1", "other", ORDER, hash, fakeDb(claimed(), { ...ON }).db, open), /not the current claim/);
  await assert.rejects(() => issueSendPermit("t1", "tok-1", "111-1111111-1111111", hash, fakeDb(claimed(), { ...ON }).db, open), /order/);
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, bodyHash(BODY + " "), fakeDb(claimed(), { ...ON }).db, open), /text/);
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, hash, fakeDb(claimed({ approvedAt: new Date(Date.now() - 25 * 3600_000) }), { ...ON }).db, open), /approval/);
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, hash, fakeDb(claimed({ claimedAt: new Date(Date.now() - 31 * 60_000) }), { ...ON }).db, open), /claim is older/);
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, hash, fakeDb(claimed({ status: "QUEUED" }), { ...ON }).db, open), /not the current claim/);
  await assert.rejects(
    () => issueSendPermit("t1", "tok-1", ORDER, hash, fakeDb(claimed(), { ...ON }).db, async () => { throw new Error("answered by mail"); }),
    /no longer open \(answered by mail\)/,
  );

  const row = claimed();
  const { db } = fakeDb(row, { ...ON });
  const granted = await issueSendPermit("t1", "tok-1", ORDER, hash, db, open);
  assert.ok(granted.permit && Date.parse(granted.expiresAt) > Date.now());
  assert.equal(readPermit(row.resultJson)?.claim, claimMark("tok-1"));
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, hash, db, open), /already issued/);
});

test("turning the switch off after the claim refuses the permit — the emergency stop", async () => {
  const { db, settings } = fakeDb(claimed(), { ...ON });
  settings[SEND_TRANSPORT_KEY] = "off";
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, bodyHash(BODY), db, open), /switched off/);
});

test("a send is recorded only with the permit of this claim and a click inside the permit's life", async () => {
  const row = claimed();
  const { db } = fakeDb(row, { ...ON });
  const granted = await issueSendPermit("t1", "tok-1", ORDER, bodyHash(BODY), db, open);
  const now = new Date();
  const proof = {
    source: "seller_central_screen", method: "uia_read", storeIndex: 1, orderId: ORDER, bodySha256: bodyHash(BODY),
    sentAt: new Date(now.getTime() - 2000).toISOString(), observedAt: new Date(now.getTime() - 500).toISOString(),
    sellerMessageVisible: true, followsBuyerMessage: true, afterReload: true, processingResponse: false, evidenceRef: "uia-thread.json", permit: granted.permit,
  };
  const check = (over: Record<string, unknown>, t: Record<string, unknown> = row) => () => verifySentEvidence(t as never, { sentVerification: { ...proof, ...over } }, now);
  assert.doesNotThrow(check({}));
  assert.throws(check({ permit: "forged" }));
  assert.throws(check({ permit: undefined }));
  assert.throws(check({ followsBuyerMessage: false }), "the seller message must stand after the buyer's");
  assert.throws(check({ afterReload: false }));
  assert.throws(check({ processingResponse: true }));
  assert.throws(check({ method: "clipboard_read" }));
  assert.throws(check({ bodySha256: bodyHash("other text") }));
  assert.throws(check({ sentAt: new Date(Date.parse(granted.expiresAt) + 5 * 60_000).toISOString(), observedAt: new Date(Date.parse(granted.expiresAt) + 6 * 60_000).toISOString() }), "a click after the permit expired");
  assert.throws(check({ sentAt: new Date(Date.parse(granted.issuedAt) - 5 * 60_000).toISOString() }), "a click before the permit was issued");
  assert.throws(check({ observedAt: new Date(now.getTime() - 10_000).toISOString() }), "observed before the click");
  // The same permit under another claim of the task proves nothing.
  assert.throws(check({}, { ...row, claimedBy: "salutem-vps#tok-2" }));
  assert.throws(check({}, { ...row, resultJson: null }));
});

test("after a permit the sender cannot say 'nothing was attempted'; a failure keeps the hub's permit record", async () => {
  const row = claimed();
  const { db } = fakeDb(row, { ...ON });
  await issueSendPermit("t1", "tok-1", ORDER, bodyHash(BODY), db, open);
  await assert.rejects(() => completeTask("t1", "NOT_ATTEMPTED", { result: { phase: "precheck" }, claimToken: "tok-1" }, db), /permit was issued/);
  await completeTask("t1", "FAILED", { result: { phase: "presend", sendClickedAt: null }, error: "Send control lost its place", claimToken: "tok-1" }, db);
  assert.equal(row.status, "FAILED");
  const saved = JSON.parse(row.resultJson!);
  assert.equal(saved.permitIssued.claim, claimMark("tok-1"));
  assert.equal(nothingSent(row), true, "typed and cleared, never clicked");
});

test("nothing-sent is decided by the executor's own record of the click", () => {
  const failed = (result: Record<string, unknown>) => ({ status: "FAILED", resultJson: JSON.stringify(result) });
  for (const phase of ["preflight", "locate", "precheck", "compose", "fill", "presend", "permit"]) assert.equal(nothingSent(failed({ phase })), true, phase);
  assert.equal(nothingSent(failed({ phase: "presend", sendClickedAt: "2026-11-29T20:00:00Z" })), false);
  assert.equal(nothingSent(failed({ phase: "send" })), false);
  assert.equal(nothingSent(failed({ phase: "verify" })), false);
  assert.equal(nothingSent(failed({})), false, "no phase: unresolved");
  assert.equal(nothingSent({ status: "UNKNOWN", resultJson: JSON.stringify({ phase: "fill" }) }), false);
});

test("the owner changes who sends: to the sender is a fresh approval; a running or unknown attempt is not touched", async () => {
  const stale = new Date(Date.now() - 20 * 3600_000);
  const manual = claimed({ status: "MANUAL", claimedBy: null, claimedAt: null, approvedAt: stale });
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(manual).db, open), /switched off/);
  const on = fakeDb(manual, { ...ON }).db;
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", on, async () => { throw new Error("answered"); }), /answered/);
  assert.equal(manual.status, "MANUAL");
  await setSendMode("t1", "auto", "hub:owner", on, open);
  assert.equal(manual.status, "QUEUED");
  assert.ok((manual.approvedAt as Date).getTime() > stale.getTime(), "approval renewed by the owner's click");
  await setSendMode("t1", "manual", "hub:owner", on, open);
  assert.equal(manual.status, "MANUAL");

  await assert.rejects(() => setSendMode("t1", "manual", "hub:owner", fakeDb(claimed(), { ...ON }).db, open), /right now/);
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(claimed({ status: "UNKNOWN" }), { ...ON }).db, open), /unknown/);
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(claimed({ status: "SENT_VERIFIED" }), { ...ON }).db, open), /nothing to change/);
  // An attempt that provably sent nothing may be handed over again, or taken back.
  const failed = claimed({ status: "FAILED", resultJson: JSON.stringify({ phase: "locate" }) });
  await setSendMode("t1", "auto", "hub:owner", fakeDb(failed, { ...ON }).db, open);
  assert.equal(failed.status, "QUEUED");
  assert.equal(failed.claimedBy, null);
  // One that clicked Send and failed is not.
  const clicked = claimed({ status: "FAILED", resultJson: JSON.stringify({ phase: "verify", sendClickedAt: "2026-11-29T20:00:00Z" }) });
  await assert.rejects(() => setSendMode("t1", "auto", "hub:owner", fakeDb(clicked, { ...ON }).db, open), /nothing to change/);
});

test("the approved text has one newline style and no outer blank space", () => {
  assert.equal(normalizeBody("  Hello,\r\n\r\nThanks\rBye \n"), "Hello,\n\nThanks\nBye");
  assert.equal(bodyHash(normalizeBody("A\r\nB")), bodyHash("A\nB"));
});

// Owner case, 2026-11-29: a reply was approved 17 minutes after the buyer's second message.
test("a buyer message that arrived later makes the earlier card's reply stale", async () => {
  const first = { id: "m1", storeIndex: 1, amazonOrderId: ORDER, receivedAt: new Date("2026-11-25T17:21:49Z"), createdAt: new Date("2026-11-25T17:30:53Z") };
  let where: Record<string, unknown> = {};
  const rows = [
    { id: "m0", receivedAt: new Date("2026-11-24T10:00:00Z"), createdAt: new Date("2026-11-24T10:05:00Z") },
    { id: "m2", receivedAt: new Date("2026-11-29T23:10:57Z"), createdAt: new Date("2026-11-29T23:20:50Z") },
    { id: "m3", receivedAt: null, createdAt: new Date("2026-11-29T23:40:00Z") },
  ];
  const db = { buyerMessage: { findMany: async (args: { where: Record<string, unknown> }) => { where = args.where; return rows; } } } as unknown as Pick<typeof prisma, "buyerMessage">;
  assert.deepEqual((await newerBuyerMessages(first, db)).map((r) => r.id), ["m2", "m3"], "only messages after this one, oldest first");
  assert.deepEqual(where.NOT, { source: "screenshot" }, "a row read off the Seller Central screen is not a buyer message");
  assert.deepEqual(where.status, { in: ["NEW", "ANALYZED"] }, "only unanswered ones");
  assert.equal(where.direction, "incoming");
  assert.deepEqual(where.id, { not: "m1" });
  assert.deepEqual(await newerBuyerMessages({ ...first, amazonOrderId: null }, db), [], "no order: nothing to compare");
});

test("the sender cannot take or send a reply once the buyer wrote again: the task is cancelled, the permit refused", async () => {
  const again = async () => { throw new Error("Blocked: the buyer wrote again"); };
  const queued = claimed({ status: "QUEUED", claimedBy: null, claimedAt: null });
  await assert.rejects(() => claimTask("t1", "salutem-vps", fakeDb(queued, { ...ON }).db, again), /no longer open \(Blocked: the buyer wrote again\)/);
  assert.equal(queued.status, "CANCELLED");
  // The follow-up may land after the claim: the permit is the last gate.
  const running = claimed();
  await assert.rejects(() => issueSendPermit("t1", "tok-1", ORDER, bodyHash(BODY), fakeDb(running, { ...ON }).db, again), /Permit refused: the case is no longer open/);
  assert.equal(readPermit(running.resultJson), null);
  // Otherwise the claim goes through and carries a token.
  const fine = claimed({ status: "QUEUED", claimedBy: null, claimedAt: null });
  const got = await claimTask("t1", "salutem-vps", fakeDb(fine, { ...ON }).db, open);
  assert.equal(fine.status, "CLAIMED");
  assert.ok(got.claimToken && String(fine.claimedBy).endsWith(`#${got.claimToken}`));
});
