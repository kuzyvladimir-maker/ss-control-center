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
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MoneyBlock } from "../../../components/customer-hub/dashboard/MoneyBlock";
import { dashboardHasActivity } from "../../../components/customer-hub/dashboard/HubDashboard";
import { buildOffer } from "../two-options";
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
    caseStage: null,
    editedResponse: null,
    suggestedResponse: null,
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

test("money decisions use only the stored action", () => {
  assert.equal(moneyDecision("replacement"), "replacement");
  assert.equal(moneyDecision("redirect_amazon"), "amazon");
  assert.equal(moneyDecision("no_refund"), "declined");
  assert.equal(moneyDecision("none"), null);
  assert.equal(moneyDecision("clarify"), null);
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
  const related = msg({ problemType: "T4", service: null });
  const d = build([
    anchor(),
    msg({ amazonOrderId: related.amazonOrderId, problemType: "T6", service: "UPS Ground Saver" }),
    related,
    msg({ problemType: "T4", service: "UPS Ground Saver (Tender to UPS only)" }),
    msg({ problemType: "T2", service: "UPS Ground Saver" }),
    msg({ problemType: "T5", service: null }),
    msg({ problemType: "T6", service: "FedEx Ground" }),
  ]);
  assert.deepEqual(d.shipping.rows.map((r) => [r.service, r.count]), [["UPS Ground Saver", 3]]);
  assert.deepEqual(d.shipping.rows[0].services.sort(), ["UPS Ground Saver", "UPS Ground Saver (Tender to UPS only)"]);
  assert.equal(d.shipping.unknown, 1);
  assert.ok(d.shipping.rows[0].messageIds.includes(related.id));
});

test("reply timing groups siblings, excludes unknown intervals and drills into every due unit", () => {
  const order = "114-2222222-2222222";
  const reply = hoursAgo(40);
  const oldest = msg({ amazonOrderId: order, receivedAt: hoursAgo(70), responseSentAt: reply });
  const quick = msg({ receivedAt: hoursAgo(100), responseSentAt: hoursAgo(98) });
  const overdue = msg({ receivedAt: hoursAgo(30), status: "ANALYZED", responseSentAt: null });
  const d = build([
    anchor(), oldest, quick, overdue,
    msg({ amazonOrderId: order, receivedAt: hoursAgo(50), responseSentAt: reply }),
    msg({ amazonOrderId: order, receivedAt: hoursAgo(39), responseSentAt: reply }),
    msg({ receivedAt: hoursAgo(90), responseSentAt: hoursAgo(90.2) }),
    msg({ receivedAt: null, createdAt: hoursAgo(60), responseSentAt: hoursAgo(50) }),
    msg({ amazonOrderId: overdue.amazonOrderId, receivedAt: hoursAgo(27), status: "NEW", responseSentAt: null }),
    msg({ receivedAt: hoursAgo(5), status: "NEW", responseSentAt: null }),
    msg({ receivedAt: hoursAgo(60), status: "RESOLVED", responseSentAt: null }),
  ]);
  assert.equal(d.speed.replies, 4);
  assert.equal(d.speed.unknownTiming, 2);
  assert.equal(d.speed.medianReplyHours, 16);
  assert.equal(d.speed.due, 3);
  assert.equal(d.speed.within24h, 1);
  assert.equal(d.speed.share24h, 1 / 3);
  assert.deepEqual(new Set(d.speed.timedReplyMessageIds), new Set([oldest.id, quick.id]));
  assert.deepEqual(new Set(d.speed.dueMessageIds), new Set([oldest.id, quick.id, overdue.id]));
  assert.deepEqual(d.queue, { waiting: 2, overdue: 1 });
});

test("orderless replies group by mail thread and store", () => {
  const reply = { amazonOrderId: null, gmailThreadId: "thread", responseSentAt: hoursAgo(1) };
  const d = build([msg(reply), msg({ ...reply, receivedAt: hoursAgo(20) }), msg({ ...reply, storeIndex: 2 })]);
  assert.equal(d.speed.replies, 2);
});

test("the queue sets aside buyers silent for more than a week", () => {
  const open = { status: "ANALYZED", responseSentAt: null };
  assert.deepEqual(openCasesNow([msg({ ...open, receivedAt: daysAgo(9) }), msg({ ...open, receivedAt: daysAgo(40) }), msg({ ...open, receivedAt: hoursAgo(2) })], NOW), { waiting: 1, overdue: 0 });
});

const letter = (key: "two_options" | "partial_only", percent = 30) =>
  buildOffer(key, { orderId: null, total: 100, productTitle: null, productType: null, percent }).draftEn;

test("conditional offers from edits and drafts are separate even when the action says refund or clarify", () => {
  const d = build([
    msg({ action: "partial_refund", editedResponse: letter("two_options", 17), suggestedResponse: "We refunded you." }),
    msg({ action: "clarify", suggestedResponse: letter("partial_only", 23) }),
    msg({ action: "partial_refund", editedResponse: "You can keep it and we can issue a partial refund. Please tell us if this works for you." }),
    msg({ action: "clarify", editedResponse: "Please confirm your address.", suggestedResponse: letter("two_options") }),
  ]);
  const { count, low, high, unpriced, messageIds } = d.money.offered;
  assert.deepEqual([count, low, high, unpriced, messageIds.length], [3, 70, 153, 0, 3]);
  assert.equal(d.money.promised.count, 0);
});

test("a partial refund, conditional offer and then a full refund count once as a full refund", () => {
  assert.deepEqual((["full_refund", "partial_refund", "replacement"] as const).map((kind) => payoutCost(kind, 100, CONFIG)), [100, 30, 52]);
  const order = "114-3333333-3333333";
  const full = msg({ amazonOrderId: order, receivedAt: daysAgo(4), action: "full_refund", orderTotal: 80 });
  const d = build([
    msg({ amazonOrderId: order, receivedAt: daysAgo(7), action: "partial_refund" }),
    msg({ amazonOrderId: order, receivedAt: daysAgo(5), action: "full_refund", editedResponse: letter("two_options") }),
    full,
  ]);
  assert.equal(d.money.promised.total, 80);
  assert.deepEqual(d.money.promised.parts.map((p) => [p.key, p.count, p.messageIds]), [["full_refund", 1, [full.id]]]);
  assert.equal(d.money.offered.count, 0);
});

test("a repeated decision belongs to the day of the first sent promise, across periods", () => {
  const first = msg({ action: "replacement", receivedAt: daysAgo(35), orderTotal: 35 });
  const next = msg({ action: first.action, amazonOrderId: first.amazonOrderId, orderTotal: null });
  const d = buildHubDashboard({ rows: [anchor(), next], moneyHistory: [first, next], period: 30, now: NOW, claims: [], config: CONFIG });
  assert.equal(d.money.promised.total, 0);
  assert.equal(d.money.promised.previous, 26);
  assert.equal(buildHubDashboard({ rows: [next], moneyHistory: [{ ...first, receivedAt: daysAgo(75), responseSentAt: daysAgo(75) }, next], period: 30, now: NOW, claims: [], config: CONFIG }).money.hasEvents, false);
});

test("never-sent drafts count nowhere, including resolved rows", () => {
  const d = build([
    msg({ action: "full_refund", status: "RESOLVED", responseSentAt: null }),
    msg({ action: "no_refund", status: "RESOLVED", responseSentAt: null }),
    msg({ action: "clarify", status: "ANALYZED", responseSentAt: null, editedResponse: letter("two_options") }),
  ]);
  assert.equal(d.money.hasEvents, false);
});

test("a later sent clarification supersedes an earlier money decision; an unsent one does not", () => {
  const refund = msg({ action: "full_refund", receivedAt: daysAgo(6) });
  const followUp = msg({ amazonOrderId: refund.amazonOrderId, receivedAt: daysAgo(1), action: "clarify" });
  assert.equal(build([refund, followUp]).money.promised.count, 0);
  assert.equal(build([refund, { ...followUp, responseSentAt: null }]).money.promised.count, 1);
});

test("only explicit decline and Amazon actions count, and only on orders with money at stake", () => {
  const complaint = msg({ receivedAt: daysAgo(70), problemType: "T20,T6" });
  const d = build([
    complaint,
    msg({ amazonOrderId: complaint.amazonOrderId, action: "no_refund", problemType: "T20", orderTotal: 60 }),
    msg({ action: "redirect_amazon", problemType: "T11", orderTotal: 90 }),
    msg({ action: "no_refund", problemType: "T13", orderTotal: 30 }),
    msg({ action: "no_refund", problemType: "T18", orderTotal: 500 }),
    { ...msg({ action: "clarify", orderTotal: 500 }), whoShouldPay: "buyer" },
  ]);
  assert.deepEqual(d.money.declined.parts.map((p) => [p.key, p.amount, p.count]), [["declined", 90, 2], ["amazon", 90, 1]]);
  assert.equal(d.money.declined.count, 3);
  assert.equal(d.money.declined.total, 180);
});

const moneyMarkup = (data: ReturnType<typeof build>) => renderToStaticMarkup(createElement(MoneyBlock, {
  data, onOpenHistory: () => {}, onOpenCase: () => {},
}));

test("a promise with no total shows an unknown amount and no zero or empty-state claim", () => {
  const d = build([msg({ action: "full_refund", orderTotal: null })]);
  assert.equal(d.money.promised.total, null);
  assert.equal(d.money.promised.unpriced, 1);
  const html = moneyMarkup(d);
  assert.match(html, /Amount unknown/);
  assert.match(html, /1 promised amount unknown/);
  assert.doesNotMatch(html, /\$0\.00[^]*Refunds|No refund or replacement was promised/);
});

test("claims use the decision day, fall back to record day, and render without buyer messages", () => {
  const claim = (over: Partial<HubClaimRow>): HubClaimRow => ({ createdAt: daysAgo(3), claimType: "A_TO_Z", amazonDecision: "AGAINST_US", amountCharged: null, decisionDate: null, storeIndex: 1, ...over });
  const d = build([], { claims: [
    claim({ createdAt: daysAgo(60), decisionDate: "2026-11-27", amountCharged: 58.31 }),
    claim({ createdAt: daysAgo(60), decisionDate: "2026-10-23", amountCharged: 400 }),
    claim({ claimType: "CHARGEBACK", amountCharged: 16 }),
    claim({ amazonDecision: "AMAZON_FUNDED", amountCharged: 500 }),
  ] });
  assert.equal(d.volume.messages, 0);
  assert.equal(dashboardHasActivity(d), true);
  assert.deepEqual(d.money.claimLosses.map((p) => [p.key, p.amount]), [["atoz_lost", 58.31], ["chargeback_lost", 16]]);
  assert.equal(d.money.promised.total, 0);
  assert.match(moneyMarkup(d), /A-to-z claims lost/);
  assert.match(moneyMarkup(d), /counted by record date/);
});

test("a period the hub joined halfway is not compared with", () => {
  // First message on record 20 days into the previous period.
  const d = build([msg({ receivedAt: daysAgo(40) }), msg(), msg({ action: "full_refund", whoShouldPay: "us" })]);
  assert.deepEqual(d.coverage, { firstDay: "2026-10-20", previousComparable: false });
  assert.equal(d.volume.prevMessages, null);
  assert.equal(d.volume.prevComplaints, null);
  assert.equal(d.speed.prevMedianReplyHours, null);
  assert.equal(d.money.promised.previous, null);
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

test("money events are dated by the sent reply, in Eastern time", () => {
  const events = moneyEvents([msg({ action: "full_refund", receivedAt: new Date("2026-11-10T03:30:00Z"), responseSentAt: new Date("2026-11-10T05:30:00Z") })], [], CONFIG);
  assert.deepEqual(events.map((e) => [e.day, e.key, e.amount]), [["2026-11-10", "full_refund", 100]]);
});
