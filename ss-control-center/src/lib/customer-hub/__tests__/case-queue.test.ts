/** Mail is the signal; the screen only annotates (owner, 2026-11-29). Evidence is exact. */
import test from "node:test";
import assert from "node:assert/strict";
import { caseEvidence, findMailItem, mailEvidence, mailVerdict, screenVerdict, type CaseMessage, type QueueSources } from "../case-queue";
import type { MailItem, MailMessage } from "../mail-inbox-rules";

const ACCOUNT = "amazon@salutem.solutions";
const ORDER = "114-9973587-4401856";
const received = new Date("2026-11-25T17:21:00Z");
const mail = (id: string, sender: "buyer" | "seller", date: string): MailMessage => ({
  id, thread: "19ab12cd34ef", date, sender, buyer: "Jason", subject: "s", order: ORDER, text: "t", truncated: false, bodyAvailable: true,
});
const BUYER_1 = mail("g1", "buyer", "2026-11-25T17:21:30Z");
const item = (messages: MailMessage[] = [BUYER_1], over: Partial<MailItem> = {}): MailItem => {
  const last = messages[messages.length - 1];
  return {
    account: ACCOUNT, buyer: "Jason", date: "2026-11-25 17:21", subject: "Different from what I ordered", thread: "19ab12cd34ef",
    order: ORDER, threadIds: ["19ab12cd34ef"], lastMessageAt: last?.date, lastSender: last?.sender,
    status: last?.sender === "seller" ? "sent" : "awaiting_reply", messages, ...over,
  };
};
const message = (over: Partial<CaseMessage> = {}): CaseMessage => ({
  id: "m1", storeIndex: 1, storeEmail: ACCOUNT, amazonOrderId: ORDER, gmailThreadId: "19ab12cd34ef", gmailMessageId: "g1",
  receivedAt: received, createdAt: received, status: "ANALYZED", responseSentAt: null, ...over,
});
const sources = (items: MailItem[], opts: { mailStale?: boolean; screen?: Partial<QueueSources["screen"]> } = {}) =>
  ({
    mail: { accounts: [{ account: ACCOUNT, stale: Boolean(opts.mailStale), lastSuccessfulCheckAt: "2026-11-29T18:00:00Z" }], historyItems: items, items },
    screen: { stale: true, readStatus: "unknown", lastScanAt: null, threads: [], ...opts.screen },
  }) as unknown as QueueSources;

test("a buyer email with no later reply is awaiting", () => {
  assert.equal(mailVerdict(item(), message()), "awaiting");
  assert.equal(mailVerdict(item([BUYER_1], { status: "needs_review" }), message()), "awaiting");
  assert.equal(mailVerdict(null, message()), "unknown");
});

test("answered needs this very message in mail and a seller message after it", () => {
  const replied = item([BUYER_1, mail("s1", "seller", "2026-11-25T19:00:00Z")]);
  assert.deepEqual(mailEvidence(replied, message()), { verdict: "answered", replyAt: "2026-11-25T19:00:00Z" });
  // brenda, 01.11: an earlier reply must not close a later follow-up.
  const earlier = item([mail("s0", "seller", "2026-11-24T10:00:00Z"), BUYER_1]);
  assert.equal(mailVerdict(earlier, message()), "awaiting");
});

test("a reply that predates a follow-up the snapshot has not seen proves nothing", () => {
  // Reply sent 10:00, confirmed in Gmail 10:05; buyer wrote again at 10:03
  // (Date header) and that email reaches Gmail at 10:06. Snapshot at 10:05.
  const snapshot = item([mail("g0", "buyer", "2026-11-25T09:00:00Z"), mail("s1", "seller", "2026-11-25T10:05:00Z")]);
  const followUp = message({ gmailMessageId: "g2", receivedAt: new Date("2026-11-25T10:03:00Z") });
  assert.equal(mailVerdict(snapshot, followUp), "unknown");
  // Next snapshot contains it: still not answered.
  const next = item([...snapshot.messages!, mail("g2", "buyer", "2026-11-25T10:06:00Z")]);
  assert.equal(mailVerdict(next, followUp), "awaiting");
});

test("the no-reply list closes only a message the snapshot contains", () => {
  const resolved = item([BUYER_1], { status: "resolved" });
  assert.equal(mailVerdict(resolved, message()), "closed");
  assert.equal(mailVerdict(resolved, message({ gmailMessageId: "g-new" })), "unknown");
});

test("rows without a Gmail id need a clear time margin", () => {
  const row = message({ gmailMessageId: null, gmailThreadId: null });
  assert.equal(mailVerdict(item([BUYER_1, mail("s1", "seller", "2026-11-25T17:30:00Z")]), row), "awaiting");
  assert.equal(mailVerdict(item([BUYER_1, mail("s1", "seller", "2026-11-25T19:00:00Z")]), row), "answered");
});

test("the screen confirms, and its absence counts only for a complete later read", () => {
  const listed = { stale: false, readStatus: "ok", lastScanAt: "2026-11-25T18:00:00Z", threads: [{ order: ORDER }] };
  assert.equal(screenVerdict(listed, ORDER, received), "listed");
  assert.equal(screenVerdict({ ...listed, threads: [] }, ORDER, received), "not_listed");
  assert.equal(screenVerdict({ ...listed, threads: [], readStatus: "partial" }, ORDER, received), "unknown");
  assert.equal(screenVerdict({ ...listed, threads: [], lastScanAt: "2026-11-25T17:00:00Z" }, ORDER, received), "unknown");
  assert.equal(screenVerdict({ ...listed, stale: true }, ORDER, received), "unknown");
});

test("mail conversation is matched inside the same mailbox, by order or a non-conflicting thread", () => {
  assert.equal(findMailItem([item()], message())?.buyer, "Jason");
  assert.equal(findMailItem([item([BUYER_1], { order: null })], message())?.buyer, "Jason");
  assert.equal(findMailItem([item([BUYER_1], { account: "amz.commerce@salutem.solutions" })], message()), null);
  // Gmail put another order into the same thread: its reply is not ours.
  assert.equal(findMailItem([item([BUYER_1], { order: "111-0000000-0000000" })], message()), null);
});

test("a dead screen collector never hides a waiting buyer", () => {
  const ev = caseEvidence(message(), sources([item()]));
  assert.equal(ev.source, "amazon_mail");
  assert.equal(ev.mail, "awaiting");
  assert.equal(ev.screen, "unknown");
  assert.equal(ev.deadline, "2026-11-26T17:21:00.000Z");
});

test("stale mail falls back to the hub's own ingest instead of blocking", () => {
  const ev = caseEvidence(message(), sources([item([BUYER_1, mail("s1", "seller", "2026-11-25T19:00:00Z")])], { mailStale: true }));
  assert.equal(ev.source, "hub_ingest");
  assert.equal(ev.mail, "unknown");
  assert.equal(ev.replyAt, null);
});

test("a row saved without a mailbox (screen-review case) still finds its mail conversation", () => {
  const ev = caseEvidence(message({ storeEmail: null, gmailThreadId: null, gmailMessageId: null }), sources([item([BUYER_1, mail("s1", "seller", "2026-11-25T19:00:00Z")])]));
  assert.equal(ev.mail, "answered");
  assert.equal(ev.buyer, "Jason");
});
