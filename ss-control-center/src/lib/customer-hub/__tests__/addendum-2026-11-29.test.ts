/**
 * Second pass of 2026-11-29: the rules the clean export of the owner's chat
 * revealed (docs/wiki/customer-hub-playbook-addendum-2026-11-29.md, section 5).
 * One block per implemented edit; the last block walks the five cases that
 * were waiting for an answer, judged from the rules alone (no model call).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_ATOZ_PATTERNS, casePriority, decideFromFacts, decisionPrompt, packSizeLine, type DecisionEvidence, type DecisionPlan } from "../decision-facts";
import { assessDelivery, buyShippingClaimAllowed, onTimeClaimAllowed, serviceClass, type PurchasedLabelFact } from "../service-promise";
import {
  answersThreat,
  assertSendPolicy,
  claimsShippedOnTime,
  hasMarkdown,
  hasPositiveReviewWording,
  limitApologies,
  mentionsBuyShipping,
  mentionsInternalRule,
  mentionsLaboratory,
  saysFoodNonRefundable,
  stripMarkdown,
  textRuleViolations,
} from "../reply-policy";
import { ATOZ_UNAVAILABLE_RE, QUANTITY_CLAIM_RE, THREAT_RE, damageInsideIntactPackaging } from "../refund-rule";
import { lastMile, pickupHold, type TransitEvent } from "../transit";
import { NOT_COLLECTED, RULE_FACTS, factsForPrompt } from "../case-data-gate";
import { conflictsWithCurrentRules } from "../kb-retrieval";
import { KB_ENTRIES } from "../seed-knowledge-base";
import { CURRENT_RULES, DECISION_MATRIX, detectResponseViolations, factCheckResponse, scrubBuyerReply, withheldCarrierEstimate, type AnalysisInput } from "../message-analyzer";

// ── Fixtures ────────────────────────────────────────────────────────────
// A frozen order: bought 3 Aug, Ship by 4 Aug, Deliver by 10 Aug. The label is
// Amazon Buy Shipping, UPS 2nd Day Air, promised for 6 Aug, bought for 4 Aug.
const NOW = Date.parse("2026-08-12T15:00:00Z");
const TWO_DAY: PurchasedLabelFact = { service: "UPS 2nd Day Air®", carrier: "UPS", promisedDate: "2026-08-06", buyShipping: true, plannedShipDay: "2026-08-04", source: "Shipping Labels" };
const GROUND_SAVER: PurchasedLabelFact = { service: "UPS® Ground Saver", carrier: "UPS", promisedDate: "2026-08-08", buyShipping: true, plannedShipDay: "2026-08-04", source: "Shipping Labels" };
const pickup = (on = "2026-08-04"): TransitEvent => ({ date: on, time: "17:48", status: "I", description: "Pickup Scan", location: "Clearwater, FL, US" });
const dropoff = (on: string, description = "DELIVERED Left at front door"): TransitEvent => ({ date: on, time: "13:45", status: "D", description, location: "Erlanger, KY, US" });
const scans = (deliveredOn: string | null, pickedUpOn = "2026-08-04"): TransitEvent[] => [
  pickup(pickedUpOn),
  deliveredOn ? dropoff(deliveredOn) : { date: "2026-08-05", time: "09:10", status: "I", description: "Arrived at Facility", location: "Louisville, KY, US" },
];
type Over = Partial<DecisionEvidence> & { deliveredOn?: string | null; pickedUpOn?: string; at?: number; events?: TransitEvent[] };
function evidence(over: Over = {}): DecisionEvidence {
  const { deliveredOn = "2026-08-06", pickedUpOn, at = NOW, events, ...rest } = over;
  return {
    receivedAt: new Date(at - 2 * 3600_000).toISOString(),
    threadMode: "new",
    previousBuyerMessages: 0,
    label: { state: "purchased", at: "2026-08-03T20:00:00Z", checkedAt: new Date(at).toISOString(), source: "Veeqo live" },
    tracking: { live: true, checkedAt: new Date(at).toISOString(), source: "UPS API", events: events ?? scans(deliveredOn, pickedUpOn) },
    issues: [],
    dates: { purchased: "2026-08-03", shipBy: "2026-08-04", deliverBy: "2026-08-10" },
    purchasedLabel: TWO_DAY,
    thread: { photosRequested: false, reviewRequested: false },
    ...rest,
  };
}
const decide = (customerMessage: string, e = evidence(), extra: { orderTotal?: number | null; productType?: string | null; now?: number } = {}): DecisionPlan =>
  decideFromFacts({ customerMessage, productType: extra.productType === undefined ? "Frozen" : extra.productType, orderTotal: extra.orderTotal === undefined ? 42 : extra.orderTotal, evidence: e }, extra.now ?? NOW);

const THAWED = "Everything arrived completely thawed and warm.";

function input(plan: DecisionPlan | undefined, over: Partial<AnalysisInput> = {}): AnalysisInput {
  return {
    decisionPlan: plan,
    customerMessage: THAWED,
    customerName: "Dana Smith",
    language: "English",
    storeName: "Salutem Solutions",
    amazonOrderId: "111-0000000-0000000",
    orderDate: "2026-08-03",
    orderTotal: 42,
    product: "Frozen meals",
    productType: "Frozen",
    carrier: "UPS",
    service: "UPS 2nd Day Air®",
    trackingNumber: "1Z0000000000000000",
    trackingStatus: "delivered",
    shipDate: "2026-08-04",
    promisedEdd: "2026-08-10",
    actualDelivery: "2026-08-06",
    daysInTransit: 2,
    daysLate: 0,
    requestedShippingService: null,
    actualShippingService: null,
    shippingMismatch: false,
    carrierEstimatedDelivery: null,
    trackingEvents: scans("2026-08-06") as AnalysisInput["trackingEvents"],
    boughtThroughVeeqo: true,
    claimsProtected: false,
    shippedOnTime: true,
    messageNumber: 1,
    conversationHistory: [],
    hasAtozClaim: false,
    hasNegativeFeedback: false,
    ...over,
  };
}
const violations = (reply: string, i: AnalysisInput) => detectResponseViolations(reply, i, factCheckResponse(reply, i));
const letter = (body: string) => `Hello Dana,\n\n${body}\n\nBest regards,\nSalutem Solutions`;

// ══ Edit 2 — a delivery after Deliver by is the carrier's only if our service could meet that date ══

test("edit 2: delivered after Deliver by on a service that itself promised a later date → not a carrier delay, the owner decides", () => {
  // The rate we bought promised 11 Aug; Amazon's Deliver by was 10 Aug; the carrier kept its own promise.
  const p = decide("It arrived late.", evidence({ deliveredOn: "2026-08-11", purchasedLabel: { ...TWO_DAY, promisedDate: "2026-08-11" } }), { productType: "Dry" });
  assert.equal(p.delivery?.lateVsDeliverBy, true);
  assert.equal(p.delivery?.lateVsService, false);
  assert.equal(p.delivery?.serviceFitsWindow, false);
  assert.equal(p.pattern, "CARRIER_DELAY_OWNER");
  assert.match(p.rule, /нашим выбором сервиса, а не перевозчиком/);
  // The promise date is missing from the label record: "fit the window" is unproven, never assumed.
  const unknown = decide("It arrived late.", evidence({ deliveredOn: "2026-08-11", purchasedLabel: { ...TWO_DAY, promisedDate: null } }), { productType: "Dry" });
  assert.equal(unknown.pattern, "CARRIER_DELAY_OWNER");
  assert.match(unknown.rule, /не доказано, что купленный сервис укладывался в Deliver by/);
  // A service that could meet the window and did not: the carrier's delay.
  assert.equal(decide("It arrived late.", evidence({ deliveredOn: "2026-08-11" }), { productType: "Dry" }).pattern, "CARRIER_DELAY_ATOZ");
});

// ══ Edit 3 — slow service knowingly bought: ours, never A-to-z ══

test("edit 3: frozen on a slow service that kept its promise, trip longer than the packaging holds, spoiled → SLOW_SERVICE_OWNER", () => {
  const e = evidence({ deliveredOn: "2026-08-08", purchasedLabel: GROUND_SAVER }); // 92 h, promised 8 Aug, Deliver by 10 Aug
  const p = decide(THAWED, e);
  assert.equal(p.pattern, "SLOW_SERVICE_OWNER");
  assert.equal(p.action, "replacement");
  assert.equal(p.ready, true);
  assert.equal(p.delivery?.serviceClass, "non_expedited");
  assert.equal(p.delivery?.promisedTransitDays, 4);
  assert.ok(NO_ATOZ_PATTERNS.has("SLOW_SERVICE_OWNER"));
  assert.match(p.alertRu || "", /наша ответственность/);
  assert.match(p.alertRu || "", /вы принимаете решение о замене/);
  assert.match(p.rule, /никогда не A-to-z/);
  assert.match(p.guidance || "", /ONE courtesy apology for the inconvenience/);
  assert.match(p.guidance || "", /confirm the full delivery address/);
  assert.match(p.guidance || "", /never for an error/);
  // The owner's own default wording passes every check: one courtesy apology, no cause, no fault.
  const i = input(p, { trackingEvents: scans("2026-08-08") as AnalysisInput["trackingEvents"], actualDelivery: "2026-08-08", service: "UPS® Ground Saver" });
  const good = letter("Thank you for letting us know, and we are sorry for the inconvenience. We would like to send your order again at no additional cost, using expedited shipping. Could you please confirm your full delivery address? Please do not consume the product if it arrived warm or thawed.");
  assert.deepEqual(violations(good, i), []);
  assert.doesNotThrow(() => assertSendPolicy(good, 42));
  // A-to-z, the cause, a refund or an admission of fault fail the draft.
  assert.ok(violations(letter("Please contact Amazon Customer Service and request an A-to-z Guarantee review."), i).some((v) => /A-to-z Guarantee although the selected rule forbids it/.test(v)));
  assert.ok(violations(letter("The slower shipping service took too long. We will send your order again."), i).some((v) => /names the cause/.test(v)));
  assert.ok(violations(letter("We will issue a full refund for this order."), i).some((v) => /refund without our-fault basis/.test(v)));
  assert.ok(violations(letter("We apologize for our mistake and will send your order again."), i).length > 0);
});

test("edit 3: every frozen order on a non-expedited service is flagged on the card; the service class is read from the name only", () => {
  assert.equal(serviceClass("UPS® Ground Saver"), "non_expedited");
  assert.equal(serviceClass("FedEx Home Delivery®"), "non_expedited");
  assert.equal(serviceClass("USPS Ground Advantage"), "non_expedited");
  assert.equal(serviceClass("UPS 3 Day Select®"), "non_expedited");
  assert.equal(serviceClass("UPS Next Day Air Saver®"), "expedited");
  assert.equal(serviceClass("FedEx 2Day®"), "expedited");
  assert.equal(serviceClass("FedEx Standard Overnight®"), "expedited");
  assert.equal(serviceClass("USPS Priority Mail"), "unknown"); // not in either list: said as unknown, not guessed
  assert.equal(serviceClass(null), "unknown");
  // Ground Saver, but delivered inside the hold time: the E3 reply stays, the flag is on the card.
  const within = decide(THAWED, evidence({ purchasedLabel: { ...GROUND_SAVER, promisedDate: "2026-08-06" } }));
  assert.equal(within.pattern, "CONDITION_PHOTOS_FIRST");
  assert.ok(within.notesRu?.some((n) => /неускоренным сервисом \(UPS® Ground Saver/.test(n) && /наша ответственность, не A-to-z/.test(n)));
  // The flag does not depend on a complaint.
  assert.ok(decide("Where is my order?", evidence({ deliveredOn: null, purchasedLabel: GROUND_SAVER, at: Date.parse("2026-08-06T15:00:00Z") }), { now: Date.parse("2026-08-06T15:00:00Z") }).notesRu?.some((n) => /неускоренным сервисом/.test(n)));
  assert.ok(!decide(THAWED).notesRu?.some((n) => /неускоренным сервисом/.test(n))); // 2nd Day Air
  assert.match(CURRENT_RULES, /SLOW_SERVICE_OWNER/);
  assert.match(DECISION_MATRIX, /Preselected as SLOW_SERVICE_OWNER/);
});

// ══ Edit 4 — "shipped on time" is a computed fact ══

test("edit 4: on-time hand-over is true only for a first scan on or before Ship by; false or unknown bans the phrase", () => {
  const onTime = decide(THAWED);
  assert.equal(onTime.delivery?.shippedOnTime, true);
  assert.equal(onTimeClaimAllowed(onTime.delivery), true);
  assert.equal(buyShippingClaimAllowed(onTime.delivery), true);
  assert.doesNotMatch(onTime.guidance || "", /ON-TIME CLAIM BANNED/);

  const late = decide("Where is it? It was not delivered to me.", evidence({ pickedUpOn: "2026-08-07", deliveredOn: "2026-08-09", purchasedLabel: { ...TWO_DAY, promisedDate: "2026-08-09", plannedShipDay: "2026-08-07" } }));
  assert.equal(late.delivery?.shippedOnTime, false);
  assert.equal(onTimeClaimAllowed(late.delivery), false);
  assert.match(late.guidance || "", /ON-TIME CLAIM BANNED: the carrier's first scan \(2026-08-07 17:48\) is AFTER Ship by \(2026-08-04\)/);
  assert.ok(late.notesRu?.some((n) => /ПОЗЖЕ Ship by 04\.08/.test(n) && /«отправлено вовремя»/.test(n)));

  // A scan dated the day after Ship by may still be inside the Pacific deadline: unknown, and unknown bans it too.
  const unproven = decide(THAWED, evidence({ pickedUpOn: "2026-08-05", purchasedLabel: { ...TWO_DAY, plannedShipDay: "2026-08-05" } }));
  assert.equal(unproven.delivery?.shippedOnTime, null);
  assert.match(unproven.guidance || "", /not proven to be on or before Ship by/);
  assert.ok(unproven.notesRu?.some((n) => /Не доказано, что перевозчик принял посылку до Ship by/.test(n)));

  // A confirmed on-time scan on a label that is not Buy Shipping: the phrase "on time" is true, Buy Shipping is not.
  const notBuyShipping = decide(THAWED, evidence({ purchasedLabel: { ...TWO_DAY, buyShipping: false } }));
  assert.equal(onTimeClaimAllowed(notBuyShipping.delivery), true);
  assert.equal(buyShippingClaimAllowed(notBuyShipping.delivery), false);
  assert.match(notBuyShipping.guidance || "", /BUY SHIPPING NOT CONFIRMED/);
  // No label record at all: nothing is assumed.
  assert.equal(onTimeClaimAllowed(null), false);
  assert.equal(buyShippingClaimAllowed(assessDelivery({ firstCarrierScan: "2026-08-04 17:48", delivered: null, shipBy: "2026-08-04", deliverBy: null, label: null, today: "2026-08-05" })), false);
});

test("edit 4: the send check rejects 'shipped on time' and the Buy Shipping sentence unless they are proven (case N2)", () => {
  const n2 = letter("We reviewed the tracking and confirmed that the package was delivered on August 9. We shipped your order on time using Amazon Buy Shipping, and the carrier's delivery confirmation is available for Amazon to review.");
  assert.equal(claimsShippedOnTime(n2), true);
  assert.equal(mentionsBuyShipping(n2), true);
  const lateEvents = scans("2026-08-09", "2026-08-07") as AnalysisInput["trackingEvents"];
  const latePlan = decide("My package did not arrive.", evidence({ pickedUpOn: "2026-08-07", deliveredOn: "2026-08-09", purchasedLabel: { ...TWO_DAY, promisedDate: "2026-08-09", plannedShipDay: "2026-08-07" } }));
  const v = violations(n2, input(latePlan, { trackingEvents: lateEvents, actualDelivery: "2026-08-09", shipDate: "2026-08-07", customerMessage: "My package did not arrive." }));
  assert.ok(v.some((x) => /says we shipped on time/.test(x)));
  assert.ok(v.some((x) => /leans on Amazon Buy Shipping/.test(x)));
  // The same sentence on a proven on-time Buy Shipping order is allowed.
  const okPlan = decide("My package did not arrive.");
  const ok = letter("We reviewed the tracking and confirmed that the package was delivered on August 6. We shipped your order on time using Amazon Buy Shipping, and the carrier's delivery confirmation is available for Amazon to review. If you still cannot locate it, please contact Amazon Customer Service and request an A-to-z Guarantee review.");
  assert.deepEqual(violations(ok, input(okPlan, { customerMessage: "My package did not arrive." })), []);
  // Without any decision the facts are unknown, so the phrase is not allowed either.
  assert.ok(violations(n2, input(undefined, { trackingEvents: lateEvents, actualDelivery: "2026-08-09" })).some((x) => /says we shipped on time/.test(x)));
  // "Delivered on time" is a different statement.
  assert.equal(claimsShippedOnTime("Your order shipped on August 4 and was delivered on time."), false);
  assert.equal(claimsShippedOnTime("Your order was handed to the carrier on time."), true);
  assert.equal(claimsShippedOnTime("Your order was processed and shipped promptly."), false);
  assert.match(CURRENT_RULES, /"SHIPPED ON TIME" IS A COMPUTED FACT/);
});

test("edit 4: a carrier delay sends the buyer to A-to-z only when we handed the parcel over on time; the Monday rule conflict is put to the owner", () => {
  assert.equal(decide(THAWED, evidence({ deliveredOn: "2026-08-08" })).pattern, "CARRIER_DELAY_ATOZ");
  assert.equal(decide(THAWED, evidence({ pickedUpOn: "2026-08-07", deliveredOn: "2026-08-12" })).pattern, "CARRIER_DELAY_OWNER");
  // Case N2: label on Friday, pickup on Monday 10 Aug, Ship by was Friday 7 Aug.
  const monday = decide(THAWED, evidence({ pickedUpOn: "2026-08-10", deliveredOn: "2026-08-12", dates: { purchased: "2026-08-06", shipBy: "2026-08-07", deliverBy: "2026-08-13" }, purchasedLabel: { ...TWO_DAY, promisedDate: "2026-08-12", plannedShipDay: "2026-08-10" } }));
  assert.equal(monday.delivery?.shippedOnTime, false);
  assert.ok(monday.notesRu?.some((n) => /в понедельник 10\.08/.test(n) && /Ship by 07\.08/.test(n) && /не сошлись/.test(n)));
});

// ══ Edit 5 — the "hold the position" threshold is the packaging's hold time ══

test("edit 5: inside the hold time the position is held; beyond it the case is ours or the owner's — 48 h by default, 72 h for December–February", () => {
  assert.equal(decide(THAWED).pattern, "CONDITION_PHOTOS_FIRST"); // 44 h
  const slow = evidence({ deliveredOn: "2026-08-08", purchasedLabel: GROUND_SAVER }); // 92 h, promise kept
  assert.equal(decide(THAWED, slow).pattern, "SLOW_SERVICE_OWNER");
  // The same trip with no label record: a carrier delay or our slow service — the hub cannot tell, so it does not guess.
  const unknown = decide(THAWED, evidence({ deliveredOn: "2026-08-08", purchasedLabel: null }));
  assert.equal(unknown.pattern, "CONDITION_OWNER");
  assert.equal(unknown.action, "investigate");
  assert.match(unknown.alertRu || "", /обещанная дата купленного сервиса неизвестна/);
  assert.match(unknown.guidance || "", /the owner has not decided yet/);
  // A repeat after our photo request does not fall back to "unable to verify" on such a trip.
  assert.equal(decide("I told you it was spoiled.", evidence({ deliveredOn: "2026-08-08", purchasedLabel: GROUND_SAVER, threadMode: "reply", thread: { photosRequested: true, reviewRequested: false } })).pattern, "SLOW_SERVICE_OWNER");
  // The threshold is about temperature and about frozen goods only.
  assert.equal(decide("Two of the items were crushed.", slow).pattern, "CONDITION_PHOTOS_FIRST");
  assert.equal(decide("It smells spoiled.", slow, { productType: "Dry" }).pattern, "CONDITION_PHOTOS_FIRST");
  // Winter figure: a 68-hour trip handed over on 8 December is inside 72 h; the same trip in August is not.
  const winterNow = Date.parse("2026-12-14T15:00:00Z");
  const winter = evidence({ at: winterNow, events: [pickup("2026-12-08"), dropoff("2026-12-11")], dates: { purchased: "2026-12-07", shipBy: "2026-12-08", deliverBy: "2026-12-14" }, purchasedLabel: { ...GROUND_SAVER, promisedDate: "2026-12-11", plannedShipDay: "2026-12-08" } });
  assert.equal(decide(THAWED, winter, { now: winterNow }).pattern, "CONDITION_PHOTOS_FIRST");
  const summer = evidence({ events: [pickup("2026-08-04"), dropoff("2026-08-07")], purchasedLabel: { ...GROUND_SAVER, promisedDate: "2026-08-07" } });
  assert.equal(decide(THAWED, summer).pattern, "SLOW_SERVICE_OWNER");
  assert.ok(decide(THAWED, summer).factsRu?.some((f) => /упаковка держит 48 ч/.test(f) && /ДОЛЬШЕ, чем держит упаковка/.test(f)));
});

// ══ Edit 6 — "laboratory" in any form ══

test("edit 6: any 'laboratory' wording fails the draft and the send gate; a Labrador does not", () => {
  assert.equal(mentionsLaboratory("The packaging was verified in a laboratory."), true);
  assert.equal(mentionsLaboratory("Our packaging is lab-tested."), true);
  assert.equal(mentionsLaboratory("We are glad your Lab enjoys the food."), false);
  assert.throws(() => assertSendPolicy(letter("According to laboratory results the packaging holds 48 hours."), 20), /laboratory/);
  assert.ok(violations(letter("The packaging was verified in a laboratory."), input(decide(THAWED))).some((v) => /text rule/.test(v) && /laboratory/.test(v)));
  assert.match(conflictsWithCurrentRules({ problemType: "T4", correctAction: "clarify", correctResponse: "This is confirmed by laboratory trials." }) || "", /laboratory/);
});

// ══ Edit 7 — the end state of a spoilage claim, and two arguments the hub cannot verify ══

test("edit 7: a repeated claim holds the position without a replacement; the late-claim and delivery-photo arguments go to the card only", () => {
  const repeat = decide("I already told you it was spoiled.", evidence({ threadMode: "reply", thread: { photosRequested: true, reviewRequested: false } }));
  assert.equal(repeat.pattern, "CONDITION_HOLD");
  assert.ok(violations(letter("We will send you a replacement."), input(repeat)).some((v) => /offers a replacement/.test(v)));
  // The buyer writes six days after delivery: a fact for the owner, never a sentence for the buyer.
  const lateClaim = decide(THAWED);
  assert.ok(lateClaim.notesRu?.some((n) => /через 6 дн\. после доставки \(06\.08\)/.test(n) && /Perishable – Open Immediately/.test(n) && /хаб не знает/.test(n)));
  assert.ok(lateClaim.notesRu?.some((n) => /Фото доставки от перевозчика хаб не видит/.test(n)));
  assert.doesNotMatch(lateClaim.guidance || "", /sticker|Open Immediately|opened late/i);
  // Written the day after delivery: no late-claim note.
  const prompt = Date.parse("2026-08-07T15:00:00Z");
  assert.ok(!decide(THAWED, evidence({ at: prompt }), { now: prompt }).notesRu?.some((n) => /после доставки/.test(n)));
  // The photo request is framed as help (owner, chat message 91).
  assert.match(lateClaim.guidance || "", /This will help us review the situation and improve our process/);
});

// ══ Edit 9 — three exits from the damage branch to the owner ══

test("edit 9a: product crushed inside an intact cooler or by our own cooling packs → the owner decides, no A-to-z", () => {
  assert.equal(damageInsideIntactPackaging("The mushrooms were completely crushed by the ice packs."), true);
  assert.equal(damageInsideIntactPackaging("The box was fine but the breading was all smashed."), true);
  assert.equal(damageInsideIntactPackaging("The cooler arrived cracked and the box was soaked."), false);
  assert.equal(damageInsideIntactPackaging("The box was fine but everything was thawed."), false); // a temperature claim, not damage
  for (const message of ["The mushrooms were completely crushed by the ice packs.", "The box was fine but the breading was all smashed."]) {
    const p = decide(message);
    assert.equal(p.pattern, "CARRIER_DAMAGE_OWNER", message);
    assert.equal(p.action, "investigate");
    assert.match(p.alertRu || "", /ВНУТРИ целой упаковки или нашими гелевыми пакетами/);
    assert.ok(p.unknownRu?.some((u) => /как именно был уложен товар/.test(u)));
    assert.ok(violations(letter("Please contact Amazon Customer Service and request an A-to-z Guarantee review."), input(p, { customerMessage: message })).some((v) => /decides for the owner/.test(v)));
  }
  // Visible damage to the parcel itself still goes to A-to-z.
  assert.equal(decide("The cooler arrived cracked and the box was completely soaked.").pattern, "CARRIER_DAMAGE_ATOZ");
});

test("edit 9b: the buyer reports that A-to-z is not offered or that Amazon sent them to the seller → the owner decides", () => {
  const n1 = "Because the item is non returnable, A to Z does not seem to apply. The only option I'm offered is contact the seller.";
  assert.ok(ATOZ_UNAVAILABLE_RE.test(n1));
  assert.ok(ATOZ_UNAVAILABLE_RE.test("Amazon told me to contact you about this."));
  assert.ok(ATOZ_UNAVAILABLE_RE.test("I cannot file an A-to-z claim for this order."));
  assert.ok(!ATOZ_UNAVAILABLE_RE.test("Should I open an A-to-z claim?"));
  const p = decide(n1);
  assert.equal(p.pattern, "ATOZ_BLOCKED_OWNER");
  assert.equal(p.action, "investigate");
  assert.match(p.alertRu || "", /Повторно в A-to-z не направляем/);
  assert.ok(violations(letter("Please contact Amazon Customer Service again and request an A-to-z Guarantee review."), input(p, { customerMessage: n1 })).some((v) => /decides for the owner/.test(v)));
  assert.deepEqual(violations(letter("Thank you for the update. We are reviewing your order and will follow up shortly with a resolution."), input(p, { customerMessage: n1 })), []);
});

test("edit 9c: a chargeback or negative-review threat is never answered; the card warns the owner; a damage case with a threat goes to him", () => {
  const threat = "The cooler arrived cracked and the box was soaked. If you do not issue a refund, I will have to dispute the charges and leave a negative review.";
  assert.ok(THREAT_RE.test(threat));
  assert.ok(THREAT_RE.test("I am calling my bank for a chargeback."));
  assert.ok(!THREAT_RE.test("Thank you, I will leave a review."));
  const p = decide(threat);
  assert.equal(p.pattern, "CARRIER_DAMAGE_OWNER");
  assert.equal(p.buyerThreat, true);
  assert.match(p.alertRu || "", /угрожает оспорить платёж \(chargeback\) или оставить негативный отзыв/);
  assert.match(p.guidance || "", /Do not answer, mention or allude to the threat/);
  const i = input(p, { customerMessage: threat });
  assert.equal(answersThreat("We understand you may leave a negative review."), true);
  assert.equal(answersThreat("Please request a review under the A-to-z Guarantee."), false);
  assert.ok(violations(letter("We understand you are considering a chargeback, but we are reviewing your order."), i).some((v) => /chargeback \/ review threat/.test(v)));
  assert.deepEqual(violations(letter("Thank you for your message. We are reviewing your order and will follow up shortly with a resolution."), i), []);
  // Review of 2026-11-29 (finding 2): a threat in a delay case no longer rides
  // along to A-to-z — the case is mixed and goes to the owner; the warning stays.
  const delay = decide(`${THAWED} I will leave a negative review.`, evidence({ deliveredOn: "2026-08-08" }));
  assert.equal(delay.pattern, "MIXED_COMPLAINT_OWNER");
  assert.equal(delay.action, "investigate");
  assert.match(delay.alertRu || "", /В тексте на угрозу не отвечаем/);
});

// ══ Edit 10 — the pack-size rule ══

const FRESHPET = [{ qty: 2, title: "Freshpet Select Small Dog Bite Sized Chicken Recipe, 1 lb" }];

test("edit 10: two 1 lb packs ordered, one 2 lb pack shipped — stated directly, no refund, no replacement, never 'our rule'", () => {
  assert.equal(packSizeLine(FRESHPET)?.qty, 2);
  assert.equal(packSizeLine([{ qty: 1, title: "Freshpet Chicken Recipe, 1 lb" }]), null);
  assert.equal(packSizeLine([{ qty: 2, title: "Freshpet Chicken Recipe, 1 lb (Pack of 2)" }]), null);
  assert.equal(packSizeLine([{ qty: 2, title: "Dog Food Chicken Recipe, 11 lb" }]), null);
  assert.equal(packSizeLine(undefined), null);
  assert.ok(QUANTITY_CLAIM_RE.test("I only received one bag, I ordered two."));
  const p = decide("I only received one bag, I ordered two.", evidence({ orderLines: FRESHPET }), { productType: "Dry" });
  assert.equal(p.pattern, "PACK_SIZE_RULE");
  assert.equal(p.action, "none");
  assert.equal(p.ready, true);
  assert.match(p.guidance || "", /two 1 lb packages of Freshpet Select Small Dog Bite Sized Chicken Recipe, 1 lb/);
  assert.match(p.guidance || "", /we shipped one 2 lb package of the same product/);
  // What was physically packed is not recorded anywhere: the card says so and asks the owner to confirm.
  assert.match(p.alertRu || "", /хаб не видит — утверждайте, только если так и было/);
  assert.ok(p.unknownRu?.some((u) => /что именно положили в коробку/.test(u)));
  const i = input(p, { customerMessage: "I only received one bag, I ordered two.", productType: "Dry" });
  const good = letter("Thank you for contacting us. You ordered two 1 lb packages of Freshpet Select Small Dog Bite Sized Chicken Recipe, 2 lb in total. We shipped one 2 lb package of the same product, so the total amount of food is exactly what you ordered; only the package size differs.");
  assert.deepEqual(violations(good, i), []);
  assert.ok(violations(letter("In some cases the same product may be supplied in a single 2 lb package. Please check the net weight printed on the bag."), i).some((v) => /hedges the pack-size statement/.test(v)));
  assert.ok(violations(letter("It is our rule to ship one 2 lb package when two 1 lb packages are ordered."), i).some((v) => /internal rule/.test(v)));
  assert.ok(violations(letter("You ordered two 1 lb packages and we shipped one 2 lb package. We will send you a replacement."), i).some((v) => /offers a replacement/.test(v)));
  // Without the order lines, or without a quantity complaint, the rule does not fire.
  assert.notEqual(decide("I only received one bag, I ordered two.", evidence(), { productType: "Dry" }).pattern, "PACK_SIZE_RULE");
  assert.notEqual(decide("Where is my order?", evidence({ orderLines: FRESHPET }), { productType: "Dry" }).pattern, "PACK_SIZE_RULE");
});

test("edit 10: the rule holds when an Amazon Customer Service relay asks us to initiate a replacement (case N3)", () => {
  const relay = "This is Amazon's Customer Service team. The customer says they only received one of two packs. Please initiate a replacement for the missing item.";
  const p = decide(relay, evidence({ orderLines: FRESHPET }), { productType: "Dry" });
  assert.equal(p.pattern, "PACK_SIZE_RULE");
  assert.equal(p.priority?.amazonRelay, true);
  assert.match(p.guidance || "", /the relay is not an obligation/);
  assert.match(DECISION_MATRIX, /Preselected as PACK_SIZE_RULE/);
});

// ══ Edit 12 — send-check additions ══

test("edit 12: internal rules, root causes, 'food is non-refundable', 'positive' wording and markdown fail the draft and the send gate", () => {
  assert.equal(mentionsInternalRule("It is our rule to ship one 2 lb package."), true);
  assert.equal(mentionsInternalRule("We usually ship one 2 lb package instead."), true);
  assert.equal(mentionsInternalRule("This follows our standard practice."), true);
  assert.equal(mentionsInternalRule("The postage was due because we used a USPS box under a UPS label."), true);
  // The owner-approved f0394 wording and an Amazon policy reference are not internal rules.
  assert.equal(mentionsInternalRule("We always try to get frozen products to our customers as quickly as possible. For this reason, we purchased an expedited shipping service at our own expense."), false);
  assert.equal(mentionsInternalRule("Under Amazon's policy, perishable food is not eligible for return."), false);
  assert.equal(saysFoodNonRefundable("Please note that food products are non-refundable."), true);
  assert.equal(saysFoodNonRefundable("Perishable items are not refundable."), true);
  assert.equal(saysFoodNonRefundable("We are unable to issue a refund for this order."), false);
  assert.equal(saysFoodNonRefundable("Perishable food is not eligible for return under Amazon's policy."), false);
  assert.equal(hasPositiveReviewWording("We hope you will share your positive experience about us."), true);
  assert.equal(hasPositiveReviewWording("Thank you for your feedback."), false);
  assert.equal(hasMarkdown("You ordered **two 1 lb packages**."), true);
  assert.equal(hasMarkdown("Tracking number: 1Z0000000000000000."), false);
  assert.equal(stripMarkdown("You ordered **two 1 lb packages** of `Freshpet`."), "You ordered two 1 lb packages of Freshpet.");
  // The scrubber removes markdown marks before the draft is checked, so the model's bold never reaches a buyer.
  assert.equal(scrubBuyerReply("Hello Dana,\n\nYou ordered **two 1 lb packages**.", true), "Hello Dana,\n\nYou ordered two 1 lb packages.");
  const clean = letter("Thank you for your message. Your order was delivered on August 6.");
  assert.deepEqual(textRuleViolations(clean), []);
  assert.doesNotThrow(() => assertSendPolicy(clean, 42));
  for (const [bad, why] of [
    ["It is our rule to ship one 2 lb package.", /internal rule/],
    ["The packaging was verified in a laboratory.", /laboratory/],
    ["Food products are non-refundable.", /non-refundable/],
    ["We hope you will share your positive experience.", /positive/],
    ["You ordered **two** packages.", /markdown/],
  ] as const) {
    assert.throws(() => assertSendPolicy(letter(bad), 42), why, bad);
    assert.ok(violations(letter(bad), input(decide(THAWED))).some((v) => /text rule/.test(v) && why.test(v)), bad);
  }
  // No seeded example carries any of it.
  for (const seed of KB_ENTRIES) assert.deepEqual(textRuleViolations(seed.correctResponse), [], seed.scenario);
});

// ══ Edit 13 — one courtesy apology (the November texts that broke it) ══

test("edit 13: the two-apology reply sent in case N1 is cut to one", () => {
  const n1 = "Hello Dana,\n\nThank you for providing the photo. We sincerely regret that the mushrooms arrived with damaged breading. We appreciate your understanding and sincerely apologize for the inconvenience. We are sorry for the trouble.\n\nBest regards,\nSalutem Solutions";
  const kept = limitApologies(n1);
  // "Regret" is an apology too (review of 2026-11-29, finding 17): one stays, whichever came first.
  assert.equal((kept.match(/apolog|sorry|regret/gi) || []).length, 1);
  assert.throws(() => assertSendPolicy(n1, 42), /more than one apology/);
});

// ══ Edit 14 — a review request never at replacement dispatch or before receipt ══

test("edit 14: a thank-you while a replacement is on its way does not open a review request; a confirmed receipt does", () => {
  const withReplacement = evidence({ thread: { photosRequested: false, reviewRequested: false, replacementInThread: true } });
  const thanks = decide("Thank you so much!", withReplacement);
  assert.equal(thanks.pattern, "BUYER_SATISFIED");
  assert.equal(thanks.reviewRequestAllowed, false);
  assert.match(thanks.rule, /замена ещё в пути, получение не подтверждено/);
  assert.match(thanks.guidance || "", /Do NOT mention reviews or feedback/);
  const received = decide("Thank you, the package arrived today!", withReplacement);
  assert.equal(received.reviewRequestAllowed, true);
  // "Positive experience" (owner message 108 wording) is rejected even though it is not phrased as a request.
  assert.ok(violations(letter("You are very welcome. We hope you will share your positive experience about us."), input(received, { customerMessage: "Thank you, the package arrived today!" })).some((v) => /positive/.test(v)));
});

// ══ Edit 16 — delivered per the carrier, the buyer says it did not arrive ══

test("edit 16: first reply = delivery facts, a check, then A-to-z; the Buy Shipping sentence only when the on-time hand-over is proven", () => {
  const message = "My package didn't arrive. I want a replacement.";
  const p = decide(message);
  assert.equal(p.pattern, "DELIVERED_NOT_RECEIVED");
  assert.equal(p.action, "clarify");
  assert.equal(p.ready, true); // it used to stop as "missing facts" with no draft at all
  assert.match(p.guidance || "", /request an A-to-z Guarantee review for a package marked as delivered but not received/);
  assert.match(p.guidance || "", /You MAY add ONE sentence: "We shipped your order on time using Amazon Buy Shipping/);
  assert.match(p.rule, /Фраза про Amazon Buy Shipping — разрешена/);
  assert.ok(p.unknownRu?.some((u) => /фото доставки и тип адреса/.test(u)));
  // No replacement from us, whatever the buyer asks for.
  assert.ok(violations(letter("We will send you a replacement right away."), input(p, { customerMessage: message })).some((v) => /offers a replacement/.test(v)));
  // Handed over after Ship by: the sentence is forbidden, the rest of the form stays.
  const late = decide(message, evidence({ pickedUpOn: "2026-08-07", deliveredOn: "2026-08-09", purchasedLabel: { ...TWO_DAY, promisedDate: "2026-08-09", plannedShipDay: "2026-08-07" } }));
  assert.equal(late.pattern, "DELIVERED_NOT_RECEIVED");
  assert.match(late.guidance || "", /Do NOT write "shipped on time" and do NOT mention Amazon Buy Shipping for this order/);
  assert.doesNotMatch(late.guidance || "", /You MAY add ONE sentence/);
  assert.match(late.rule, /Фраза про Amazon Buy Shipping — запрещена/);
  // A repeat after our "please check" answer: short, firm, A-to-z.
  const repeat = decide("I checked everywhere. It never arrived.", evidence({ threadMode: "reply", previousBuyerMessages: 1, thread: { photosRequested: false, reviewRequested: false, deliveryCheckSent: true } }));
  assert.equal(repeat.pattern, "DELIVERED_NOT_RECEIVED");
  assert.equal(repeat.action, "redirect_amazon");
  assert.match(repeat.guidance || "", /unable to issue a replacement or refund from our side for a package confirmed as delivered/);
  // A part of the order missing is a quantity claim, not a lost parcel.
  assert.notEqual(decide("I did not receive the second box.").pattern, "DELIVERED_NOT_RECEIVED");
  assert.match(DECISION_MATRIX, /ONLY when SERVICE PROMISE says handed over by Ship by: yes AND Buy Shipping: yes/);
});

// ══ Edit 17 — where-is-my-order forms ══

const NOTICE: TransitEvent[] = [
  pickup(),
  { date: "2026-08-05", time: "22:10", status: "I", description: "Package transferred to post office", location: "Hebron, KY, US" },
  { date: "2026-08-06", time: "11:20", status: "X", description: "Post Office Attempted Delivery. A notice was left.", location: "Erlanger, KY, US" },
];

test("edit 17a: a failed attempt at a closed business → business hours and the delivery window in the Amazon account", () => {
  const events = [pickup(), { date: "2026-08-06", time: "10:02", status: "X", description: "The receiving business was closed. A second delivery attempt will be made.", location: "Erlanger, KY, US" }];
  const mile = lastMile(events);
  assert.equal(mile.failedAttempt?.businessClosed, true);
  assert.equal(lastMile([pickup(), { date: "2026-08-06", time: "10:02", status: "X", description: "The receiver was not available at the time of the first delivery attempt.", location: "Erlanger, KY, US" }]).failedAttempt?.businessClosed, false);
  const at = Date.parse("2026-08-07T15:00:00Z");
  const p = decide("Where is my order?", evidence({ at, events }), { now: at });
  assert.match(p.guidance || "", /carriers usually follow the business hours and the delivery window set in their Amazon account/);
  assert.ok(p.notesRu?.some((n) => /организация была закрыта/.test(n) && /только вашим решением/.test(n)));
  assert.equal(p.lastMile?.failedAttempt?.businessClosed, true);
});

test("edit 17b: UPS handed to USPS — a notice, then a parcel locker: the buyer may be sent to the locker and the local post office", () => {
  assert.equal(lastMile(NOTICE).handedToUsps, true);
  assert.equal(lastMile(NOTICE).failedAttempt?.wording, "Post Office Attempted Delivery. A notice was left.");
  assert.equal(pickupHold(NOTICE).waiting, true); // "A notice was left" is a hold
  const locker = [...NOTICE, { date: "2026-08-08", time: "12:30", status: "D", description: "Delivered, Parcel Locker", location: "Erlanger, KY, US" }];
  assert.equal(lastMile(locker).deliveredTo, "locker");
  assert.equal(lastMile([pickup(), dropoff("2026-08-06", "Delivered by Local Post Office")]).deliveredTo, null); // delivered to the address, not at a counter
  assert.equal(lastMile(scans("2026-08-06")).deliveredTo, null);
  // The service promised 8 Aug and delivered on 8 Aug: the ordinary "delivered, not received" case.
  const p = decide("I never got any delivery attempt and my package is not here. It was not delivered.", evidence({ events: locker, purchasedLabel: GROUND_SAVER }));
  assert.equal(p.pattern, "DELIVERED_NOT_RECEIVED");
  // The same parcel on a service that promised 6 Aug was delivered LATE: responsibility is worked out first (finding 3).
  const lateLocker = decide("I never got any delivery attempt and my package is not here. It was not delivered.", evidence({ events: locker }));
  assert.equal(lateLocker.pattern, "CARRIER_DELAY_ATOZ");
  assert.match(lateLocker.guidance || "", /NOT RECEIVED: the buyer also says the parcel is not with them/);
  assert.match(p.guidance || "", /DELIVERED TO A PARCEL LOCKER: the delivery scan says "Delivered, Parcel Locker"/);
  assert.match(p.guidance || "", /transferred to USPS \(the post office\) for final delivery/);
  const toPostOffice = letter("Your package was marked as delivered to a parcel locker on August 8. Please check your parcel locker and any notice left for you. If you are unable to locate it, please contact your local USPS office.");
  const lockerInput = input(p, { trackingEvents: locker as AnalysisInput["trackingEvents"], actualDelivery: "2026-08-08", customerMessage: "It was not delivered." });
  assert.ok(!violations(toPostOffice, lockerInput).some((v) => /sends the buyer to the carrier/.test(v)));
  // An ordinary front-door delivery gives no such exception.
  assert.ok(violations(toPostOffice.replace("August 8", "August 6"), input(decide("It was not delivered."), { customerMessage: "It was not delivered." })).some((v) => /sends the buyer to the carrier/.test(v)));
  assert.match(CURRENT_RULES, /DELIVERED TO A PARCEL LOCKER \/ MAILBOX \/ POST OFFICE/);
});

test("edit 17c: a carrier estimate later than Deliver by is never quoted and alerts the owner (case N4)", () => {
  const at = Date.parse("2026-08-07T15:00:00Z");
  const p = decide("Where is my package?", evidence({ at, events: NOTICE, carrierEstimate: "2026-08-14" }), { now: at }); // Deliver by 10 Aug
  assert.deepEqual(p.carrierEstimate, { date: "2026-08-14", afterDeliverBy: true });
  assert.match(p.alertRu || "", /Перевозчик называет дату доставки 14\.08 — ПОЗЖЕ Deliver by 10\.08/);
  assert.match(p.guidance || "", /CARRIER ESTIMATE WITHHELD/);
  assert.ok(p.factsRu?.some((f) => /оценка доставки от перевозчика: 14\.08 — ПОЗЖЕ Deliver by, покупателю не сообщаем/.test(f)));
  const i = input(p, { trackingStatus: "in_transit", actualDelivery: null, trackingEvents: NOTICE as AnalysisInput["trackingEvents"], carrierEstimatedDelivery: "2026-08-14", customerMessage: "Where is my package?" });
  assert.equal(withheldCarrierEstimate(i), "2026-08-14");
  assert.ok(violations(letter("USPS attempted delivery on August 6 and left a notice. The current estimated delivery date is August 14."), i).some((v) => /quotes the carrier estimate 2026-08-14/.test(v)));
  assert.ok(!violations(letter("USPS attempted delivery on August 6 and left a notice with further instructions."), i).some((v) => /carrier estimate/.test(v)));
  // An estimate inside the window is an ordinary fact.
  const inside = decide("Where is my package?", evidence({ at, events: NOTICE, carrierEstimate: "2026-08-09" }), { now: at });
  assert.deepEqual(inside.carrierEstimate, { date: "2026-08-09", afterDeliverBy: false });
  assert.doesNotMatch(inside.alertRu || "", /Перевозчик называет дату/);
  assert.equal(withheldCarrierEstimate({ ...i, decisionPlan: inside, carrierEstimatedDelivery: "2026-08-09" }), null);
  // No estimate from the carrier: said as such, nothing derived.
  const none = decide("Where is my package?", evidence({ at, events: NOTICE }), { now: at });
  assert.equal(none.carrierEstimate, null);
  assert.ok(none.factsRu?.some((f) => /оценка доставки от перевозчика: перевозчик её не дал/.test(f)));
  // Once delivered, an old estimate is irrelevant.
  assert.equal(decide("Thank you!", evidence({ carrierEstimate: "2026-08-14" })).carrierEstimate, null);
});

// ══ Edit 19 — a replacement reported "not received" ══

test("edit 19: a replacement reported as not received goes to the owner, not to A-to-z", () => {
  const e = evidence({ threadMode: "reply", previousBuyerMessages: 1, thread: { photosRequested: false, reviewRequested: false, replacementInThread: true } });
  const p = decide("The replacement never arrived.", e);
  assert.equal(p.pattern, "REPLACEMENT_NOT_RECEIVED_OWNER");
  assert.equal(p.action, "investigate");
  assert.match(p.alertRu || "", /Этикетка замены могла быть куплена вне заказа Amazon/);
  assert.ok(p.unknownRu?.some((u) => /трек-номер и этикетка повторной отправки/.test(u)));
  assert.ok(violations(letter("Please contact Amazon Customer Service and request an A-to-z Guarantee review."), input(p, { customerMessage: "The replacement never arrived." })).some((v) => /decides for the owner/.test(v)));
  // Without a replacement in the thread the same words are the ordinary delivered-not-received case.
  assert.equal(decide("The package never arrived.").pattern, "DELIVERED_NOT_RECEIVED");
});

// ══ Edit 20 — the facts these rules need: known, or said to be unknown ══

test("edit 20: rule facts are printed with their state; facts without a source are named as unknown, never filled in", () => {
  const p = decide(THAWED);
  assert.ok(p.factsRu?.some((f) => /первый скан перевозчика 2026-08-04 17:48 против Ship by 04\.08: в срок/.test(f)));
  assert.ok(p.factsRu?.some((f) => /класс сервиса по названию: ускоренный; обещанный срок сервиса: 2 дн\./.test(f)));
  assert.ok(p.factsRu?.some((f) => /время в пути: около 44 ч; упаковка держит 48 ч/.test(f) && /в пределах/.test(f)));
  assert.ok(p.factsRu?.some((f) => /покупатель явно доволен: нет/.test(f)));
  assert.ok(p.unknownRu?.some((u) => /охлаждённым или замороженным ушёл товар именно в этой отгрузке — источника нет/.test(u)));
  // No label record: the class and the promised days are unknown, and the card says so.
  const bare = decide(THAWED, evidence({ purchasedLabel: null }));
  assert.ok(bare.factsRu?.some((f) => /класс сервиса по названию: не определён; обещанный срок сервиса: неизвестен/.test(f)));
  // The writer is told what nobody records.
  for (const needle of [/per-shipment fact/, /one 2 lb package or two 1 lb packages/, /replacement shipment/, /perishable sticker/]) assert.ok(NOT_COLLECTED.some((n) => needle.test(n.en)), String(needle));
  const snapshot = { collectedAt: new Date(NOW).toISOString(), items: [{ key: "M3" as const, present: true, fact: "Order", factRu: "заказ", tried: [{ source: "SP-API Orders", ok: true }] }] };
  assert.match(factsForPrompt(snapshot), /NOT COLLECTED — unknown for this order, never state or imply them/);
  assert.ok(RULE_FACTS.length >= 8 && RULE_FACTS.every((f) => f.source));
});

// ══ Edit 21 — prompts for the owner, on the card only ══

test("edit 21: a carrier-late Buy Shipping order prompts the owner to open his own claim with Amazon — never SAFE-T, never in the buyer text", () => {
  const p = decide(THAWED, evidence({ deliveredOn: "2026-08-08" }));
  assert.equal(p.pattern, "CARRIER_DELAY_ATOZ");
  const note = p.notesRu?.find((n) => /собственное обращение в Amazon/.test(n)) || "";
  assert.match(note, /не SAFE-T/);
  assert.match(note, /сохраните доказательства/);
  assert.match(note, /Покупателю об этом не пишем/);
  assert.doesNotMatch(p.guidance || "", /our own claim|seller claim/i);
  assert.match(decisionPrompt(p), /NOTES FOR THE OWNER'S BRIEF \(Russian, never in the buyer text\)/);
  // Not prompted when the delay is not provably the carrier's.
  assert.ok(!decide(THAWED, evidence({ pickedUpOn: "2026-08-07", deliveredOn: "2026-08-12" })).notesRu?.some((n) => /собственное обращение/.test(n)));
  // A refund the owner may choose: the "3–5 business days" wording is asked about, not written.
  const cancel = decideFromFacts({ customerMessage: "Please cancel my order", productType: "Frozen", orderTotal: 28, evidence: evidence(), cancelRequest: { kind: "REQUEST", requestedAt: "2026-08-03T10:00:00Z", beforeShipment: true, labelPurchasedAt: "2026-08-03T20:00:00Z", labelSource: "veeqo", source: "amazon-notification", orderTotal: 28 } }, NOW);
  assert.equal(cancel.pattern, "CANCEL_BEFORE_LABEL");
  assert.ok(cancel.notesRu?.some((n) => /3–5 business days, original payment method/.test(n) && /вашего подтверждения нет/.test(n)));
  assert.doesNotMatch(cancel.guidance || "", /3.5 business days/);
});

// ══ Edit 24 — priority as data ══

test("edit 24: Amazon relays and overdue messages carry a priority the queue can sort on", () => {
  const relay = "This is Amazon's Customer Service team. The customer wants to know where the package is.";
  const fresh = new Date(NOW - 2 * 3600_000).toISOString();
  const old = new Date(NOW - 30 * 3600_000).toISOString();
  assert.deepEqual(casePriority(relay, old, NOW), { amazonRelay: true, overdue: true, hoursWaiting: 30, rank: 0, reasonRu: "обращение передано службой поддержки Amazon (ждут ответа за 48 ч); ждёт ответа 30 ч — срок 24 ч прошёл" });
  assert.equal(casePriority("Where is my order?", old, NOW).rank, 1);
  assert.equal(casePriority(relay, fresh, NOW).rank, 2);
  assert.deepEqual(casePriority("Where is my order?", fresh, NOW), { amazonRelay: false, overdue: false, hoursWaiting: 2, rank: 3, reasonRu: null });
  assert.equal(casePriority("Where is my order?", "not a date", NOW).hoursWaiting, null);
  // Every decision carries it — including one that stops for missing facts.
  assert.equal(decide(relay).priority?.amazonRelay, true);
  const stopped = decide("Where is my order?", evidence({ label: { state: "unknown", at: null, checkedAt: new Date(NOW).toISOString(), source: "Veeqo live" } }));
  assert.equal(stopped.pattern, "MISSING_FACTS");
  assert.equal(stopped.priority?.rank, 3);
});

// ══ The five waiting cases, from the rules alone ══

test("waiting case 1: 'only got half of my package' — frozen, UPS Ground Saver handed to USPS, delivered inside the window", () => {
  const events = [pickup(), { date: "2026-08-07", time: "21:00", status: "I", description: "Package transferred to post office", location: "Hebron, KY, US" }, dropoff("2026-08-09", "Delivered, Front Door/Porch")];
  const p = decide("I only got half of my package.", evidence({ events, purchasedLabel: { ...GROUND_SAVER, promisedDate: "2026-08-10" }, orderLines: [{ qty: 1, title: "Frozen Sandwich Variety Pack, 24 Count" }] }));
  assert.equal(p.pattern, "MATRIX_PATTERN"); // Table C, missing item: photos of everything received, no money
  assert.match(p.rule, /T7/);
  assert.ok(p.notesRu?.some((n) => /неускоренным сервисом \(UPS® Ground Saver/.test(n)));
  assert.ok(p.notesRu?.some((n) => /передана почте USPS/.test(n)));
  assert.equal(p.delivery?.lateVsDeliverBy, false);
});

test("waiting case 2: 'package didn't arrive', wants a replacement", () => {
  const message = "Package didn't arrive. Please send a replacement.";
  assert.equal(decide(message).pattern, "DELIVERED_NOT_RECEIVED"); // carrier shows delivered
  const open = Date.parse("2026-08-07T15:00:00Z");
  assert.equal(decide(message, evidence({ deliveredOn: null, at: open }), { now: open }).pattern, "MATRIX_PATTERN"); // in transit, window open: reassure
  assert.equal(decide(message, evidence({ deliveredOn: null })).pattern, "CARRIER_DELAY_ATOZ"); // window closed, handed over on time
  assert.equal(decide(message, evidence({ deliveredOn: null, pickedUpOn: "2026-08-07" })).pattern, "CARRIER_DELAY_OWNER"); // window closed, handed over late
});

test("waiting case 3: a request to cancel and a question about the return policy", () => {
  const noLabel = evidence({ label: { state: "absent", at: null, checkedAt: new Date(NOW).toISOString(), source: "Veeqo live" }, tracking: { live: false, checkedAt: new Date(NOW).toISOString(), source: "carrier API", events: [] }, purchasedLabel: null });
  assert.equal(decide("Please cancel my order.", noLabel).pattern, "CANCEL_MESSAGE_HOLD");
  assert.equal(decide("Please cancel my order.").pattern, "MATRIX_PATTERN"); // asked after the label: already shipped, Table D
  assert.equal(decide("What is your return policy? I would like to return this unopened.").pattern, "FOOD_CHANGE_OF_MIND");
});

test("waiting case 4: a general order inquiry goes to the matrix with the facts", () => {
  const p = decide("Hello, I have a question about my order.");
  assert.equal(p.pattern, "MATRIX_PATTERN");
  assert.equal(p.ready, true);
});

test("waiting case 5: the best-by date passed three days before the message", () => {
  const p = decide("The best by date on the package expired three days ago.");
  assert.equal(p.pattern, "MATRIX_PATTERN");
  assert.match(p.rule, /T8/); // photo of the printed date, then the owner decides
});
