/** Mail is the signal; the screen only annotates (owner, 2026-11-29). */
import test from "node:test";
import assert from "node:assert/strict";
import { caseEvidence, findMailItem, mailVerdict, screenVerdict, type CaseMessage, type QueueSources } from "../case-queue";
import type { MailItem } from "../mail-inbox-rules";

const ACCOUNT = "amazon@salutem.solutions";
const received = new Date("2026-11-25T17:21:00Z");
const item = (over: Partial<MailItem> = {}): MailItem => ({
  account: ACCOUNT, buyer: "Jason", date: "2026-11-25 17:21", subject: "Different from what I ordered", thread: "19ab12cd34ef",
  order: "114-9973587-4401856", threadIds: ["19ab12cd34ef"], lastMessageAt: "2026-11-25T17:21:00Z", lastSender: "buyer", status: "awaiting_reply", ...over,
});
const message = (over: Partial<CaseMessage> = {}): CaseMessage => ({
  id: "m1", storeIndex: 1, storeEmail: ACCOUNT, amazonOrderId: "114-9973587-4401856", gmailThreadId: "19ab12cd34ef",
  receivedAt: received, createdAt: received, status: "ANALYZED", responseSentAt: null, ...over,
});
const sources = (items: MailItem[], opts: { mailStale?: boolean; screen?: Partial<QueueSources["screen"]> } = {}) =>
  ({
    mail: { accounts: [{ account: ACCOUNT, stale: Boolean(opts.mailStale), lastSuccessfulCheckAt: "2026-11-29T18:00:00Z" }], historyItems: items, items },
    screen: { stale: true, readStatus: "unknown", lastScanAt: null, threads: [], ...opts.screen },
  }) as unknown as QueueSources;

test("a buyer email with no later reply is awaiting", () => {
  assert.equal(mailVerdict(item(), received), "awaiting");
  assert.equal(mailVerdict(item({ status: "needs_review" }), received), "awaiting");
  assert.equal(mailVerdict(null, received), "unknown");
});

test("Amazon's confirmation closes only messages that arrived before it", () => {
  const sent = item({ status: "sent", lastSender: "seller", lastMessageAt: "2026-11-25T19:00:00Z" });
  assert.equal(mailVerdict(sent, received), "answered");
  // brenda, 01.11: an earlier reply must not close a later follow-up.
  assert.equal(mailVerdict(sent, new Date("2026-11-26T10:00:00Z")), "awaiting");
  assert.equal(mailVerdict(item({ status: "resolved" }), received), "closed");
});

test("the screen confirms, and its absence counts only for a complete later read", () => {
  const listed = { stale: false, readStatus: "ok", lastScanAt: "2026-11-25T18:00:00Z", threads: [{ order: "114-9973587-4401856" }] };
  assert.equal(screenVerdict(listed, "114-9973587-4401856", received), "listed");
  assert.equal(screenVerdict({ ...listed, threads: [] }, "114-9973587-4401856", received), "not_listed");
  assert.equal(screenVerdict({ ...listed, threads: [], readStatus: "partial" }, "114-9973587-4401856", received), "unknown");
  assert.equal(screenVerdict({ ...listed, threads: [], lastScanAt: "2026-11-25T17:00:00Z" }, "114-9973587-4401856", received), "unknown");
  assert.equal(screenVerdict({ ...listed, stale: true }, "114-9973587-4401856", received), "unknown");
});

test("mail conversation is matched inside the same mailbox, by order or Gmail thread", () => {
  assert.equal(findMailItem([item()], message())?.buyer, "Jason");
  assert.equal(findMailItem([item({ order: null })], message())?.buyer, "Jason");
  assert.equal(findMailItem([item({ account: "amz.commerce@salutem.solutions" })], message()), null);
  assert.equal(findMailItem([item({ order: "111-0000000-0000000", threadIds: ["ffff0000aaaa"], thread: "ffff0000aaaa" })], message()), null);
});

test("a dead screen collector never hides a waiting buyer", () => {
  const ev = caseEvidence(message(), sources([item()]));
  assert.equal(ev.source, "amazon_mail");
  assert.equal(ev.mail, "awaiting");
  assert.equal(ev.screen, "unknown");
  assert.equal(ev.deadline, "2026-11-26T17:21:00.000Z");
});

test("stale mail falls back to the hub's own ingest instead of blocking", () => {
  const ev = caseEvidence(message(), sources([item({ status: "sent", lastSender: "seller", lastMessageAt: "2026-11-25T19:00:00Z" })], { mailStale: true }));
  assert.equal(ev.source, "hub_ingest");
  assert.equal(ev.mail, "unknown");
  assert.equal(ev.replyAt, null);
});

test("a reply seen in mail carries its time for the hub record", () => {
  const ev = caseEvidence(message(), sources([item({ status: "sent", lastSender: "seller", lastMessageAt: "2026-11-25T19:00:00Z" })]));
  assert.equal(ev.mail, "answered");
  assert.equal(ev.replyAt, "2026-11-25T19:00:00Z");
});

test("a row saved without a mailbox (screen-review case) still finds its mail conversation", () => {
  const sent = item({ status: "sent", lastSender: "seller", lastMessageAt: "2026-11-25T19:00:00Z" });
  const ev = caseEvidence(message({ storeEmail: null, gmailThreadId: null }), sources([sent]));
  assert.equal(ev.mail, "answered");
  assert.equal(ev.buyer, "Jason");
});
