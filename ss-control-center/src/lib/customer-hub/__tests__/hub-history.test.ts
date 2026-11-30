/** History filters, pagination and endpoint access with fixture data only. */
import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { isDay } from "../hub-days";
import { HISTORY_CANDIDATE_CAP, historyRow, matchesHistory, pageHistoryCandidates, parseHistoryQuery, type HistoryDbRow } from "../hub-history";

const NOW = new Date("2026-11-29T22:00:00Z");
const BASE: HistoryDbRow = {
  id: "cmx123", createdAt: new Date("2026-11-28T13:00:00Z"), receivedAt: new Date("2026-11-26T13:00:00Z"),
  storeIndex: 1, customerName: null, amazonOrderId: "114-9973587-4401856", orderTotal: 115.69,
  product: "Example product", asin: null, productType: "Frozen", problemType: "T4,T6", action: "partial_refund",
  status: "SENT", resolution: null, responseSentAt: new Date("2026-11-27T19:00:00Z"), responseSentVia: "VPS_AGENT",
  editedResponse: null, suggestedResponse: null,
};
const query = (search: string) => parseHistoryQuery(new URLSearchParams(search), NOW);

test("History matches each normalised code and delivery excludes other complaints", () => {
  for (const q of ["type=t4", "type=T6", "type=problem", "type=delivery"]) assert.equal(matchesHistory(BASE, query(q)), true);
  assert.equal(matchesHistory({ ...BASE, problemType: "t6" }, query("type=delivery")), false);
  assert.equal(matchesHistory({ ...BASE, problemType: "T10" }, query("type=T1")), false);
  assert.equal(matchesHistory(BASE, query("q=jason"), "Jason"), true);
});

test("mail-resolved rows are answered with unknown timing, and both VPS send modes are agent replies", () => {
  for (const resolution of ["auto_resolved_gmail_thread", "auto_resolved_our_reply_in_thread"]) {
    const row = { ...BASE, status: "RESOLVED", resolution, responseSentAt: null, responseSentVia: null };
    const answer = historyRow(row, NOW);
    assert.deepEqual([answer.state, answer.answeredAt, answer.replyHours, answer.decision], ["answered", null, null, null]);
    assert.equal(matchesHistory(row, query("status=answered")), true);
    assert.equal(matchesHistory(row, query("status=closed")), false);
  }
  assert.equal(historyRow({ ...BASE, status: "RESOLVED", responseSentAt: null }, NOW).state, "closed");
  assert.equal(historyRow(BASE, NOW).answeredBy, "agent");
  assert.equal(historyRow({ ...BASE, responseSentVia: "VPS_SCREEN_VERIFIED" }, NOW).answeredBy, "agent");
  assert.equal(historyRow({ ...BASE, responseSentVia: "SELLER_CENTRAL" }, NOW).answeredBy, "seller-central");
  assert.equal(historyRow({ ...BASE, responseSentAt: new Date("2026-11-25T00:00:00Z") }, NOW).replyHours, null);
});

test("declined and passed filters use only sent rows with the exact action", () => {
  for (const [action, decision] of [["no_refund", "declined"], ["redirect_amazon", "amazon"]]) {
    const row = { ...BASE, action };
    assert.equal(matchesHistory(row, query(`decision=${decision}`)), true);
    assert.equal(matchesHistory({ ...row, status: "RESOLVED", responseSentAt: null }, query(`decision=${decision}`)), false);
    const oldGuess = { ...row, action: "clarify", whoShouldPay: "buyer" };
    assert.equal(matchesHistory(oldGuess, query(`decision=${decision}`)), false);
  }
});

test("calendar dates and the entire keyset cursor must be valid", () => {
  assert.equal(isDay("2026-02-30"), false);
  assert.equal(isDay("2024-02-29"), true);
  assert.throws(() => query("from=2026-02-30"), /Invalid history start date/);
  assert.throws(() => query("to=2026-02-30"), /Invalid history end date/);
  for (const value of ["", "abc", "8640000000000001_cmx123", "1e12_cmx123", "1795000000000_", "1795000000000_cmx123_extra", "1795000000000_cmx123%0A"]) {
    assert.throws(() => query(`cursor=${value}`), /Invalid history cursor/);
  }
  assert.throws(() => query("cursor=1795000000000_cmx123&cursor=1795000000000_cmx123"), /Invalid history cursor/);
  assert.deepEqual(query("cursor=1795000000000_cmx123").cursor, { at: new Date(1795000000000), id: "cmx123" });
  assert.equal(query("from=2020-01-01&to=2026-11-29").from, "2025-10-26");
});

test("the fallback date participates in sort, display and keyset pagination", () => {
  const fallback = { ...BASE, receivedAt: null };
  const page = pageHistoryCandidates([BASE, fallback], query("limit=1"), NOW);
  assert.equal(page.rows[0].receivedAt, BASE.createdAt.toISOString());
  assert.equal(page.rows[0].replyHours, null);
  assert.equal(query(`cursor=${page.nextCursor}`).cursor?.at.getTime(), BASE.createdAt.getTime());
});

test("a search with no matches in the candidate budget still returns a cursor", () => {
  const candidates = Array.from({ length: HISTORY_CANDIDATE_CAP + 1 }, (_, i) => ({ ...BASE, id: `m${String(i).padStart(5, "0")}` }));
  candidates[0].customerName = "Target";
  const page = pageHistoryCandidates(candidates, query("q=target"), NOW);
  assert.equal(page.rows.length, 0);
  assert.equal(query(`cursor=${page.nextCursor}`).cursor?.id, "m00001");
});

test("both routes gate module access; invalid cursors return 400, including exact drill-downs", async () => {
  const oldSecret = process.env.NEXTAUTH_SECRET;
  process.env.NEXTAUTH_SECRET = "customer-hub-route-test-session-key";
  const global = globalThis as typeof globalThis & { prisma?: unknown };
  const oldPrisma = global.prisma;
  let role = "staff";
  let modules: string[] = [];
  const dataReads: Array<{ where: Record<string, unknown>; take: number }> = [];
  let messageReads: (query: (typeof dataReads)[number]) => unknown[] = () => [];
  global.prisma = {
    user: { findUnique: async () => ({ id: "fixture", role }) },
    role: { findUnique: async () => ({ modules }) },
    buyerMessage: { findMany: async (query: (typeof dataReads)[number]) => { dataReads.push(query); return messageReads(query); } },
    atozzClaim: { findMany: async () => [], findFirst: async () => null },
    setting: { findMany: async () => [], findUnique: async () => null },
  };
  try {
    const { createSessionToken } = await import("@/lib/auth");
    const dashboard = await import("@/app/api/customer-hub/dashboard/route");
    const history = await import("@/app/api/customer-hub/history/route");
    const cookie = `sscc-session=${createSessionToken("fixture")}`;
    const request = (path: string, signed = true, post?: string) => new NextRequest(`http://local.test/api/customer-hub/${path}`, {
      headers: signed ? { cookie } : {},
      ...(post === undefined ? {} : { method: "POST", body: post }),
    });
    for (const [route, path] of [[dashboard.GET, "dashboard"], [history.GET, "history"]] as const) {
      assert.equal((await route(request(path, false))).status, 401);
      assert.equal((await route(request(path))).status, 403);
    }
    assert.equal(dataReads.length, 0);
    modules = ["customer-hub"];
    assert.equal((await history.GET(request("history?cursor=invalid"))).status, 400);
    assert.equal((await history.POST(request("history?cursor=invalid", true, '["cmx123"]'))).status, 400);
    assert.equal((await history.POST(request("history", true, '{}'))).status, 400);
    assert.equal((await history.GET(request("history?from=2026-11-01&to=2026-11-02&q=example"))).status, 200);
    assert.deepEqual(dataReads.map((q) => q.take), [HISTORY_CANDIDATE_CAP + 1, HISTORY_CANDIDATE_CAP + 1]);
    const range = { gte: new Date("2026-11-01T04:00:00Z"), lt: new Date("2026-11-03T05:00:00Z") };
    assert.deepEqual(dataReads[0].where.receivedAt, range);
    assert.equal(dataReads[1].where.receivedAt, null);
    assert.deepEqual(dataReads[1].where.createdAt, range);
    assert.equal((await history.POST(request("history", true, '["cmx123"]'))).status, 200);
    assert.deepEqual(dataReads.at(-1)?.where.id, { in: ["cmx123"] });
    assert.equal(dataReads.at(-1)?.take, 1);
    assert.equal((await dashboard.GET(request("dashboard"))).status, 200);
    modules = [];
    role = "admin";
    assert.equal((await dashboard.GET(request("dashboard"))).status, 200);
    assert.equal((await history.GET(request("history"))).status, 200);

    const { loadHubDashboard } = await import("../hub-dashboard");
    const old = { ...BASE, id: "c-old", action: "full_refund", receivedAt: new Date("2026-08-12T10:00:00Z"), responseSentAt: new Date("2026-08-12T11:00:00Z") };
    const repeated = { ...BASE, action: old.action };
    const replyRows = [old, repeated].map((row) => ({ ...row, channel: "Amazon", direction: "incoming", source: "gmail", gmailThreadId: null, service: null, caseStage: null }));
    messageReads = (q) => q.where.amazonOrderId ? replyRows : [replyRows[1]];
    const computed = await loadHubDashboard({ now: NOW, period: 30 });
    assert.deepEqual(dataReads.at(-1)?.where.amazonOrderId, { in: [BASE.amazonOrderId] });
    assert.equal(computed.volume.messages, 1);
    assert.equal(computed.money.promised.count, 0);
    assert.equal(computed.truncated, false);

    messageReads = (q) => q.where.amazonOrderId ? Array.from({ length: q.take }, () => replyRows[1]) : [replyRows[1]];
    const capped = await loadHubDashboard({ now: NOW, period: 30 });
    assert.equal(capped.truncated, true);
    assert.equal(capped.money.promised.count, 0);
  } finally {
    global.prisma = oldPrisma;
    if (oldSecret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = oldSecret;
  }
});
