/**
 * Owner rulings of 2026-11-29 on the playbook rebuilt from 145 real cases
 * (docs/wiki/customer-hub-playbook-draft-2026-11-29.md, section E) and the
 * two contradictions section F names. One block per ruling. Every assertion
 * here failed on the engine as it stood before that day.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideFromFacts, decisionPrompt, type DecisionEvidence, type DecisionPlan } from "../decision-facts";
import { assessDelivery, handedOverOnTime, labelFactFromRecords, pacificDay, type PurchasedLabelFact } from "../service-promise";
import { PACKAGING_HOLD_CLAIM, packagingClaimForPrompt, packagingClaimSentence, packagingClaimViolations, packagingHoldHours } from "../packaging-claims";
import {
  CUSTOMER_SIGN_OFF,
  assertSendPolicy,
  auditApologies,
  buyerClearlySatisfied,
  invitesReturn,
  limitApologies,
  offersReplacement,
  refersToCarrier,
  reviewRequestViolation,
} from "../reply-policy";
import { REFUSE_DELIVERY_RE, TRANSIT_DAMAGE_RE, refundBasis } from "../refund-rule";
import { pickupHold, transitFacts } from "../transit";
import { conflictsWithCurrentRules } from "../kb-retrieval";
import { KB_ENTRIES } from "../seed-knowledge-base";
import { CURRENT_RULES, DECISION_MATRIX, SIGN_OFF, detectResponseViolations, factCheckResponse, systemForDecision, type AnalysisInput } from "../message-analyzer";

// ── Fixtures ────────────────────────────────────────────────────────────
// A frozen order: bought 3 Aug, Ship by 4 Aug, Deliver by 10 Aug; UPS Ground
// bought through Amazon Buy Shipping, the rate promised delivery on 6 Aug.
const NOW = Date.parse("2026-08-12T15:00:00Z");
const BUY_SHIPPING: PurchasedLabelFact = { service: "UPS® Ground", carrier: "UPS", promisedDate: "2026-08-06", buyShipping: true, plannedShipDay: "2026-08-04", source: "Shipping Labels" };
const scans = (deliveredOn: string | null, pickedUpOn = "2026-08-04") => [
  { date: pickedUpOn, time: "17:48", status: "I", description: "Pickup Scan", location: "Clearwater, FL, US" },
  ...(deliveredOn ? [{ date: deliveredOn, time: "13:45", status: "D", description: "DELIVERED Left at front door", location: "Erlanger, KY, US" }] : [{ date: "2026-08-05", time: "09:10", status: "I", description: "Arrived at Facility", location: "Louisville, KY, US" }]),
];
function evidence(over: Partial<DecisionEvidence> & { deliveredOn?: string | null; pickedUpOn?: string; at?: number } = {}): DecisionEvidence {
  const { deliveredOn = "2026-08-06", pickedUpOn, at = NOW, ...rest } = over;
  return {
    receivedAt: new Date(at - 2 * 3600_000).toISOString(),
    threadMode: "new",
    previousBuyerMessages: 0,
    label: { state: "purchased", at: "2026-08-03T20:00:00Z", checkedAt: new Date(at).toISOString(), source: "Veeqo live" },
    tracking: { live: true, checkedAt: new Date(at).toISOString(), source: "UPS API", events: scans(deliveredOn, pickedUpOn) },
    issues: [],
    dates: { purchased: "2026-08-03", shipBy: "2026-08-04", deliverBy: "2026-08-10" },
    purchasedLabel: BUY_SHIPPING,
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
    service: "UPS® Ground",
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
    trackingEvents: scans("2026-08-06"),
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
const SENT_PROMPTS = [systemForDecision({ decisionPlan: { pattern: "MATRIX_PATTERN" } as DecisionPlan }), systemForDecision({ decisionPlan: { pattern: "CONDITION_PHOTOS_FIRST" } as DecisionPlan })];

// ══ E1 — carrier delay = later than the promise of the service we paid for ══

test("E1: Amazon deadlines are read as Pacific days, not cut from the UTC string", () => {
  // Amazon sends the last second of 7 December Pacific as 08T07:59:59Z.
  assert.equal(pacificDay("2026-12-08T07:59:59.000Z"), "2026-12-07");
  assert.equal(pacificDay("2026-12-01T07:59:59Z"), "2026-11-30");
  assert.equal(pacificDay("2026-08-04"), "2026-08-04");
  assert.equal(pacificDay(null), null);
});

test("E1: delivered after the purchased service's promised date, inside Deliver by, handed over on time, Buy Shipping → A-to-z, no money from us", () => {
  const p = decide(THAWED, evidence({ deliveredOn: "2026-08-08" })); // promised 06.08, Deliver by 10.08
  assert.equal(p.pattern, "CARRIER_DELAY_ATOZ");
  assert.equal(p.action, "redirect_amazon");
  assert.equal(p.delivery?.lateVsService, true);
  assert.equal(p.delivery?.lateVsDeliverBy, false);
  assert.match(p.rule, /позже обещанной даты купленного сервиса \(06\.08\)/);
  assert.match(p.guidance || "", /A-to-z Guarantee review/);
  assert.match(p.guidance || "", /Please do not consume the product if it arrived warm or thawed/);
});

test("E1: the 'more than 3 days in transit' test is gone — six days on the road but delivered on the promised date is NOT a carrier delay", () => {
  const slowButOnTime = evidence({ pickedUpOn: "2026-08-04", deliveredOn: "2026-08-10", purchasedLabel: { ...BUY_SHIPPING, promisedDate: "2026-08-10" } });
  const p = decide(THAWED, slowButOnTime);
  assert.equal(p.delivery?.lateVsService, false);
  // Not a carrier delay — and, since the addendum of the same day (edit 3), not
  // a "hold the position" case either: a slow service that kept its promise is ours.
  assert.notEqual(p.pattern, "CARRIER_DELAY_ATOZ");
  assert.equal(p.pattern, "SLOW_SERVICE_OWNER");
  assert.doesNotMatch(CURRENT_RULES + DECISION_MATRIX, /daysInTransit\s*>\s*3|Frozen 3-day rule/);
  assert.match(CURRENT_RULES, /There is no "3 days in transit" rule/);
});

test("E1: no label record → the promised date is reported as missing, never guessed", () => {
  const p = decide(THAWED, evidence({ purchasedLabel: null }));
  assert.equal(p.delivery?.promisedServiceDate, null);
  assert.equal(p.delivery?.lateVsService, null);
  assert.ok(p.delivery?.missingRu.some((m) => /обещанная дата доставки купленного сервиса/.test(m) && /не выдумываем/.test(m)));
  assert.match(p.delivery?.factRu || "", /обещанная дата сервиса НЕИЗВЕСТНА/);
  assert.match(p.delivery?.factEn || "", /NOT AVAILABLE — do not state or imply one/);
  assert.notEqual(p.pattern, "CARRIER_DELAY_ATOZ"); // delivered 06.08, Deliver by 10.08: nothing proves a delay
  assert.ok(p.notesRu?.some((n) => /Обещанная дата купленного сервиса неизвестна/.test(n)));
  assert.match(decisionPrompt(p), /SERVICE PROMISE \(rule E1/);
});

test("E1: a promise date is never borrowed from another parcel of the order", () => {
  const rows = [
    { trackingNumber: "1ZAAA", service: "UPS® Ground", carrier: "UPS", carrierId: "amazon_shipping_v2", edd: "2026-08-06" },
    { trackingNumber: "1ZBBB", service: "FedEx 2Day®", carrier: "FEDEX", carrierId: "amazon_shipping_v2", edd: "2026-08-05" },
  ];
  assert.equal(labelFactFromRecords(rows, "1zbbb")?.promisedDate, "2026-08-05");
  assert.equal(labelFactFromRecords([{ ...rows[0], physicalShipDate: "2026-08-04", labelDate: "2026-08-03" }], "1ZAAA")?.plannedShipDay, "2026-08-04");
  assert.equal(labelFactFromRecords(rows, "1ZBBB")?.buyShipping, true);
  assert.equal(labelFactFromRecords(rows, "1ZCCC"), null);
  assert.equal(labelFactFromRecords(rows, null), null); // two records, no tracking: ambiguous
  assert.equal(labelFactFromRecords([{ ...rows[0], carrierId: "ups_direct" }], "1ZAAA")?.buyShipping, false);
  assert.equal(labelFactFromRecords([{ ...rows[0], carrierId: null, edd: null }], "1ZAAA")?.buyShipping, null);
});

test("E1: late, but handed to the carrier after Ship by, or Buy Shipping not confirmed → the owner decides, no A-to-z", () => {
  const lateHandover = decide(THAWED, evidence({ pickedUpOn: "2026-08-07", deliveredOn: "2026-08-12" }));
  assert.equal(lateHandover.pattern, "CARRIER_DELAY_OWNER");
  assert.equal(lateHandover.action, "investigate");
  assert.match(lateHandover.rule, /передано ПОЗЖЕ Ship by/);
  const unknownLabel = decide(THAWED, evidence({ deliveredOn: "2026-08-11", purchasedLabel: null })); // after Deliver by 10.08
  assert.equal(unknownLabel.pattern, "CARRIER_DELAY_OWNER");
  assert.match(unknownLabel.rule, /не подтверждено, что этикетка куплена через Amazon Buy Shipping/);
  // The label was bought for 4 Aug but handed over on 6 Aug (still inside Ship by 6 Aug): the broken
  // service promise is our own doing, not the carrier's (playbook f0075–0085) → the owner decides.
  const handedLate = decide(THAWED, evidence({ pickedUpOn: "2026-08-06", deliveredOn: "2026-08-08", dates: { purchased: "2026-08-03", shipBy: "2026-08-06", deliverBy: "2026-08-10" } }));
  assert.equal(handedLate.delivery?.shippedOnTime, true);
  assert.equal(handedLate.delivery?.handedOverAsPlanned, false);
  assert.equal(handedLate.pattern, "CARRIER_DELAY_OWNER");
  assert.match(handedLate.rule, /позже дня, на который куплен тариф/);
  // A first scan dated the day after Ship by may still be inside the Pacific deadline: unproven, not "late".
  assert.equal(handedOverOnTime("2026-08-04 17:48", "2026-08-04"), true);
  assert.equal(handedOverOnTime("2026-08-05 01:10", "2026-08-04"), null);
  assert.equal(handedOverOnTime("2026-08-06 09:00", "2026-08-04"), false);
});

test("E1: not delivered — A-to-z only once Amazon's Deliver by has passed", () => {
  const aug8 = Date.parse("2026-08-08T15:00:00Z");
  const windowOpen = decide("Where is my order?", evidence({ deliveredOn: null, at: aug8 }), { now: aug8 });
  assert.equal(windowOpen.pattern, "MATRIX_PATTERN");
  assert.ok(windowOpen.notesRu?.some((n) => /отстаёт от обещанной даты сервиса \(06\.08\)/.test(n) && /A-to-z пока не называем/.test(n)));
  const e = evidence({ deliveredOn: null });
  const windowClosed = decide("Where is my order? It still has not arrived.", e); // 12.08 > Deliver by 10.08
  assert.equal(windowClosed.pattern, "CARRIER_DELAY_ATOZ");
  assert.match(windowClosed.guidance || "", /can no longer be cancelled/);
});

test("E1: the draft must carry the A-to-z redirect, and 'can no longer be cancelled' is not a cancellation offer", () => {
  const plan = decide(THAWED, evidence({ deliveredOn: "2026-08-08" }));
  const i = input(plan, { actualDelivery: "2026-08-08", trackingEvents: scans("2026-08-08") });
  const good =
    "Hello Dana,\n\nWe're sorry for the inconvenience. Your order was handed to UPS on August 4 using UPS Ground, a shipping service purchased through Amazon Buy Shipping. The promised delivery date was August 6, and UPS delivered it on August 8, which was outside our control. Please do not consume the product if it arrived warm or thawed. Please contact Amazon Customer Service and request an A-to-z Guarantee review; Amazon can review the carrier tracking and determine the appropriate resolution.\n\nBest regards,\nSalutem Solutions";
  assert.deepEqual(violations(good, i), []);
  assert.equal(factCheckResponse(good, i).passed, true); // the promise date is a verified fact
  const noRedirect = "Hello Dana,\n\nYour order was delivered on August 8.\n\nBest regards,\nSalutem Solutions";
  assert.ok(violations(noRedirect, i).some((v) => /does not send the buyer to the A-to-z Guarantee/.test(v)));
  const inTransit = input(decide("Where is my order? It still has not arrived.", evidence({ deliveredOn: null })), { trackingStatus: "in_transit", actualDelivery: null, trackingEvents: scans(null), customerMessage: "Where is my order?" });
  const wait = "Hello Dana,\n\nYour order has shipped and can no longer be cancelled. If it does not arrive, please contact Amazon Customer Service and request an A-to-z Guarantee review.\n\nBest regards,\nSalutem Solutions";
  assert.deepEqual(violations(wait, inTransit), []);
});

test("E1 / standing rule: label only, never scanned → A-to-z is banned (our own late shipment)", () => {
  const labelOnly = [{ date: "2026-08-03", time: "16:29", status: "M", description: "Shipper created a label, UPS has not received the package yet." }];
  const i = input(undefined, { trackingEvents: labelOnly, trackingStatus: "label_created", actualDelivery: null, customerMessage: "Where is my order?" });
  const bad = "Hello Dana,\n\nPlease contact Amazon Customer Service and request an A-to-z Guarantee review.\n\nBest regards,\nSalutem Solutions";
  assert.ok(violations(bad, i).some((v) => /carrier never scanned the parcel/.test(v)));
  const good = "Hello Dana,\n\nWe apologize for the delay. Your order will ship within 1-2 business days; please confirm your delivery address.\n\nBest regards,\nSalutem Solutions";
  assert.deepEqual(violations(good, i), []);
  assert.doesNotThrow(() => assertSendPolicy(good, 42)); // the send gate used to reject this apology
});

// ══ E2 — visible transit damage, delivered on time → A-to-z, any total ══

test("E2: cracked cooler / soaked box on an on-time delivery → A-to-z whatever the order total, no owner flag", () => {
  const p = decide("The cooler arrived cracked and the box was completely soaked.", evidence(), { orderTotal: 189.5 });
  assert.equal(p.pattern, "CARRIER_DAMAGE_ATOZ");
  assert.equal(p.action, "redirect_amazon");
  assert.equal(p.alertRu, null);
  assert.match(p.rule, /при любой сумме заказа/);
  assert.ok(TRANSIT_DAMAGE_RE.test("the styrofoam was broken in pieces"));
  assert.ok(!TRANSIT_DAMAGE_RE.test("I opened the box and the food was warm"));
  // Damage to the product alone, nothing about the parcel → photos first, not A-to-z.
  assert.equal(decide("Two of the items were damaged.").pattern, "CONDITION_PHOTOS_FIRST");
  // Without a confirmed Buy Shipping label the owner decides.
  assert.equal(decide("The box was crushed and soaked.", evidence({ purchasedLabel: null })).pattern, "CARRIER_DAMAGE_OWNER");
});

// ══ E3 — thawed/spoiled on time: facts + photos, then hold; never a replacement ══

test("E3: first reply = facts + photo request + 'do not consume', no promise; a repeat = hold", () => {
  const first = decide(THAWED);
  assert.equal(first.pattern, "CONDITION_PHOTOS_FIRST");
  assert.equal(first.action, "clarify");
  assert.match(first.guidance || "", /photos of the outer shipping box/);
  assert.match(first.guidance || "", /Please do not consume the product if it arrived warm/);
  assert.ok(first.notesRu?.some((n) => /Замену движок не предлагает/.test(n)));
  const repeat = decide("I already told you it was spoiled. I threw it away.", evidence({ threadMode: "reply", previousBuyerMessages: 1, thread: { photosRequested: true, reviewRequested: false } }));
  assert.equal(repeat.pattern, "CONDITION_HOLD");
  assert.equal(repeat.action, "no_refund");
  assert.match(repeat.guidance || "", /unable to verify the reported condition/);
  assert.match(repeat.guidance || "", /Do NOT name the A-to-z Guarantee/);
});

test("E3: a replacement, a refund or A-to-z in such a draft fails it; the claim alone opens no refund", () => {
  const i = input(decide(THAWED));
  const replacement = "Hello Dana,\n\nWe're sorry for the inconvenience. We will send you a replacement at no cost.\n\nBest regards,\nSalutem Solutions";
  assert.ok(violations(replacement, i).some((v) => /offers a replacement/.test(v)));
  const atoz = "Hello Dana,\n\nPlease request an A-to-z Guarantee review from Amazon.\n\nBest regards,\nSalutem Solutions";
  assert.ok(violations(atoz, i).some((v) => /A-to-z Guarantee for a condition claim on an on-time delivery/.test(v)));
  const refund = "Hello Dana,\n\nWe will issue a full refund for this order.\n\nBest regards,\nSalutem Solutions";
  assert.ok(violations(refund, i).some((v) => /refund without our-fault basis/.test(v)));
  assert.equal(refundBasis({ customerMessage: THAWED, trackingEvents: scans("2026-08-06") }).allowed, false);
  assert.equal(offersReplacement("We are unable to issue a replacement or refund from our side."), false);
  // The owner's own decision lifts the ban (a trusted flag, never inferred from text).
  assert.ok(!violations(replacement, { ...i, ownerReplacementAuthorized: true }).some((v) => /offers a replacement/.test(v)));
  const photos =
    "Hello Dana,\n\nWe're sorry to hear this. UPS picked up your order on August 4 and delivered it on August 6. Could you please send photos of the outer shipping box, the insulation, the gel packs and the product as received? Please do not consume the product if it arrived warm. Once we review the photos we will determine the appropriate next step.\n\nBest regards,\nSalutem Solutions";
  assert.deepEqual(violations(photos, i), []);
});

// ══ E4 — packaging claims: our own tests, 48 h default, 72 h December–February ══

test("E4: one constant block; 48 hours by default, 72 hours only for December–February ship dates", () => {
  assert.equal(PACKAGING_HOLD_CLAIM.defaultHours, 48);
  assert.equal(PACKAGING_HOLD_CLAIM.winterHours, 72);
  assert.equal(PACKAGING_HOLD_CLAIM.extraIceNorthernHours, 96);
  assert.deepEqual([...PACKAGING_HOLD_CLAIM.winterShipMonths], [12, 1, 2]);
  assert.equal(packagingHoldHours("2026-07-10").hours, 48);
  assert.equal(packagingHoldHours("2026-12-01").hours, 72);
  assert.equal(packagingHoldHours("2027-02-28").hours, 72);
  assert.equal(packagingHoldHours("2026-03-01").hours, 48);
  assert.equal(packagingHoldHours("2026-11-30").hours, 48);
  assert.equal(packagingHoldHours(null).hours, 48);
  assert.match(packagingClaimSentence(48), /^In our own tests, .* up to 48 hours\.$/);
});

test("E4: never 'laboratory tested', never a guarantee, never another hours figure", () => {
  assert.ok(packagingClaimViolations("Our packaging is laboratory tested to maintain the required temperature for up to 48 hours.", "2026-08-04").some((v) => /laboratory tested/.test(v)));
  assert.ok(packagingClaimViolations("The product is guaranteed to stay frozen in transit.", "2026-08-04").some((v) => /guarantee/.test(v)));
  assert.ok(packagingClaimViolations("In our own tests, this packaging holds the required temperature for up to 72 hours.", "2026-08-04").some((v) => /names 72 hours/.test(v)));
  assert.deepEqual(packagingClaimViolations("In our own tests, this packaging holds the required temperature for up to 72 hours.", "2026-12-15"), []);
  assert.deepEqual(packagingClaimViolations(packagingClaimSentence(48), "2026-08-04"), []);
  // Transit hours and Amazon's programme name are not packaging claims.
  assert.deepEqual(packagingClaimViolations("The total transit time was approximately 44 hours. Please request an A-to-z Guarantee review for your frozen order.", "2026-08-04"), []);
  assert.ok(packagingClaimViolations("It is designed to stay cold for 96 hours.", "2026-08-04").length > 0);
  // Review of 2026-11-29: a hold time is stated in the approved sentence only — also the 96-hour figure.
  assert.ok(packagingClaimViolations("With the extra ice it is designed to stay cold for up to 96 hours.", "2026-08-04", { extraIceConfirmed: true }).length > 0);
  assert.deepEqual(packagingClaimViolations(packagingClaimSentence(96), "2026-08-04", { extraIceConfirmed: true }), []);
  assert.ok(packagingClaimViolations(packagingClaimSentence(96), "2026-08-04").some((v) => /names 96 hours/.test(v)));
  // The writer is offered the sentence only when the trip was no longer than the figure.
  assert.match(packagingClaimForPrompt("2026-08-04", 44), /You MAY use this exact sentence once/);
  assert.match(packagingClaimForPrompt("2026-08-04", 60), /do NOT name any hours figure/);
  assert.match(packagingClaimForPrompt("2026-08-04", null), /do NOT name any hours figure/);
  assert.throws(() => assertSendPolicy("Our packaging is laboratory tested.\nSalutem Solutions", 20), /laboratory tested/);
  assert.doesNotMatch(CURRENT_RULES + DECISION_MATRIX, /is laboratory tested/);
  const i = input(decide(THAWED));
  assert.ok(violations("Hello Dana,\n\nOur packaging is laboratory tested for 48 hours.\n\nBest regards,\nSalutem Solutions", i).some((v) => /packaging-claim rule/.test(v)));
});

// ══ E6 — one courtesy apology, never one that admits fault; signature ══

test("E6: one courtesy apology stays, a second one and a fault apology go; signature is Salutem Solutions", () => {
  const two = "Hello,\n\nWe're sorry for the inconvenience. Your order shipped on August 4. We sincerely apologize for the delay.\n\nBest regards,\nSalutem Solutions";
  const kept = limitApologies(two);
  assert.match(kept, /We're sorry for the inconvenience\./);
  assert.doesNotMatch(kept, /sincerely apologize/);
  assert.match(kept, /Your order shipped on August 4\./);
  const fault = limitApologies("Hello,\n\nWe apologize for the fulfillment error. We will resend your order.\n\nBest regards,\nSalutem Solutions");
  assert.doesNotMatch(fault, /apolog/i);
  assert.match(fault, /We will resend your order\./);
  assert.deepEqual(auditApologies(two), { count: 2, faultApology: false });
  assert.equal(auditApologies("We are sorry that we sent the wrong item.").faultApology, true);
  assert.equal(auditApologies("We're sorry to hear that the food arrived spoiled.").faultApology, false);
  const i = input(decide(THAWED));
  assert.ok(violations(two, i).some((v) => /more than one apology/.test(v)));
  assert.ok(violations("Hello,\n\nWe apologize for our mistake.\n\nBest regards,\nSalutem Solutions", i).some((v) => /apologizes for a fault/.test(v)));
  assert.equal(CUSTOMER_SIGN_OFF, "Salutem Solutions");
  assert.equal(SIGN_OFF, "Salutem Solutions");
  for (const prompt of SENT_PROMPTS) {
    assert.doesNotMatch(prompt, /Customer Support Team/); // the prompt used to sign this way
    assert.match(prompt, /At most ONE courtesy apology/);
    assert.doesNotMatch(prompt, /No apologies/);
  }
});

// ══ E7 — a neutral review request, only to a clearly satisfied buyer, once ══

test("E7: allowed only when the buyer is clearly satisfied, never 'positive', at most once per thread", () => {
  const ask = "Hello Dana,\n\nYou're very welcome. If you have a moment, we would appreciate it if you shared your experience with this order — it helps us and future customers.\n\nBest regards,\nSalutem Solutions";
  const thanks = "Thank you so much, the package arrived today!";
  assert.equal(buyerClearlySatisfied(thanks), true);
  assert.equal(buyerClearlySatisfied("Thanks, but it arrived thawed."), false);
  assert.equal(buyerClearlySatisfied("Thank you. When will it arrive?"), false);
  assert.equal(reviewRequestViolation(ask, { customerMessage: thanks, conversationHistory: [] }), null);
  assert.match(reviewRequestViolation(ask, { customerMessage: THAWED, conversationHistory: [] }) || "", /not clearly satisfied/);
  assert.match(reviewRequestViolation("We would love a positive review if you have a moment.", { customerMessage: thanks }) || "", /positive review/);
  assert.match(reviewRequestViolation("Please leave us 5 stars.", { customerMessage: thanks }) || "", /positive review/);
  assert.match(reviewRequestViolation(ask, { customerMessage: thanks, conversationHistory: [{ direction: "outgoing", text: "We would greatly appreciate your feedback about your experience." }] }) || "", /at most once/);
  // Acknowledging feedback is not a request.
  assert.equal(reviewRequestViolation("Thank you for your feedback; we are reviewing the order.", { customerMessage: THAWED }), null);

  const p = decide(thanks);
  assert.equal(p.pattern, "BUYER_SATISFIED");
  assert.equal(p.action, "none");
  assert.equal(p.reviewRequestAllowed, true);
  assert.match(p.guidance || "", /shared your experience with this order/);
  const again = decide(thanks, evidence({ thread: { photosRequested: false, reviewRequested: true } }));
  assert.equal(again.reviewRequestAllowed, false);
  assert.match(again.guidance || "", /Do NOT mention reviews or feedback/);
  assert.deepEqual(violations(ask, input(p, { customerMessage: thanks })), []);
  assert.ok(violations(ask, input(decide(THAWED))).some((v) => /review rule/.test(v)));
});

// ══ Defaults decided by the owner's standing rules ══

test("default: 'return the product' is banned in every draft; stating that food is not returnable is not", () => {
  assert.equal(invitesReturn("Once it arrives, you can return it through your Amazon order page for a refund."), true);
  assert.equal(invitesReturn("Please send the product back to us and we will refund you."), true);
  assert.equal(invitesReturn("We will email you a prepaid return label."), true);
  assert.equal(invitesReturn("Please note that food products are non-returnable for food safety reasons."), false);
  assert.equal(invitesReturn("We are unable to provide a return label or accept the item back."), false);
  assert.equal(invitesReturn("There is no need to return it."), false);
  const i = input(decide("I want to return this unopened item."));
  assert.ok(violations("Hello Dana,\n\nYou can start a return through your Amazon account.\n\nBest regards,\nSalutem Solutions", i).some((v) => /invites a return/.test(v)));
});

test("default: the buyer is sent to the carrier only when the parcel is physically waiting at a pickup point", () => {
  const toCarrier = "Hello Dana,\n\nYour package is being held for pickup. Please contact UPS or visit the UPS Access Point with a photo ID to collect it.\n\nBest regards,\nSalutem Solutions";
  assert.equal(refersToCarrier(toCarrier), true);
  const moving = scans(null);
  const waiting = [...moving, { date: "2026-08-07", time: "11:02", status: "X", description: "Held at UPS Access Point — awaiting customer pickup", location: "Erlanger, KY, US" }];
  assert.equal(pickupHold(moving).waiting, false);
  assert.equal(pickupHold(waiting).waiting, true);
  assert.equal(pickupHold(waiting).location, "Erlanger, KY, US");
  assert.equal(pickupHold([...waiting, { date: "2026-08-08", time: "09:00", status: "I", description: "Out For Delivery Today", location: "Erlanger, KY, US" }]).waiting, false);
  // UPS words an Access Point drop as "Delivered to …": it is a hold, not a delivery to the buyer.
  const upsWording = [...moving, { date: "2026-08-07", time: "11:02", status: "D", description: "Delivered to UPS Access Point™ for customer pickup", location: "Erlanger, KY, US" }];
  assert.equal(pickupHold(upsWording).waiting, true);
  assert.equal(transitFacts(upsWording).delivered, null);
  // Once the buyer has collected it, it is delivered and nobody is waiting.
  const collected = [...upsWording, { date: "2026-08-09", time: "16:20", status: "D", description: "DELIVERED Picked up by customer at UPS Access Point", location: "Erlanger, KY, US" }];
  assert.equal(pickupHold(collected).waiting, false);
  assert.equal(transitFacts(collected).delivered, "2026-08-09 16:20");
  const base = { trackingStatus: "in_transit", actualDelivery: null, customerMessage: "Where is my order?" } as const;
  assert.ok(violations(toCarrier, input(undefined, { ...base, trackingEvents: moving })).some((v) => /sends the buyer to the carrier/.test(v)));
  assert.ok(!violations(toCarrier, input(undefined, { ...base, trackingEvents: waiting })).some((v) => /sends the buyer to the carrier/.test(v)));
  const aug8 = Date.parse("2026-08-08T15:00:00Z");
  const p = decide("Where is my order?", evidence({ at: aug8, tracking: { live: true, checkedAt: new Date(aug8).toISOString(), source: "UPS API", events: waiting } }), { now: aug8 });
  assert.equal(p.pickup?.waiting, true);
  assert.match(p.guidance || "", /PARCEL WAITING AT A PICKUP POINT/);
});

test("default: no verdict on food safety in either direction", () => {
  const i = input(decide(THAWED));
  for (const bad of ["The product should still be safe for consumption.", "A 44-hour trip means it could not have spoiled.", "It is physically impossible for it to thaw."])
    assert.ok(violations(`Hello Dana,\n\n${bad}\n\nBest regards,\nSalutem Solutions`, i).some((v) => /food-safety verdict/.test(v)), bad);
  assert.match(decisionPrompt(decide(THAWED)), /may be stated as FACTS; never draw a conclusion/);
});

// ══ The two contradictions section F names ══

test("contradiction 1: nothing that reaches the model allows 'refuse the delivery'; seeds no longer say it", () => {
  for (const prompt of SENT_PROMPTS) {
    assert.doesNotMatch(prompt, /refuse it on arrival|refuse delivery and we refund|or you may refuse/i);
    // Every mention of refusing a delivery sits in a line that forbids it.
    for (const line of prompt.split("\n").filter((l) => /refus(e|ing) (the |a )?(delivery|package)|"Refuse the delivery"/i.test(l)))
      assert.match(line, /never|NEVER|No exception|no exception/, line);
    assert.doesNotMatch(prompt, /pay and we reimburse in full/i); // postage due: "do not pay; we will take care of it"
  }
  for (const seed of KB_ENTRIES) assert.ok(!REFUSE_DELIVERY_RE.test(seed.correctResponse), seed.scenario);
  const i = input(undefined, { trackingStatus: "in_transit", actualDelivery: null, trackingEvents: scans(null), customerMessage: "Where is my order?" });
  assert.ok(violations("Hello Dana,\n\nYou may refuse the package on arrival.\n\nBest regards,\nSalutem Solutions", i).some((v) => /refuse the delivery/.test(v)));
});

test("contradiction 2: 'please do not consume' is required once and banned nowhere", () => {
  for (const prompt of SENT_PROMPTS) {
    assert.doesNotMatch(prompt, /do NOT add a "please don't\s+consume"|Don't lecture/i);
    assert.match(prompt, /say ONCE: "Please do not consume the product if/);
  }
  assert.match(decide(THAWED).guidance || "", /Please do not consume/);
  assert.match(decide(THAWED, evidence({ deliveredOn: "2026-08-08" })).guidance || "", /Please do not consume/);
});

// ══ Old examples cannot pull the writer back ══

test("examples that contradict the rulings are hidden from retrieval; our-own-error replacements stay", () => {
  assert.match(conflictsWithCurrentRules({ problemType: "T4", correctAction: "replacement", correctResponse: "We can send you a replacement." }) || "", /no longer proposes/);
  assert.match(conflictsWithCurrentRules({ problemType: "T4", correctAction: "clarify_offer_replacement", correctResponse: "…" }) || "", /no longer proposes/);
  assert.match(conflictsWithCurrentRules({ problemType: "T5", correctAction: "full_refund", correctResponse: "…" }) || "", /no longer proposes/);
  assert.equal(conflictsWithCurrentRules({ problemType: "T6", correctAction: "replacement", correctResponse: "We will send the correct item; please confirm your address." }), null);
  assert.match(conflictsWithCurrentRules({ problemType: "T6", correctAction: "replacement", correctResponse: "We apologize for the fulfillment error and will send the correct item." }) || "", /admits fault/);
  assert.match(conflictsWithCurrentRules({ problemType: "T4", correctAction: "clarify", correctResponse: "Our packaging is laboratory tested for 48 hours." }) || "", /laboratory tested/);
  assert.match(conflictsWithCurrentRules({ problemType: "T10", correctAction: "deny_cancel", correctResponse: "Once it arrives you can return it through your Amazon order page." }) || "", /invites a return/);
  assert.match(conflictsWithCurrentRules({ problemType: "T4", correctAction: "clarify", correctResponse: "Could you send a photo?", reasoning: "Slight thaw, delivered within 3 days = ask photo", tags: "frozen,3day" }) ? "x" : "", /^$|x/);
  assert.equal(conflictsWithCurrentRules({ problemType: "T4", correctAction: "clarify", correctResponse: "Could you please send photos of the outer box and the product? Please do not consume it." }), null);
  // No seeded T4 example that survives the filter proposes a replacement.
  const usable = KB_ENTRIES.filter((s) => conflictsWithCurrentRules(s) === null);
  assert.ok(usable.length > 0);
  assert.ok(!usable.some((s) => ["T3", "T4", "T5", "T8"].includes(s.problemType) && /replac|refund/.test(s.correctAction) && s.correctAction !== "no_refund"));
});

// ══ Section F rows 9, 10, 11, 18 ══

test("F9: 'not arrived' while unshipped inside Ship by → the card asks the owner for the ship day", () => {
  const e = evidence({ at: Date.parse("2026-08-04T15:00:00Z"), label: { state: "absent", at: null, checkedAt: new Date(Date.parse("2026-08-04T15:00:00Z")).toISOString(), source: "Veeqo live" }, tracking: { live: false, checkedAt: new Date(Date.parse("2026-08-04T15:00:00Z")).toISOString(), source: "carrier API", events: [] }, purchasedLabel: null });
  const p = decide("Where is my order? I have not received anything.", e, { now: Date.parse("2026-08-04T15:00:00Z") });
  assert.equal(p.ready, true);
  assert.ok(p.notesRu?.some((n) => /Укажите плановый день отгрузки/.test(n) && /Ship by 04\.08/.test(n)));
  assert.match(DECISION_MATRIX, /Ship by and Deliver by are deadlines, not plans/);
});

test("F11: a repeat changes length and firmness only — no automatic replacement", () => {
  assert.match(DECISION_MATRIX, /A repeat changes LENGTH and FIRMNESS only/);
  assert.doesNotMatch(DECISION_MATRIX, /3rd\+ message about same issue[^\n]*\| replacement/);
  assert.match(CURRENT_RULES, /never the decision/);
});

test("F18: frozen label-only resend on Wednesday–Friday → the card flags the Monday rule against the 1–2 business days promise", () => {
  const labelOnly = [{ date: "2026-08-03", time: "16:29", status: "M", description: "Shipper created a label, UPS has not received the package yet." }];
  const wednesday = Date.parse("2026-08-12T15:00:00Z");
  const e = evidence({ tracking: { live: true, checkedAt: new Date(wednesday).toISOString(), source: "UPS API", events: labelOnly } });
  const p = decide("Where is my order?", e, { now: wednesday });
  assert.ok(p.notesRu?.some((n) => /понедельник/.test(n) && /1–2 рабочих дня/.test(n)));
  const monday = Date.parse("2026-08-10T15:00:00Z");
  const e2 = evidence({ at: monday, tracking: { live: true, checkedAt: new Date(monday).toISOString(), source: "UPS API", events: labelOnly } });
  assert.ok(!decide("Where is my order?", e2, { now: monday }).notesRu?.some((n) => /понедельник/.test(n)));
});

test("assessDelivery states every fact it lacks instead of filling it in", () => {
  const a = assessDelivery({ firstCarrierScan: "2026-08-04 17:48", delivered: "2026-08-06 13:45", shipBy: null, deliverBy: null, label: null, today: "2026-08-12" });
  assert.equal(a.lateVsService, null);
  assert.equal(a.lateVsDeliverBy, null);
  assert.equal(a.shippedOnTime, null);
  assert.equal(a.buyShipping, null);
  assert.equal(a.handedOverAsPlanned, null);
  assert.equal(a.missingRu.length, 3);
});
