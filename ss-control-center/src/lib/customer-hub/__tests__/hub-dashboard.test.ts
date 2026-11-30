/** Customer Hub dashboard and history: pure figures from fixture rows, no database. */
import test from "node:test";
import assert from "node:assert/strict";
import { COMPLAINT_CODES, COMPLAINT_TYPES, isComplaint, moneyDecision, typeCodes } from "../complaint-types";
import {
  buildHubDashboard,
  cleanProductTitle,
  cleanService,
  etDay,
  etDayStart,
  moneyEvents,
  normalizePeriod,
  openCasesNow,
  payoutCost,
  periodWindow,
  type HubClaimRow,
  type HubMessageRow,
} from "../hub-dashboard";
import { historyRow, historyWhere, parseHistoryQuery, type HistoryDbRow } from "../hub-history";
import { DECISION_MATRIX } from "../message-analyzer";

/** Sunday evening in New York. */
const NOW = new Date("2026-11-30T03:00:00Z");
const CONFIG = { cogsPercent: 40, replacementLabelCost: 12 };
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const daysAgo = (d: number) => hoursAgo(d * 24);

let seq = 0;
function msg(over: Partial<HubMessageRow> = {}): HubMessageRow {
  seq++;
  const receivedAt = over.receivedAt ?? daysAgo(3);
  return {
    id: `m${seq}`,
    createdAt: receivedAt,
    receivedAt,
    channel: "Amazon",
    source: "gmail",
    direction: "incoming",
    storeIndex: 1,
    amazonOrderId: `111-0000000-${String(seq).padStart(7, "0")}`,
    gmailThreadId: null,
    orderTotal: 100,
    product: "Salutem Vita - Sourdough English Muffins",
    asin: "B0FH2MRQ98",
    productType: "Dry",
    service: "UPS® Ground",
    problemType: "T6",
    action: "clarify",
    whoShouldPay: "none",
    status: "SENT",
    responseSentAt: new Date(receivedAt.getTime() + 2 * 3_600_000),
    ...over,
  };
}
const build = (rows: HubMessageRow[], opts: { claims?: HubClaimRow[]; period?: number; storeIndex?: number } = {}) =>
  buildHubDashboard({ rows, claims: opts.claims ?? [], config: CONFIG, now: NOW, period: opts.period ?? 30, storeIndex: opts.storeIndex });
/** A message early in the previous period, so the two periods can be compared. */
const anchor = () => msg({ receivedAt: daysAgo(58), problemType: "T18" });

test("every T-code of the decision matrix has a plain name, and no other code exists", () => {
  const list = DECISION_MATRIX.split("\n")[0].split("T-types:")[1];
  const codes = [...list.matchAll(/\bT(\d+)\b/g)].map((m) => `T${m[1]}`);
  assert.deepEqual([...new Set(codes)], COMPLAINT_CODES);
  for (const code of codes) assert.ok(COMPLAINT_TYPES[code].label.length > 3);
});

test("type codes: two reasons in one message, T1 is not T10, Walmart events are not types", () => {
  assert.deepEqual(typeCodes("T4+T6"), ["T4", "T6"]);
  assert.deepEqual(typeCodes("T10"), ["T10"]);
  assert.deepEqual(typeCodes("RETURN"), []);
  assert.deepEqual(typeCodes(null), []);
  assert.equal(isComplaint(["T10"]), false);
  assert.equal(isComplaint(["T10", "T4"]), true);
});

test("money decision: payout first, then Amazon, then declined", () => {
  assert.equal(moneyDecision("replacement", "us"), "replacement");
  assert.equal(moneyDecision("redirect_amazon", "buyer"), "amazon");
  assert.equal(moneyDecision("clarify", "amazon"), "amazon");
  assert.equal(moneyDecision("no_refund", "none"), "declined");
  assert.equal(moneyDecision("none", "buyer"), "declined");
  assert.equal(moneyDecision("clarify", "none"), null);
});

test("days are Eastern calendar days, across the end of daylight saving time", () => {
  assert.equal(etDay(NOW), "2026-11-29");
  assert.deepEqual(periodWindow(NOW, 30), { days: 30, from: "2026-10-31", to: "2026-11-29", prevFrom: "2026-10-01", prevTo: "2026-10-30" });
  assert.equal(etDayStart("2026-10-31").toISOString(), "2026-10-31T04:00:00.000Z");
  assert.equal(etDayStart("2026-11-02").toISOString(), "2026-11-02T05:00:00.000Z");
  assert.equal(normalizePeriod("90"), 90);
  assert.equal(normalizePeriod("365"), 30);
});

test("titles and services are stored in several spellings", () => {
  assert.equal(cleanProductTitle("2× Freshpet Select Chicken Recipe, 1 lb (B07NPDLZJN)"), "Freshpet Select Chicken Recipe, 1 lb");
  assert.equal(cleanProductTitle("Freshpet Select Chicken Recipe, 1 lb"), "Freshpet Select Chicken Recipe, 1 lb");
  assert.equal(cleanService("UPS Ground Saver (Tender to UPS only)"), "UPS Ground Saver");
  assert.equal(cleanService("FedEx 2Day® One Rate (Saturday)"), "FedEx 2Day One Rate");
  assert.equal(cleanService(null), null);
});

test("only mail from Amazon buyers is counted", () => {
  const d = build([
    anchor(),
    msg(),
    msg({ source: "screenshot" }),
    msg({ direction: "outgoing", source: "vps_agent" }),
    msg({ channel: "Walmart", source: "walmart_api", problemType: "RETURN" }),
    msg({ storeIndex: 2 }),
  ], { storeIndex: 1 });
  assert.equal(d.volume.messages, 1);
  assert.equal(d.volume.prevMessages, 1);
});

test("mistakes are counted by order, messages by message", () => {
  const order = "114-1111111-1111111";
  const d = build([
    anchor(),
    msg({ amazonOrderId: order, problemType: "T6", receivedAt: daysAgo(5) }),
    msg({ amazonOrderId: order, problemType: "T6", receivedAt: daysAgo(4) }),
    msg({ amazonOrderId: order, problemType: "T20", receivedAt: daysAgo(3) }),
    msg({ problemType: "T6" }),
    msg({ problemType: "T10", asin: "B000000001", product: "Other" }),
    msg({ problemType: null, asin: "B000000002", product: "Untyped" }),
  ]);
  assert.equal(d.volume.messages, 6);
  assert.equal(d.volume.cases, 4);
  assert.equal(d.volume.complaints, 2);
  assert.equal(d.volume.untyped, 1);
  const wrong = d.types.find((t) => t.code === "T6");
  assert.deepEqual([wrong?.count, wrong?.group, wrong?.share], [2, "problem", 0.5]);
  assert.equal(d.types.find((t) => t.code === "T10")?.group, "request");
  assert.equal(d.types[0].code, "T6");
  assert.equal(d.products.length, 1);
  assert.deepEqual([d.products[0].asin, d.products[0].complaints, d.products[0].orderValue], ["B0FH2MRQ98", 2, 200]);
  assert.deepEqual(d.products[0].problems, [{ code: "T6", label: "Wrong item", count: 2 }]);
  // A follow-up on an order that already names its reason is not a reason of its own.
  assert.equal(d.types.some((t) => t.code === "T20"), false);
  assert.equal(build([anchor(), msg({ problemType: "T20" })]).types[0].code, "T20");
  // The same problem with the same product twice is a pattern.
  assert.deepEqual(d.combos.map((c) => [c.code, c.asin, c.count]), [["T6", "B0FH2MRQ98", 2]]);
  assert.deepEqual(d.storage, { frozen: 0, dry: 2, untagged: 0 });
});

test("a problem that happened once with a product is not a pattern", () => {
  const d = build([anchor(), msg({ problemType: "T4", productType: "Frozen" }), msg({ problemType: "T5", productType: null })]);
  assert.deepEqual(d.combos, []);
  assert.deepEqual(d.storage, { frozen: 1, dry: 0, untagged: 1 });
});

test("delivery complaints are listed by shipping service, spellings merged", () => {
  const d = build([
    anchor(),
    msg({ problemType: "T4", service: "UPS Ground Saver (Tender to UPS only)" }),
    msg({ problemType: "T2", service: "UPS Ground Saver" }),
    msg({ problemType: "T5", service: null }),
    msg({ problemType: "T6", service: "FedEx Ground" }),
  ]);
  assert.deepEqual(d.shipping.rows.map((r) => [r.service, r.count]), [["UPS Ground Saver", 2]]);
  assert.deepEqual(d.shipping.rows[0].services.sort(), ["UPS Ground Saver", "UPS Ground Saver (Tender to UPS only)"]);
  assert.equal(d.shipping.unknown, 1);
});

test("reply speed is timed per reply from the oldest message it answered", () => {
  const order = "114-2222222-2222222";
  const reply = hoursAgo(40);
  const d = build([
    anchor(),
    // Two messages, one reply: one wait of 30 hours.
    msg({ amazonOrderId: order, receivedAt: hoursAgo(70), responseSentAt: reply }),
    msg({ amazonOrderId: order, receivedAt: hoursAgo(50), responseSentAt: reply }),
    msg({ receivedAt: hoursAgo(100), responseSentAt: hoursAgo(98) }),
    // The reply's clock ran a little behind the email's: zero, never negative.
    msg({ receivedAt: hoursAgo(90), responseSentAt: hoursAgo(90.2) }),
    // Still waiting: past 24 hours it is a missed deadline, inside it is not due yet.
    msg({ receivedAt: hoursAgo(30), status: "ANALYZED", responseSentAt: null }),
    msg({ receivedAt: hoursAgo(5), status: "NEW", responseSentAt: null }),
    // Closed in Amazon without our reply: nothing to time.
    msg({ receivedAt: hoursAgo(60), status: "RESOLVED", responseSentAt: null }),
  ]);
  assert.equal(d.speed.replies, 3);
  assert.equal(d.speed.medianReplyHours, 2);
  assert.equal(d.speed.due, 4);
  assert.equal(d.speed.within24h, 2);
  assert.equal(d.speed.share24h, 0.5);
  assert.deepEqual(d.queue, { waiting: 2, overdue: 1 });
});

test("the queue sets aside buyers silent for more than a week", () => {
  const open = { status: "ANALYZED", responseSentAt: null };
  assert.deepEqual(openCasesNow([msg({ ...open, receivedAt: daysAgo(9) }), msg({ ...open, receivedAt: daysAgo(40) }), msg({ ...open, receivedAt: hoursAgo(2) })], NOW), { waiting: 1, overdue: 0 });
});

test("money lost: refund, partial refund, replacement — one payout per order and kind", () => {
  assert.equal(payoutCost("full_refund", 100, CONFIG), 100);
  assert.equal(payoutCost("partial_refund", 100, CONFIG), 30);
  assert.equal(payoutCost("replacement", 100, CONFIG), 52);
  const order = "114-3333333-3333333";
  const d = build([
    anchor(),
    msg({ action: "full_refund", whoShouldPay: "us", orderTotal: 80 }),
    msg({ action: "partial_refund", whoShouldPay: "us", orderTotal: 50 }),
    // The follow-up repeats the decision: the replacement was shipped once.
    msg({ amazonOrderId: order, action: "replacement", whoShouldPay: "us", orderTotal: 35, receivedAt: daysAgo(6) }),
    msg({ amazonOrderId: order, action: "replacement", whoShouldPay: "us", orderTotal: 35, receivedAt: daysAgo(5), status: "RESOLVED" }),
    // Decided but not sent: no payout yet.
    msg({ action: "full_refund", whoShouldPay: "us", status: "ANALYZED", responseSentAt: null }),
    // A refund whose order total is not on record is not a refund of $0.
    msg({ action: "full_refund", whoShouldPay: "us", orderTotal: null }),
    // In the period before.
    msg({ action: "full_refund", whoShouldPay: "us", orderTotal: 20, receivedAt: daysAgo(40) }),
  ]);
  assert.deepEqual(d.money.lost.parts.map((p) => [p.key, p.amount, p.count, p.messageIds.length]), [["full_refund", 80, 1, 1], ["partial_refund", 15, 1, 1], ["replacement", 26, 1, 1]]);
  assert.equal(d.money.lost.total, 121);
  assert.equal(d.money.lost.unpriced, 1);
  assert.equal(d.money.lost.previous, 20);
});

test("money saved: an answered order we did not pay for, with nothing still waiting", () => {
  const paidLater = "114-4444444-4444444";
  const stillOpen = "114-5555555-5555555";
  const d = build([
    anchor(),
    msg({ action: "no_refund", whoShouldPay: "none", orderTotal: 60 }),
    msg({ action: "redirect_amazon", whoShouldPay: "amazon", orderTotal: 90 }),
    msg({ action: "none", whoShouldPay: "buyer", orderTotal: 40 }),
    // Asking for photos is not a decision about money.
    msg({ action: "clarify", whoShouldPay: "none", orderTotal: 500 }),
    // Declined first, refunded after: lost, not saved.
    msg({ amazonOrderId: paidLater, action: "no_refund", orderTotal: 70, receivedAt: daysAgo(6) }),
    msg({ amazonOrderId: paidLater, action: "full_refund", whoShouldPay: "us", orderTotal: 70, receivedAt: daysAgo(4) }),
    // Declined, and the buyer wrote again: not settled.
    msg({ amazonOrderId: stillOpen, action: "no_refund", orderTotal: 300, receivedAt: daysAgo(6) }),
    msg({ amazonOrderId: stillOpen, action: null, whoShouldPay: null, status: "NEW", responseSentAt: null, receivedAt: daysAgo(1) }),
  ]);
  assert.deepEqual(d.money.saved.parts.map((p) => [p.key, p.amount, p.count]), [["declined", 100, 2], ["amazon", 90, 1]]);
  assert.equal(d.money.saved.total, 190);
  assert.equal(d.money.lost.total, 70);
});

test("claims: counted when dated in the period; the archive's last record is reported", () => {
  const claim = (over: Partial<HubClaimRow>): HubClaimRow => ({ createdAt: daysAgo(3), claimType: "A_TO_Z", amazonDecision: null, amountCharged: null, amountSaved: null, storeIndex: 1, ...over });
  const d = build([anchor(), msg()], {
    claims: [
      claim({ amazonDecision: "AGAINST_US", amountCharged: 58.31 }),
      claim({ claimType: "CHARGEBACK", amazonDecision: "AGAINST_US", amountCharged: null }),
      claim({ amazonDecision: "AMAZON_FUNDED", amountSaved: 83.61 }),
      claim({ amazonDecision: "AMAZON_FUNDED", amountSaved: null }),
      claim({ createdAt: new Date("2026-04-12T15:00:00Z"), amazonDecision: "AGAINST_US", amountCharged: 113.15 }),
    ],
  });
  assert.deepEqual(d.money.lost.parts.map((p) => [p.key, p.amount, p.count]), [["atoz_lost", 58.31, 1]]);
  assert.equal(d.money.lost.unpriced, 1);
  assert.deepEqual(d.money.saved.parts.map((p) => [p.key, p.amount, p.count]), [["claims_won", 83.61, 1]]);
  assert.equal(d.money.saved.unpriced, 1);
  assert.deepEqual(d.money.claims, { inPeriod: 4, lastRecordDay: "2026-11-26" });
  assert.deepEqual(build([msg()], { claims: [claim({ createdAt: new Date("2026-04-12T15:00:00Z") })] }).money.claims, { inPeriod: 0, lastRecordDay: "2026-04-12" });
});

test("a period the hub joined halfway is not compared with", () => {
  // First message on record 20 days into the previous period.
  const d = build([msg({ receivedAt: daysAgo(40) }), msg(), msg({ action: "full_refund", whoShouldPay: "us" })]);
  assert.deepEqual(d.coverage, { firstDay: "2026-10-20", previousComparable: false });
  assert.equal(d.volume.prevMessages, null);
  assert.equal(d.volume.prevComplaints, null);
  assert.equal(d.speed.prevMedianReplyHours, null);
  assert.equal(d.money.lost.previous, null);
  assert.equal(d.types[0].previous, null);
  assert.equal(build([anchor(), msg()]).coverage.previousComparable, true);
});

test("the trend is a bar per day up to a month and a bar per week beyond", () => {
  const rows = [anchor(), msg({ receivedAt: hoursAgo(1) }), msg({ receivedAt: daysAgo(10), problemType: "T10" }), msg({ receivedAt: daysAgo(29) })];
  const month = build(rows);
  assert.equal(month.series.length, 30);
  assert.deepEqual([month.series[0].from, month.series[29].to], ["2026-10-31", "2026-11-29"]);
  assert.deepEqual(month.series[29], { from: "2026-11-29", to: "2026-11-29", messages: 1, complaints: 1 });
  assert.equal(month.series.reduce((s, b) => s + b.messages, 0), month.volume.messages);
  assert.equal(month.series.reduce((s, b) => s + b.complaints, 0), 2);
  const quarter = build(rows, { period: 90 });
  assert.equal(quarter.series.length, 13);
  assert.deepEqual([quarter.series[0].from, quarter.series[12].from, quarter.series[12].to], ["2026-09-01", "2026-11-23", "2026-11-29"]);
  assert.equal(quarter.series.reduce((s, b) => s + b.messages, 0), quarter.volume.messages);
  assert.equal(build(rows, { period: 7 }).series.length, 7);
});

test("money events are dated by the buyer's message, in Eastern time", () => {
  const events = moneyEvents([msg({ action: "full_refund", receivedAt: new Date("2026-11-10T03:30:00Z") })], [], CONFIG);
  assert.deepEqual(events.map((e) => [e.day, e.side, e.key, e.amount]), [["2026-11-09", "lost", "full_refund", 100]]);
});

// ── History ───────────────────────────────────────────────────────────

test("history query: the last 30 days by default, junk ignored, a reversed range put right", () => {
  const q = parseHistoryQuery(new URLSearchParams("type=t6&status=answered&decision=payout&productType=Frozen&service=UPS%20Ground&q=%20jason%20&store=1&limit=500"), NOW);
  assert.deepEqual([q.from, q.to, q.type, q.state, q.decision, q.productType, q.services, q.q, q.storeIndex, q.limit], ["2026-10-31", "2026-11-29", "T6", "answered", "payout", "Frozen", ["UPS Ground"], "jason", 1, 100]);
  const junk = parseHistoryQuery(new URLSearchParams("from=2026-11-20&to=2026-11-01&type=T99&status=x&decision=y&cursor=abc"), NOW);
  assert.deepEqual([junk.from, junk.to, junk.type, junk.state, junk.decision, junk.cursor, junk.limit], ["2026-11-01", "2026-11-20", undefined, undefined, undefined, null, 60]);
  const page2 = parseHistoryQuery(new URLSearchParams("cursor=1795000000000_cmx123"), NOW);
  assert.deepEqual(page2.cursor, { at: new Date(1795000000000), id: "cmx123" });
  // A range wider than the cap is cut at its far end.
  assert.equal(parseHistoryQuery(new URLSearchParams("from=2020-01-01&to=2026-11-29"), NOW).from, "2025-10-26");
});

test("history filter: buyer mail only, T1 never matches T10, names known to mail are searched by order", () => {
  const where = historyWhere(parseHistoryQuery(new URLSearchParams("from=2026-11-01&to=2026-11-02&type=T1&status=waiting&q=jason"), NOW), ["114-9973587-4401856"]) as { AND: Array<Record<string, unknown>> } & Record<string, unknown>;
  assert.deepEqual([where.channel, where.direction, where.source], ["Amazon", "incoming", { not: "screenshot" }]);
  assert.deepEqual(where.AND[0], { receivedAt: { gte: new Date("2026-11-01T04:00:00Z"), lt: new Date("2026-11-03T05:00:00Z") } });
  assert.deepEqual(where.AND[1], { OR: [{ problemType: "T1" }, { problemType: { startsWith: "T1+" } }, { problemType: { endsWith: "+T1" } }, { problemType: { contains: "+T1+" } }] });
  assert.deepEqual(where.AND[2], { status: { in: ["NEW", "ANALYZED"] }, responseSentAt: null });
  assert.deepEqual((where.AND[3] as { OR: unknown[] }).OR.at(-1), { amazonOrderId: { in: ["114-9973587-4401856"] } });
});

test("history filter: \"problem\" is every type that went wrong with the order, never a request", () => {
  const where = historyWhere(parseHistoryQuery(new URLSearchParams("type=problem"), NOW)) as { AND: Array<{ OR?: Array<{ problemType: unknown }> }> };
  const exact = (where.AND[1].OR || []).map((c) => c.problemType).filter((v) => typeof v === "string");
  assert.deepEqual(exact, ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T15", "T16", "T17", "T21"]);
});

test("history row: who answered and how fast, or how long the buyer has waited", () => {
  const base: HistoryDbRow = {
    id: "h1", createdAt: hoursAgo(49), receivedAt: hoursAgo(50), storeIndex: 1, customerName: null, amazonOrderId: "114-9973587-4401856", orderTotal: 115.69,
    product: "1× Smucker's Uncrustables Variety Pack (B0HDY9JWFB)", asin: "B0HDY9JWFB", productType: "Frozen", problemType: "T4+T6", action: "partial_refund", whoShouldPay: "us",
    status: "SENT", responseSentAt: hoursAgo(20), responseSentVia: "VPS_AGENT",
  };
  const answered = historyRow(base, NOW, "Jason");
  assert.deepEqual([answered.buyer, answered.product, answered.state, answered.answeredBy, answered.replyHours, answered.decision], ["Jason", "Smucker's Uncrustables Variety Pack", "answered", "agent", 30, "partial_refund"]);
  assert.deepEqual(answered.types, [{ code: "T4", label: "Thawed or spoiled" }, { code: "T6", label: "Wrong item" }]);
  assert.equal(historyRow({ ...base, responseSentVia: "SELLER_CENTRAL" }, NOW).answeredBy, "hand");
  const waiting = historyRow({ ...base, status: "ANALYZED", responseSentAt: null, responseSentVia: null }, NOW);
  // The refund is only proposed until the reply goes out.
  assert.deepEqual([waiting.state, waiting.overdue, waiting.answeredBy, waiting.decision, waiting.buyer], ["waiting", true, null, null, null]);
  assert.equal(historyRow({ ...base, status: "RESOLVED", responseSentAt: null }, NOW).state, "closed");
});
