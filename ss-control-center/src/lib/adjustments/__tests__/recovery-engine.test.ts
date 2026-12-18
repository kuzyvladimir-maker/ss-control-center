/**
 * Правила владельца для решателя — на снимке реестра 15.12.2026.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseLedgerFiles } from "../recovery/ledger";
import { attributeCredits, deriveCases, effectiveState } from "../recovery/model";
import { parseStatus } from "../recovery/status";
import { GROUNDS, groundFor, patternOf } from "../recovery/grounds";
import { addBusinessDays, chunkLines, LIMITS, planJobs } from "../recovery/engine";
import { classifyReply, agentName } from "../recovery/jobs";

const SNAP = resolve(__dirname, "../../../../../docs/adjustments-handoff-2026-12-15/data/salutem");
const NOW = new Date("2026-12-16T14:00:00Z");

function model() {
  const r = (f: string) => ({ text: readFileSync(join(SNAP, f), "utf8"), mtimeUtc: null });
  const L = parseLedgerFiles("salutem", { penalties: r("penalties.csv"), credits: r("credits.csv"), queue: r("queue.csv") });
  const derived = deriveCases(L.penalties);
  const attribution = attributeCredits(L.penalties, L.credits, derived, L.queue);
  return { L, derived, attribution };
}

test("parseStatus: last state token wins, CREDITED is final", () => {
  assert.equal(parseStatus("FILED_2026-10-27_22832773421; NEWCASE_FILED_EMAIL_2026-10-28_22853142011").state, "IN_WORK");
  const d = parseStatus("DENIED_EMAIL_2026-12-09_24087084041; REFILE_PENDING; NO_NEW_CASE_SENT");
  assert.equal(d.state, "DENIED");
  assert.equal(d.lastCaseId, "24087084041");
  assert.equal(d.refilePending, true);
  assert.equal(parseStatus("SKIPPED_WEAK_20261105_SURCHARGE_ONLY|FILED_2026-11-06_23090920531").state, "IN_WORK");
  assert.equal(parseStatus("CREDITED_GROUP_121.79_X|FILED_2026-11-06_23091643201").state, "CREDITED");
  const fu = parseStatus("ESCALATED_INTERNAL_TEAM_2026-12-07_24218756041_NEXT_FU_2026-12-10");
  assert.equal(fu.nextFollowUp, "2026-12-10");
  assert.equal(fu.tokens[0].date, "2026-12-07");
});

test("One Rate tier is detected by paid → billed pair, not by $6.41 only", () => {
  const base = { cls: "UNIFORM_GROWTH", carrier: "FEDEX", audited: "12x12x10/12lb" };
  assert.equal(patternOf({ ...base, labelPaidCents: 1752, carrierChargeCents: 2415, amountCents: 663 }), "ONE_RATE_TIER_MISMATCH");
  assert.equal(patternOf({ ...base, labelPaidCents: 1704, carrierChargeCents: 2415, amountCents: 711 }), "ONE_RATE_TIER_MISMATCH");
  assert.equal(patternOf({ ...base, labelPaidCents: 2945, carrierChargeCents: 3786, amountCents: 841 }), "UNIFORM_GROWTH");
});

test("every pattern has a fileable ground and rotation always changes the ground", () => {
  for (const [pattern, list] of Object.entries(GROUNDS)) {
    assert.ok(list.length >= 2, pattern);
    assert.equal(list.at(-1)!.key, "LINE_BY_LINE_CALCULATION", `${pattern}: last resort is the line-by-line calculation`);
    for (let n = 1; n < 12; n++) assert.notEqual(groundFor(pattern as never, n).key, groundFor(pattern as never, n + 1).key);
  }
});

test("chunkLines: < $100, ≤ 3 orders for refiles", () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({ orderId: `o${i}`, amountCents: 3000 + i }));
  for (const c of chunkLines(lines, 3, 15)) {
    assert.ok(new Set(c.map((l) => l.orderId)).size <= 3);
    assert.ok(c.reduce((s, l) => s + l.amountCents, 0) < 10000);
  }
});

test("addBusinessDays skips weekends", () => {
  assert.equal(addBusinessDays("2026-12-11", 3), "2026-12-16"); // пт → ср
});

test("engine on snapshot follows the owner's orders", { skip: !existsSync(SNAP) }, () => {
  const { L, derived, attribution } = model();
  const pen = new Map(L.penalties.map((p) => [p.transactionId, p]));
  const info = new Map(derived.rows.map((r) => [r.transactionId, r]));
  const base = { storeId: "store1", penalties: L.penalties, derived, attribution, now: NOW, busyTransactions: new Set<string>(), busyCases: new Set<string>() };
  const all = planJobs({ ...base, createdToday: { newCases: -1e9, followUps: -1e9 } });
  const today = planJobs({ ...base, createdToday: { newCases: 0, followUps: 0 } });

  assert.ok(today.filter((j) => j.type === "FILE_NEW" || j.type === "REFILE").length <= LIMITS.newCasesPerDay);
  assert.ok(today.filter((j) => j.type === "FOLLOW_UP" || j.type === "ASK_ORDER_LIST").length <= LIMITS.followUpsPerDay);

  for (const j of all.filter((x) => x.type === "FILE_NEW" || x.type === "REFILE")) {
    const cents = j.transactions.reduce((s, t) => s + pen.get(t)!.amountCents, 0);
    const big = j.transactions.length === 1 && cents >= 10000;
    assert.ok(cents < 10000 || big, `${j.dedupeKey}: ${cents}`);
    if (j.type === "REFILE") assert.ok(j.orderIds.length <= 3, j.dedupeKey);
    assert.ok(j.body && j.bodySha256 && j.subject);
    for (const t of j.transactions) {
      const st = effectiveState(info.get(t)!, pen.get(t)!.amountCents, attribution.creditedByTx.get(t));
      assert.ok(st !== "CREDITED" && st !== "PROBABLE", `${j.dedupeKey} contains paid row ${t}`);
      assert.ok(pen.get(t)!.orderId, "no order id → cannot file");
    }
  }
  // Каждая отказанная строка с номером заказа получает переподачу (приказ 07.11).
  const deniedRows = derived.rows.filter((r) => effectiveState(r, pen.get(r.transactionId)!.amountCents, attribution.creditedByTx.get(r.transactionId)) === "DENIED" && pen.get(r.transactionId)!.orderId);
  const refiled = new Set(all.filter((j) => j.type === "REFILE").flatMap((j) => j.transactions));
  for (const r of deniedRows) assert.ok(refiled.has(r.transactionId), `denied row ${r.transactionId} not refiled`);
  // Переподача использует довод, отличный от первой подачи.
  for (const j of all.filter((x) => x.type === "REFILE")) assert.ok((j.attemptNo ?? 0) >= 2);
});

test("credit attribution never confirms the ambiguous $6.41 batch", { skip: !existsSync(SNAP) }, () => {
  const { L, attribution } = model();
  const batch = new Set(L.credits.filter((c) => c.matchedIn === "AMBIGUOUS").map((c) => c.transactionId));
  for (const a of attribution.allocations) if (batch.has(a.creditTx)) assert.equal(a.confidence, "PROBABLE");
  // Ни одна строка не покрыта больше своей суммы.
  const amount = new Map(L.penalties.map((p) => [p.transactionId, p.amountCents]));
  for (const [tx, v] of attribution.creditedByTx) assert.ok(v.confirmed + v.probable <= amount.get(tx)!, tx);
});

test("inbound mail classification", () => {
  assert.equal(classifyReply("We are unable to approve your request as the adjustment is valid."), "DENIED");
  assert.equal(classifyReply("We have issued a credit of $19.23 to your account."), "APPROVED");
  assert.equal(classifyReply("Could you please provide the photos of the package?"), "INFO_REQUESTED");
  assert.equal(classifyReply("This case has been resolved due to no response from you."), "AUTO_CLOSED");
  assert.equal(agentName("Some text.\n\nThanks,\nKarthik R.\n"), "Karthik R.");
});

test("amazonSafe: ASCII only, line breaks never glue sentences", async () => {
  const { amazonSafe } = await import("../recovery/grounds");
  const out = amazonSafe("a 10–20% margin → ok’s\naccount.\nThis");
  assert.ok(/^[\x00-\x7F]*$/.test(out));
  assert.ok(out.includes("10-20%"));
  assert.equal(out.replace(/\n/g, ""), "a 10-20% margin -> ok's account. This");
});

test("generated dispute texts are ASCII", { skip: !existsSync(SNAP) }, () => {
  const { L, derived, attribution } = model();
  const jobs = planJobs({ storeId: "store1", penalties: L.penalties, derived, attribution, now: NOW, busyTransactions: new Set(), busyCases: new Set(), createdToday: { newCases: -1e9, followUps: -1e9 } });
  for (const j of jobs) {
    for (const t of [j.body, j.subject, j.stepsTaken]) if (t && j.type !== "HARVEST_AUDIT" && j.type !== "VERIFY_PAYMENTS") assert.ok(/^[\x00-\x7F]*$/.test(t), `${j.dedupeKey}: non-ASCII`);
  }
});

test("measureChanged understands both registry formats", async () => {
  const { measureChanged, parseMeasureText, groundFor } = await import("../recovery/grounds");
  assert.deepEqual(parseMeasureText("13 X 13 X 15 IN 256 OZ"), { dims: [15, 13, 13], weightLb: 16 });
  assert.deepEqual(parseMeasureText("13x13x15/16lb"), { dims: [15, 13, 13], weightLb: 16 });
  assert.equal(measureChanged("24 X 13 X 16 IN 512 OZ", "25.0 X 14.0 X 17.0 IN 43 LB"), true); // 32 → 43 lb
  assert.equal(measureChanged("13 X 13 X 15 IN 256 OZ", "13 X 13 X 15 IN 23 LB"), true);
  assert.equal(measureChanged("12x12x10/12lb", "13x11x13/12lb"), false); // каждая сторона +1" — допуск
  assert.equal(measureChanged("12x12x10/12lb", "15x12x10/12lb"), true); // сторона +3"
  assert.equal(measureChanged("12x12x10/12lb", "12x12x11/12lb"), false);
  assert.equal(measureChanged("12x12x10/12lb", null), null);
  // Довод «замер не изменился» не выбирается, если строка выросла.
  const g = groundFor("SURCHARGE", 1, [{ declared: "13 X 13 X 15 IN 256 OZ", audited: "13 X 13 X 15 IN 23 LB" }]);
  assert.notEqual(g.key, "SURCHARGE_NOT_IN_QUOTE");
});

test("no job claims 'no change' when the audit grew", { skip: !existsSync(SNAP) }, async () => {
  const { GROUNDS, measureGrewAny } = await import("../recovery/grounds");
  const { L, derived, attribution } = model();
  const pen = new Map(L.penalties.map((p) => [p.transactionId, p]));
  const noChange = new Set(Object.values(GROUNDS).flat().filter((g) => g.requiresNoChange).map((g) => g.key));
  const jobs = planJobs({ storeId: "store1", penalties: L.penalties, derived, attribution, now: NOW, busyTransactions: new Set(), busyCases: new Set(), createdToday: { newCases: -1e9, followUps: -1e9 } });
  for (const j of jobs) {
    if (!j.groundKey || !noChange.has(j.groundKey)) continue;
    for (const t of j.transactions) assert.equal(measureGrewAny(pen.get(t)!.declared, pen.get(t)!.audited), false, `${j.dedupeKey} ${t}`);
  }
});

test("strict growth check, duplicate postings, clean order lists (18.12 review)", async () => {
  const { measureGrewAny, patternOf, composeDisputeText, GROUNDS, composeFollowUp } = await import("../recovery/grounds");
  assert.equal(measureGrewAny("12x12x10/9lb", "13x13x10/9lb"), true);
  assert.equal(measureGrewAny("12x9x9/8lb", "12x9x9/7lb"), false);
  assert.equal(measureGrewAny("7x7x6/1lb", "7x7x6/1lb"), false);
  // SURCHARGE_ONLY с ростом на 1" — это рост, а не адресная надбавка.
  assert.equal(patternOf({ labelPaidCents: 2366, carrierChargeCents: 2391, amountCents: 25, cls: "SURCHARGE_ONLY", carrier: "FEDEX", audited: "13x13x10/9lb", declared: "12x12x10/9lb" } as never), "UNIFORM_GROWTH");
  const line = { orderId: "113-3500894-0746612", tracking: "1", amountCents: 233, labelPaidCents: 3538, carrierChargeCents: 3771, declared: "24x13x16/38lb", audited: "24x13x16/38lb", date: "2026-09-24" };
  const t = composeDisputeText("SURCHARGE", GROUNDS.SURCHARGE[0], { lines: [line, line], previousCases: [], attemptNo: 1 });
  assert.match(t.body, /charged again as a separate transaction/);
  assert.equal(t.body.match(/charged again/g)!.length, 1);
  const f = composeFollowUp("1", "ORDER_LIST", { totalCents: 0, orders: ["111-1111111-1111111"] });
  assert.doesNotMatch(f.body, /\?/);
});

test("ASK_ORDER_LIST never carries '?' and approved cases are not asked", { skip: !existsSync(SNAP) }, async () => {
  const { L, derived, attribution } = model();
  const jobs = planJobs({ storeId: "store1", penalties: L.penalties, derived, attribution, now: NOW, busyTransactions: new Set(), busyCases: new Set(), createdToday: { newCases: -1e9, followUps: -1e9 } });
  const approved = new Set(derived.cases.filter((c) => c.status === "APPROVED").map((c) => c.caseId));
  for (const j of jobs.filter((x) => x.type === "ASK_ORDER_LIST")) {
    assert.ok(!j.orderIds.includes("?"), j.dedupeKey);
    assert.ok(!j.body!.includes("?"), j.dedupeKey);
    assert.ok(!approved.has(j.caseId ?? j.parentCaseId ?? ""), j.dedupeKey);
  }
});
