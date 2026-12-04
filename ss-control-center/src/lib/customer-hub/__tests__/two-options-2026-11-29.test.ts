/**
 * Owner ruling, 2026-11-29 (evening): "we sent the wrong thing" → the buyer
 * chooses between keeping the order with up to 30 % back and returning it for
 * a full refund. And the gate that let a card be approved only within two
 * hours of its facts, whatever the parcel's state.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MONEY_OFFER_RE, TWO_OPTIONS_MAX_PERCENT, buildOffer, letterTitle, offerBriefRu, ourErrorClaimed, wantsTwoOptions } from "../two-options";
import { assertSendPolicy } from "../reply-policy";
import { splitDecision } from "../card-summary";
import { EVIDENCE_FINAL_MAX_AGE_MS, EVIDENCE_MAX_AGE_MS, assertGeneratedDecisionEvidence, evidenceOnlyStale, factsFingerprint } from "../decision-send-gate";
import type { CaseDataSnapshot } from "../case-data-gate";

const OWNER_WORDS =
  "Я бы предложил ему, ну, извинился бы вежливо, тактично, сказал там сорян. Вот, и предложил бы два варианта: либо он возвращает товар и мы ему делаем полный возврат, вот, либо мы ему делаем частичный возврат, и он оставляет товар себе. Вот, делаем 30% возврата. Вот так. Можно делать, когда мы ошибочно что-то отправили, можно вот это брать во внимание. Ну, вот такое правило можно сделать.";
const JASON = { orderId: "114-9973587-4401856", total: 115.69, productTitle: "Smucker's Uncrustables Frozen Sandwich Variety Pack, Burstin' Blueberry and Blackberry Boom, 24 Count", productType: "Frozen" };

test("the owner's own words on the card are recognised as the two-option instruction, with his percent", () => {
  assert.deepEqual(wantsTwoOptions(OWNER_WORDS), { percent: 30 });
  assert.deepEqual(wantsTwoOptions("Предложи два варианта: частичный возврат 20% и товар остаётся у него, либо возвращает товар — полный возврат"), { percent: 20 });
  assert.deepEqual(wantsTwoOptions("offer two options: a partial refund and he keeps it, or he returns it for a full refund"), { percent: TWO_OPTIONS_MAX_PERCENT });
  // More than the owner's ceiling is never offered on his behalf.
  assert.deepEqual(wantsTwoOptions("два варианта: частичный возврат 50% и оставляет товар себе, либо возвращает товар и полный возврат"), { percent: TWO_OPTIONS_MAX_PERCENT });
});

test("other comments are not mistaken for it", () => {
  for (const text of [
    "",
    "Сделай полный возврат",
    "Попроси фото и скажи, что замену не отправляем",
    "Слишком длинно, сократи и убери извинение",
    "Верни 30% за задержку",
    "Он оставляет товар себе, ничего не делаем",
  ])
    assert.equal(wantsTwoOptions(text), null, text);
});

test("the cases the ruling is about: the wrong thing came, or not all of it", () => {
  assert.equal(ourErrorClaimed(["I am requesting a refund because you guys did not send me what I bought"]), true);
  assert.equal(ourErrorClaimed(["You sent me the wrong flavor"]), true);
  assert.equal(ourErrorClaimed(["I only received half of my order"]), true);
  assert.equal(ourErrorClaimed(["Two items are missing from the box"]), true);
  assert.equal(ourErrorClaimed(["Where is my package?"], "T6"), true, "the analyzer's own type decides too");
  assert.equal(ourErrorClaimed(["Where is my package? It has not arrived."]), false);
  assert.equal(ourErrorClaimed(["Everything arrived thawed"]), false);
  assert.equal(ourErrorClaimed(["Nothing was missing, thank you"]), false);
});

test("the offer: the effortless option first, amounts computed, the reply passes the send gate only with the owner's tick", () => {
  const o = buildOffer("two_options", JASON);
  assert.equal(o.percent, 30);
  assert.equal(o.partialAmount, 34.7, "whole cents, rounded down: never above 30 %");
  assert.equal(o.fullAmount, 115.69);
  assert.ok(o.draftEn.indexOf("1. Keep everything you received") < o.draftEn.indexOf("2. Return the order"), "keeping comes first");
  assert.match(o.draftEn, /30% of the order total \(\$34\.70\)/);
  assert.match(o.draftEn, /a full refund \(\$115\.69\) once the return is received/);
  assert.match(o.draftEn, /Salutem Solutions$/);
  assert.match(o.draftRu, /30 % от суммы заказа \(\$34\.70\)/);
  assert.doesNotMatch(o.draftEn, /\b(mistake|error|our fault|wrong item|we sent)\b/i, "no admission, no cause");
  // Money over $50 is the owner's decision: without his tick the reply cannot be approved.
  assert.throws(() => assertSendPolicy(o.draftEn, JASON.total, false), /authorize this refund/);
  assert.doesNotThrow(() => assertSendPolicy(o.draftEn, JASON.total, true));
});

test("a frozen order carries the warning about returning food and has the variant without a return", () => {
  const two = buildOffer("two_options", JASON);
  assert.equal(two.warningsRu.length, 1);
  assert.match(two.warningsRu[0], /замороженн/);
  assert.deepEqual(buildOffer("two_options", { ...JASON, productType: "Dry" }).warningsRu, []);
  const keep = buildOffer("partial_only", JASON);
  assert.doesNotMatch(keep.draftEn, /\breturn the\b|\bfull refund\b/i);
  assert.match(keep.draftEn, /No return is needed/);
  assert.match(keep.draftEn, /\$34\.70/);
  assert.doesNotThrow(() => assertSendPolicy(keep.draftEn, JASON.total, true));
});

test("an unknown total is offered as a percent, never as an invented amount", () => {
  const o = buildOffer("two_options", { ...JASON, total: null });
  assert.equal(o.partialAmount, null);
  assert.match(o.draftEn, /we will refund 30% of the order total to your original payment method/);
  assert.doesNotMatch(o.draftEn, /\$/);
  assert.equal(buildOffer("two_options", { ...JASON, percent: 15 }).partialAmount, 17.35);
  assert.equal(buildOffer("two_options", { ...JASON, percent: 2 }).percent, 2, "a smaller percent he named is kept");
  assert.equal(buildOffer("two_options", { ...JASON, percent: 80 }).percent, 30, "never above the ceiling");
});

test("the card's brief keeps the facts and states the decision the screen can show", () => {
  const brief = offerBriefRu(buildOffer("two_options", JASON), ["UPS Ground Saver, доставлено 25.11 12:16, в срок.", "- Покупатель: не тот товар/половина заказа."], { byOwnerInstruction: true });
  const split = splitDecision(brief);
  assert.equal(split.structured, true);
  assert.match(split.headline || "", /^Два варианта на выбор покупателя/);
  assert.deepEqual(split.reasons, ["UPS Ground Saver, доставлено 25.11 12:16, в срок.", "Покупатель: не тот товар/половина заказа."]);
  assert.ok(split.next.some((l) => /По вашему указанию/.test(l)));
  assert.match(split.rule || "", /OUR_ERROR_TWO_OPTIONS/);
});

// ── Facts behind an approval ─────────────────────────────────────────

const snap = (ageMs: number, delivered: boolean, over: Partial<CaseDataSnapshot> = {}): string =>
  JSON.stringify({
    collectedAt: new Date(Date.now() - ageMs).toISOString(),
    decision: { ready: true, pattern: "MATRIX_PATTERN", action: null, rule: "r", issues: [], threadMode: "new", delivery: { delivered } },
    items: ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8"].map((key) => ({ key, present: true, value: "v", tried: [] })),
    ...over,
  });

test("a delivered parcel's facts stand for a day; a parcel still moving keeps the two-hour limit", () => {
  const h = 3600_000;
  assert.doesNotThrow(() => assertGeneratedDecisionEvidence(snap(1 * h, false)));
  assert.throws(() => assertGeneratedDecisionEvidence(snap(3 * h, false)), /Recollect facts/);
  assert.doesNotThrow(() => assertGeneratedDecisionEvidence(snap(3 * h, true)), "the evening read of an afternoon card");
  assert.doesNotThrow(() => assertGeneratedDecisionEvidence(snap(23 * h, true)));
  assert.throws(() => assertGeneratedDecisionEvidence(snap(25 * h, true)), /Recollect facts/);
  assert.equal(EVIDENCE_MAX_AGE_MS, 2 * h);
  assert.equal(EVIDENCE_FINAL_MAX_AGE_MS, 24 * h);
});

test("only complete-but-old facts are revived by a fresh collection", () => {
  const h = 3600_000;
  assert.equal(evidenceOnlyStale(snap(3 * h, false)), true);
  assert.equal(evidenceOnlyStale(snap(1 * h, false)), false, "fresh: nothing to do");
  assert.equal(evidenceOnlyStale(snap(3 * h, true)), false, "delivered: still valid");
  assert.equal(evidenceOnlyStale(JSON.stringify({ ...JSON.parse(snap(3 * h, false)), decision: { ready: false } })), false, "no decision: a rebuild, not a refresh");
  assert.equal(evidenceOnlyStale(null), false);
});

test("two collections are the same facts when only the stamps of collecting differ", () => {
  const a = JSON.parse(snap(3 * 3600_000, false, { evidence: { tracking: { checkedAt: "2026-11-29T22:10:33Z", lastScan: "Departed from Facility" } } as never })) as CaseDataSnapshot;
  const b = JSON.parse(JSON.stringify(a)) as CaseDataSnapshot;
  b.collectedAt = new Date().toISOString();
  (b.evidence as unknown as { tracking: { checkedAt: string } }).tracking.checkedAt = "2026-11-30T00:34:30Z";
  b.items[0].tried = [{ source: "x", ok: true }] as never;
  assert.equal(factsFingerprint(a), factsFingerprint(b));
  (b.evidence as unknown as { tracking: { lastScan: string } }).tracking.lastScan = "Out for delivery";
  assert.notEqual(factsFingerprint(a), factsFingerprint(b), "a new scan is new facts");
});

// ── Findings of the independent review, 2026-11-29 ───────────────────

test("an instruction that rules money out, or names only one way, never brings the offer", () => {
  for (const text of [
    "Do NOT offer a partial refund. Two options: send photos or contact support",
    "Full refund only. Do not offer a partial refund or let him keep it",
    "Не предлагай возврат 20%. Два варианта: попроси фото или уточни адрес",
    "Без частичного возврата, только попроси фото",
    "Два варианта: попроси фото или уточни адрес",
    "Частичный возврат 30% и всё",
  ])
    assert.equal(wantsTwoOptions(text), null, text);
});

test("natural phrasings of the instruction are recognised; the percent is the one next to the refund", () => {
  assert.deepEqual(wantsTwoOptions("Предложим 20% дисконта, если они оставят этот товар, либо полный возврат денег."), { percent: 20 });
  assert.deepEqual(wantsTwoOptions("Два варианта: частичный возврат до 20% или полный возврат"), { percent: 20 });
  assert.deepEqual(wantsTwoOptions("Либо он оставляет товар себе и мы возвращаем 25%, либо возвращает товар и получает всю сумму"), { percent: 25 });
  assert.deepEqual(wantsTwoOptions("5% of orders were late anyway. Two options: partial refund of 20% and he keeps it, or he returns it for a full refund"), { percent: 20 });
  assert.deepEqual(wantsTwoOptions("Two options: a partial refund of 100% and he keeps it, or a full refund on return"), { percent: TWO_OPTIONS_MAX_PERCENT });
  assert.deepEqual(wantsTwoOptions("два варианта: частичный возврат 2% и товар остаётся, либо возвращает товар — полный возврат"), { percent: 2 });
});

test("the buyer's words must be about the goods", () => {
  assert.equal(ourErrorClaimed(["I got a different delivery date than promised"]), false);
  assert.equal(ourErrorClaimed(["Half of the order was thawed when it arrived"]), false);
  assert.equal(ourErrorClaimed(["The wrong item was not sent; I just changed my mind"]), false);
  assert.equal(ourErrorClaimed(["I ordered vanilla, but the box contained chocolate"]), true);
  assert.equal(ourErrorClaimed(["I received a different flavor than the one in the listing"]), true);
  assert.equal(ourErrorClaimed(["I only got one of the two boxes"]), true);
});

test("amounts: whole cents rounded down, and no figure for a total the hub cannot compute on", () => {
  const cents = (total: number, percent = 30) => buildOffer("two_options", { ...JASON, total, percent }).partialAmount;
  assert.equal(cents(115.69), 34.7);
  assert.equal(cents(19.99), 5.99, "5.997 → 5.99, not 6.00");
  assert.equal(cents(100), 30);
  for (const total of [0, -5, 0.05, 0.01, 1e21, Number.NaN, Number.POSITIVE_INFINITY]) {
    const o = buildOffer("two_options", { ...JASON, total });
    assert.equal(o.partialAmount, null, String(total));
    assert.doesNotMatch(o.draftEn, /\$|e\+/, String(total));
  }
});

test("a product title goes into the letter whole and harmless, or not at all", () => {
  assert.equal(letterTitle("Smucker's Uncrustables Frozen Sandwich Variety Pack, Burstin' Blueberry and Blackberry Boom, 24 Count"), "Smucker's Uncrustables Frozen Sandwich Variety Pack, Burstin' Blueberry and Blackberry Boom, 24 Count");
  assert.equal(letterTitle("1× Smucker's Uncrustables Frozen Sandwich Variety Pack, Burstin' Blueberr (B0HDY9JWFB)"), "", "the hub's display shorthand");
  assert.equal(letterTitle("Tea **Sampler**"), "", "markup");
  assert.equal(letterTitle("Tea. We are sorry."), "", "reads as another sentence");
  assert.equal(letterTitle("A".repeat(151)), "", "too long: never cut to fit");
  assert.equal(letterTitle("Salutem Vita - Sourdough English Muffins 6 Count, 13 oz, Gift Set - Pack of 3"), "Salutem Vita - Sourdough English Muffins 6 Count, 13 oz, Gift Set - Pack of 3");
  const plain = buildOffer("two_options", { ...JASON, productTitle: "Tea. We are sorry." });
  assert.match(plain.draftEn, /We reviewed your order 114-9973587-4401856\. We would like/);
  assert.doesNotThrow(() => assertSendPolicy(plain.draftEn, JASON.total, true));
});

test("every wording of the hub's offers is recognised as money, ordinary replies are not", () => {
  assert.equal(MONEY_OFFER_RE.test(buildOffer("two_options", JASON).draftEn), true);
  assert.equal(MONEY_OFFER_RE.test(buildOffer("partial_only", JASON).draftEn), true);
  assert.equal(MONEY_OFFER_RE.test(buildOffer("partial_only", { ...JASON, total: null }).draftEn), true, "no dollar figure, still money");
  assert.equal(MONEY_OFFER_RE.test("We can refund 30% of the order total."), true);
  assert.equal(MONEY_OFFER_RE.test("We will issue a full refund."), true);
  assert.equal(MONEY_OFFER_RE.test("Could you please send us photos of everything you received?"), false);
  assert.equal(MONEY_OFFER_RE.test("We will issue an update as soon as the carrier scans the parcel."), false);
  assert.equal(MONEY_OFFER_RE.test("Please contact Amazon Customer Service and request an A-to-z Guarantee review."), false);
});

test("printed fact lines with their 'checked at' stamps do not make the same scans look new", () => {
  const base = JSON.parse(snap(3 * 3600_000, false, { evidence: { label: { at: "2026-11-25T20:40:00Z", checkedAt: "2026-11-29T22:10:32Z" }, tracking: { events: [{ date: "2026-11-25", description: "Arrived at Facility" }] } } as never })) as CaseDataSnapshot;
  const again = JSON.parse(JSON.stringify(base)) as CaseDataSnapshot;
  again.collectedAt = new Date().toISOString();
  again.items[4].value = "UPS Ground Saver · проверено 30.11 00:34";
  (again.evidence as unknown as { label: { checkedAt: string } }).label.checkedAt = "2026-11-30T00:34:29Z";
  assert.equal(factsFingerprint(base), factsFingerprint(again));
  // The time the label was bought is a fact, not a stamp.
  (again.evidence as unknown as { label: { at: string } }).label.at = "2026-11-26T09:00:00Z";
  assert.notEqual(factsFingerprint(base), factsFingerprint(again));
  const lost = JSON.parse(JSON.stringify(base)) as CaseDataSnapshot;
  lost.items[5].present = false;
  assert.notEqual(factsFingerprint(base), factsFingerprint(lost));
});
