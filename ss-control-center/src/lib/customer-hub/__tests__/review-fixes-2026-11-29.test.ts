/**
 * Third pass of 2026-11-29: the 19 defects an independent review found in the
 * decision engine after commit e2adc7f10. One test per finding, each built on
 * the reviewer's own scenario; every one of them failed on the engine as it
 * stood before this pass. Two more at the end: the FULL photos-first template
 * (the earlier test skipped the sentence its own engine rejected) and the path
 * "a draft fails a hard check → the owner's card names the rule".
 *
 * No model call and no database: decisions, text checks and the card text are
 * pure functions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decideFromFacts, type DecisionEvidence, type DecisionPattern, type DecisionPlan } from "../decision-facts";
import { assessDelivery, handedOverOnPlannedDay, handedOverOnTime, type PurchasedLabelFact } from "../service-promise";
import { packagingClaimSentence, packagingClaimViolations } from "../packaging-claims";
import {
  READY_SENTENCES,
  admitsFault,
  auditApologies,
  buyerClearlySatisfied,
  buyerConfirmedResolution,
  claimsShippedOnTime,
  invitesReturn,
  limitApologies,
  offersReplacement,
  refersToCarrier,
  reviewRequestViolation,
  roleDates,
  statedDates,
} from "../reply-policy";
import { ATOZ_REDIRECT_RE, REFUND_REFUSAL_RE, REFUSE_DELIVERY_RE, TRANSIT_DAMAGE_RE, hintsRefundReason, offersRefund, recommendsAtozReview } from "../refund-rule";
import { pickupHold, pickupPointState, transitFacts, type TransitEvent } from "../transit";
import { canonicalExampleAction, exampleConflictsWithDecision } from "../kb-retrieval";
import { renderCardText } from "../card-format";
import { parseFedexTrackingPayload } from "../../carriers/fedex-tracking";
import {
  CURRENT_RULES,
  DECISION_MATRIX,
  detectResponseViolations,
  draftFailureBriefRu,
  factCheckResponse,
  finalizeDraft,
  scrubBuyerReply,
  violationRu,
  type AnalysisInput,
  type AnalysisResult,
} from "../message-analyzer";

// ── Fixtures ────────────────────────────────────────────────────────────
// A frozen order: bought 3 Aug, Ship by 4 Aug, Deliver by 10 Aug; UPS Ground
// through Amazon Buy Shipping, bought for 4 Aug, promised for 6 Aug.
const NOW = Date.parse("2026-08-12T15:00:00Z");
const LABEL: PurchasedLabelFact = { service: "UPS® Ground", carrier: "UPS", promisedDate: "2026-08-06", buyShipping: true, plannedShipDay: "2026-08-04", source: "Shipping Labels" };
const pickup = (on = "2026-08-04", time: string | null = "17:48"): TransitEvent => ({ date: on, time, status: "I", description: "Pickup Scan", location: "Clearwater, FL, US" });
const dropoff = (on: string, time: string | null = "13:45", description = "DELIVERED Left at front door"): TransitEvent => ({ date: on, time, status: "D", description, location: "Erlanger, KY, US" });
const LABEL_ONLY: TransitEvent[] = [{ date: "2026-08-03", time: "16:29", status: "M", description: "Shipper created a label, UPS has not received the package yet." }];
type Over = Partial<DecisionEvidence> & { events?: TransitEvent[]; at?: number };
function evidence(over: Over = {}): DecisionEvidence {
  const { events = [pickup(), dropoff("2026-08-06")], at = NOW, ...rest } = over;
  return {
    receivedAt: new Date(at - 2 * 3600_000).toISOString(),
    threadMode: "new",
    previousBuyerMessages: 0,
    label: { state: "purchased", at: "2026-08-03T20:00:00Z", checkedAt: new Date(at).toISOString(), source: "Veeqo live" },
    tracking: { live: true, checkedAt: new Date(at).toISOString(), source: "UPS API", events },
    issues: [],
    dates: { purchased: "2026-08-03", shipBy: "2026-08-04", deliverBy: "2026-08-10" },
    purchasedLabel: LABEL,
    thread: { photosRequested: false, reviewRequested: false },
    ...rest,
  };
}
type Extra = { orderTotal?: number | null; productType?: string | null; now?: number; cancelRequest?: Parameters<typeof decideFromFacts>[0]["cancelRequest"] };
const decide = (customerMessage: string, e = evidence(), extra: Extra = {}): DecisionPlan =>
  decideFromFacts(
    { customerMessage, productType: extra.productType === undefined ? "Frozen" : extra.productType, orderTotal: extra.orderTotal === undefined ? 42 : extra.orderTotal, evidence: e, cancelRequest: extra.cancelRequest },
    extra.now ?? NOW
  );

const THAWED = "Everything arrived completely thawed and warm.";

function input(plan: DecisionPlan | undefined, e: DecisionEvidence = evidence(), over: Partial<AnalysisInput> = {}): AnalysisInput {
  const tf = transitFacts(e.tracking.events);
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
    trackingStatus: tf.delivered ? "delivered" : tf.firstCarrierScan ? "in_transit" : "label_created",
    shipDate: tf.firstCarrierScan?.slice(0, 10) ?? null,
    promisedEdd: e.dates?.deliverBy ?? null,
    actualDelivery: tf.delivered?.slice(0, 10) ?? null,
    daysInTransit: tf.daysInTransit,
    daysLate: 0,
    requestedShippingService: null,
    actualShippingService: null,
    shippingMismatch: false,
    carrierEstimatedDelivery: null,
    trackingEvents: e.tracking.events as AnalysisInput["trackingEvents"],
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
const has = (list: string[], re: RegExp) => list.some((v) => re.test(v));
const parsed = (text: string, action: string, i: AnalysisInput): AnalysisResult => ({
  problemType: "T4",
  problemTypeName: "Condition",
  riskLevel: "MEDIUM",
  action,
  secondaryAction: null,
  whoShouldPay: "none",
  internalAction: "none",
  foodSafetyRisk: false,
  atozRisk: "low",
  suggestedResponse: text,
  reasoning: "",
  factCheck: factCheckResponse(text, i),
  supplierReorderNote: null,
});
const ATOZ = "Please contact Amazon Customer Service and request an A-to-z Guarantee review; Amazon can review the carrier tracking and determine the appropriate resolution.";

// ══ The branch order, as one table ══════════════════════════════════════
// Each row is one message on one set of facts and the ONE pattern it must
// select. Rows 1–8 are the reviewer's findings; the rest pin the neighbours so
// a later reordering cannot move them silently.

const LATE_BOTH = () => evidence({ events: [pickup("2026-08-07"), dropoff("2026-08-12")] }); // handed over after Ship by, delivered after everything
const LATE_CARRIER = () => evidence({ events: [pickup(), dropoff("2026-08-08")] }); // on-time hand-over, delivered after the promise
const FRESHPET = [{ qty: 2, title: "Freshpet Select Small Dog Bite Sized Chicken Recipe, 1 lb" }];
const BRANCH_TABLE: Array<{ name: string; message: string; e: () => DecisionEvidence; extra?: Extra; want: DecisionPattern }> = [
  {
    name: "F1 rate bought for the 4th, accepted on the 7th inside Ship by, delivered after Deliver by",
    message: "It arrived late.",
    e: () => evidence({ events: [pickup("2026-08-07"), dropoff("2026-08-11")], dates: { purchased: "2026-08-03", shipBy: "2026-08-07", deliverBy: "2026-08-10" }, purchasedLabel: { ...LABEL, promisedDate: "2026-08-09" } }),
    extra: { productType: "Dry" },
    want: "CARRIER_DELAY_OWNER",
  },
  { name: "F2a wrong item + late delivery", message: "I got the wrong item. Please refund", e: LATE_CARRIER, want: "MIXED_COMPLAINT_OWNER" },
  { name: "rejected flavor substitution with late delivery", message: "I ordered blackberry. Received grape. The grape is an unacceptable replacement for the blackberry.", e: LATE_CARRIER, want: "MIXED_COMPLAINT_OWNER" },
  { name: "F2b damage inside intact packaging + late delivery", message: "The cooler was intact. The product was crushed", e: LATE_CARRIER, want: "MIXED_COMPLAINT_OWNER" },
  { name: "F2c threat + late delivery", message: "It arrived late. I will dispute the charge", e: LATE_CARRIER, want: "MIXED_COMPLAINT_OWNER" },
  { name: "F3 not received, late hand-over AND late delivery", message: "I did not receive my order", e: LATE_BOTH, want: "CARRIER_DELAY_OWNER" },
  { name: "F3 ordinary: not received, delivered within the promise", message: "I did not receive my order", e: () => evidence(), want: "DELIVERED_NOT_RECEIVED" },
  { name: "F3 not received, delivered late by the carrier alone", message: "I did not receive my order", e: LATE_CARRIER, want: "CARRIER_DELAY_ATOZ" },
  { name: "F4 product broken inside the box", message: "The product inside the box was broken", e: () => evidence(), want: "CONDITION_PHOTOS_FIRST" },
  {
    name: "F5 frozen thawed, 74 h, service promised and delivered the 11th, Deliver by the 10th",
    message: THAWED,
    e: () => evidence({ events: [pickup("2026-08-08", "12:00"), dropoff("2026-08-11", "14:00")], dates: { purchased: "2026-08-07", shipBy: "2026-08-08", deliverBy: "2026-08-10" }, purchasedLabel: { ...LABEL, promisedDate: "2026-08-11", plannedShipDay: "2026-08-08" } }),
    want: "SLOW_SERVICE_OWNER",
  },
  { name: "F6a label bought, no first scan, cancel asked", message: "Please cancel my order", e: () => evidence({ events: LABEL_ONLY }), want: "CANCEL_LABEL_HOLD" },
  {
    name: "F7 cooler cracked, on-time hand-over, Buy Shipping, promised date unknown",
    message: "The cooler arrived cracked",
    e: () => evidence({ purchasedLabel: { ...LABEL, promisedDate: null } }),
    want: "CARRIER_DAMAGE_ATOZ",
  },
  { name: "F8 two 1 lb ordered, buyer holds a pack marked 1 lb", message: "I received one pack. It is marked 1 lb", e: () => evidence({ orderLines: FRESHPET }), extra: { productType: "Dry" }, want: "PACK_SIZE_PHOTO" },
  // Neighbours.
  { name: "carrier delay, everything proven", message: "It arrived late.", e: LATE_CARRIER, extra: { productType: "Dry" }, want: "CARRIER_DELAY_ATOZ" },
  { name: "visible damage of the outer packaging", message: "The cooler arrived cracked and the box was completely soaked.", e: () => evidence(), want: "CARRIER_DAMAGE_ATOZ" },
  { name: "visible damage + wrong item", message: "The box was crushed and you sent the wrong item.", e: () => evidence(), want: "MIXED_COMPLAINT_OWNER" },
  { name: "pack size, buyer names no size", message: "I only received one bag, I ordered two.", e: () => evidence({ orderLines: FRESHPET }), extra: { productType: "Dry" }, want: "PACK_SIZE_RULE" },
  { name: "pack size, the 1 lb is what was ORDERED", message: "I ordered two 1 lb bags and received only one.", e: () => evidence({ orderLines: FRESHPET }), extra: { productType: "Dry" }, want: "PACK_SIZE_RULE" },
  { name: "thawed inside the hold time and the promise", message: THAWED, e: () => evidence(), want: "CONDITION_PHOTOS_FIRST" },
  { name: "wrong item, delivered on time", message: "I got the wrong item.", e: () => evidence(), want: "MATRIX_PATTERN" },
  { name: "cancel asked after the carrier took the parcel", message: "Please cancel my order", e: () => evidence(), want: "MATRIX_PATTERN" },
];

test("branch order: one pattern per case — the reviewer's scenarios and their neighbours", () => {
  for (const row of BRANCH_TABLE) assert.equal(decide(row.message, row.e(), row.extra).pattern, row.want, row.name);
});

// ══ Decisions ═══════════════════════════════════════════════════════════

test("finding 1: a delivery after Deliver by is the carrier's only if the parcel was handed over on the day the rate was bought for", () => {
  const e = BRANCH_TABLE[0].e();
  const p = decide("It arrived late.", e, { productType: "Dry" });
  assert.equal(p.delivery?.shippedOnTime, true); // inside Ship by
  assert.equal(p.delivery?.serviceFitsWindow, true); // the service could have met Deliver by
  assert.equal(p.delivery?.handedOverAsPlanned, false); // …but it was bought for the 4th and handed over on the 7th
  assert.equal(p.pattern, "CARRIER_DELAY_OWNER");
  assert.equal(p.action, "investigate");
  assert.match(p.rule, /позже дня, на который куплен тариф/);
  // Undelivered, window closed, planned day unknown: unproven is not "the carrier's".
  const unknownPlan = decide("Where is my order? It still has not arrived.", evidence({ events: [pickup(), { date: "2026-08-05", time: "09:10", status: "I", description: "Arrived at Facility", location: "Louisville, KY, US" }], purchasedLabel: { ...LABEL, plannedShipDay: null } }));
  assert.equal(unknownPlan.pattern, "CARRIER_DELAY_OWNER");
  assert.match(unknownPlan.rule, /не доказано, что передали перевозчику в день, на который куплен тариф/);
});

test("finding 2: our-error claims, damage inside the package and threats are tested BEFORE the delay branch — mixed complaints go to the owner", () => {
  for (const message of ["I got the wrong item. Please refund", "The cooler was intact. The product was crushed", "It arrived late. I will dispute the charge"]) {
    const p = decide(message, LATE_CARRIER());
    assert.equal(p.pattern, "MIXED_COMPLAINT_OWNER", message);
    assert.equal(p.action, "investigate", message);
    assert.match(p.alertRu || "", /Смешанное обращение/, message);
    assert.match(p.guidance || "", /the owner has not decided yet/, message);
    // The neutral reply is the only one that passes: A-to-z decides for the owner.
    const i = input(p, LATE_CARRIER(), { customerMessage: message });
    assert.ok(has(violations(letter(ATOZ), i), /decides for the owner/), message);
    assert.deepEqual(violations(letter("Thank you for your message. We are reviewing your order and will follow up shortly with a resolution."), i), [], message);
  }
  assert.equal(decide("It arrived late. I will dispute the charge", LATE_CARRIER()).buyerThreat, true);
  assert.match(CURRENT_RULES, /MIXED_COMPLAINT_OWNER/);
});

test("finding 3: 'not received' is judged for responsibility first; the ordinary case keeps its own rule", () => {
  const lateBoth = decide("I did not receive my order", LATE_BOTH());
  assert.equal(lateBoth.pattern, "CARRIER_DELAY_OWNER");
  assert.doesNotMatch(lateBoth.guidance || "", /A-to-z Guarantee review/);
  assert.match(lateBoth.rule, /передано ПОЗЖЕ Ship by/);
  const ordinary = decide("I did not receive my order");
  assert.equal(ordinary.pattern, "DELIVERED_NOT_RECEIVED");
  assert.equal(ordinary.action, "clarify");
  // Late by the carrier alone: A-to-z, and the reply still addresses "not with me".
  const carrier = decide("I did not receive my order", LATE_CARRIER());
  assert.equal(carrier.pattern, "CARRIER_DELAY_ATOZ");
  assert.match(carrier.guidance || "", /NOT RECEIVED: the buyer also says the parcel is not with them/);
});

test("finding 4: transit damage must be damage OF the outer packaging, not a product damaged somewhere near a box word", () => {
  for (const no of ["The product inside the box was broken", "I opened the box and the food was crushed", "Everything in the cooler was smashed", "The package was damaged", "Two of the items were damaged."])
    assert.equal(TRANSIT_DAMAGE_RE.test(no), false, no);
  for (const yes of ["The cooler arrived cracked", "The box was completely soaked", "the styrofoam was broken in pieces", "It came in a crushed box", "There was a hole in the cooler", "The outer box was damaged", "The corner of the box was caved in"])
    assert.equal(TRANSIT_DAMAGE_RE.test(yes), true, yes);
  const p = decide("The product inside the box was broken");
  assert.equal(p.pattern, "CONDITION_PHOTOS_FIRST");
  assert.equal(p.action, "clarify");
});

test("finding 5: the slow-service scenario is tested before the Deliver-by breach", () => {
  const p = decide(THAWED, BRANCH_TABLE.find((r) => r.name.startsWith("F5"))!.e());
  assert.equal(p.delivery?.lateVsService, false); // the service kept its own promise
  assert.equal(p.delivery?.lateVsDeliverBy, true); // Amazon's window was missed…
  assert.equal(p.delivery?.serviceFitsWindow, false); // …by our choice of service
  assert.equal(p.pattern, "SLOW_SERVICE_OWNER");
  assert.equal(p.action, "replacement");
  assert.match(p.alertRu || "", /окно Amazon сорвано выбором сервиса, не перевозчиком/);
  assert.match(p.alertRu || "", /вы принимаете решение о замене/);
  // Not frozen, same dates: no slow-service rule — the window breach is ours, the owner decides.
  assert.equal(decide("It arrived late.", BRANCH_TABLE.find((r) => r.name.startsWith("F5"))!.e(), { productType: "Dry" }).pattern, "CARRIER_DELAY_OWNER");
});

test("finding 6: a parcel not yet handed over is held; a refusal in any words is caught; the refund commitment is spelled out on the card", () => {
  // (a) label bought, the carrier has not scanned the parcel.
  const hold = decide("Please cancel my order", evidence({ events: LABEL_ONLY }));
  assert.equal(hold.pattern, "CANCEL_LABEL_HOLD");
  assert.equal(hold.action, "investigate");
  assert.match(hold.alertRu || "", /её ещё можно остановить/);
  assert.match(hold.alertRu || "", /НЕ передавайте посылку перевозчику/);
  assert.match(hold.alertRu || "", /Официального запроса отмены от Amazon нет/);
  const holdInput = input(hold, evidence({ events: LABEL_ONLY }), { customerMessage: "Please cancel my order" });
  assert.ok(has(violations(letter("Your order has shipped and can no longer be cancelled."), holdInput), /only a label exists/));
  assert.deepEqual(violations(letter("Thank you for your message. We are reviewing your request and will follow up shortly."), holdInput), []);
  // (b) the refusal detector is two halves in one sentence, not a list of phrases.
  for (const refusal of ["We must decline reimbursement", "We have to deny your request for compensation.", "Your refund was declined.", "We are not in a position to offer a refund."]) assert.ok(REFUND_REFUSAL_RE.test(refusal), refusal);
  for (const neutral of ["We are processing a full refund for the order.", "We reviewed the order together with your cancellation request and will follow up shortly with a resolution.", "Please do not consume the product if it arrived warm."])
    assert.equal(REFUND_REFUSAL_RE.test(neutral), false, neutral);
  const official = { kind: "REQUEST" as const, requestedAt: "2026-08-03T10:00:00Z", beforeShipment: true, labelPurchasedAt: "2026-08-03T20:00:00Z", labelSource: "veeqo" as const, source: "amazon-notification" as const, orderTotal: 20 };
  const small = decide("I asked to cancel this order", evidence(), { orderTotal: 20, cancelRequest: official });
  assert.ok(has(violations(letter("We must decline reimbursement for this order."), input(small, evidence(), { customerMessage: "I asked to cancel this order", orderTotal: 20, cancelRequest: official })), /refuses a refund/));
  // (c) kept: the draft proposes the refund on a $20 order — and the card says what approving it means.
  assert.equal(small.pattern, "CANCEL_BEFORE_LABEL");
  assert.equal(small.action, "full_refund");
  assert.match(small.alertRu || "", /утверждая этот ответ, вы берёте на себя оформить возврат в Seller Central/);
  assert.ok(small.notesRu?.some((n) => /Утверждение этого ответа = ваше решение вернуть деньги/.test(n)));
  const large = decide("I asked to cancel this order", evidence(), { orderTotal: 80, cancelRequest: { ...official, orderTotal: 80 } });
  assert.equal(large.action, "investigate");
  assert.match(large.alertRu || "", /Черновик денег не обещает/);
  // The card shows BOTH the cancellation alert and the decision's own line (it used to drop the second).
  const pipeline = readFileSync(join(__dirname, "..", "cs-pipeline.ts"), "utf8");
  assert.match(pipeline, /cancelAlertRu\(snap\.cancelRequest\) : null, snap\.decision\?\.alertRu\]/);
});

test("finding 7: a statement about meeting the window needs the date that proves it", () => {
  const unknownPromise = evidence({ purchasedLabel: { ...LABEL, promisedDate: null } });
  const damage = decide("The cooler arrived cracked", unknownPromise);
  assert.equal(damage.pattern, "CARRIER_DAMAGE_ATOZ"); // late or on time, visible damage on an on-time hand-over is the carrier's
  assert.deepEqual(damage.deliveryOnTime, { service: false, amazon: true });
  assert.doesNotMatch(damage.guidance || "", /delivered within the promised window/);
  assert.match(damage.guidance || "", /the promised date of the purchased service is NOT known/);
  assert.ok(damage.notesRu?.some((n) => /Обещанная дата купленного сервиса неизвестна/.test(n)));
  const i = input(damage, unknownPromise, { customerMessage: "The cooler arrived cracked" });
  assert.ok(has(violations(letter(`Your order was delivered on time, as promised by the service. ${ATOZ}`), i), /on-time delivery against the service's promise/));
  assert.deepEqual(violations(letter(`Your order was handed to UPS on August 4 and delivered on August 6, inside Amazon's delivery window. ${ATOZ}`), i), []);
  // Neither date known: nothing may be said about the window at all.
  const nothing = evidence({ purchasedLabel: { ...LABEL, promisedDate: null }, dates: { purchased: "2026-08-03", shipBy: "2026-08-04", deliverBy: null } });
  const bare = decide("The cooler arrived cracked", nothing);
  assert.deepEqual(bare.deliveryOnTime, { service: false, amazon: false });
  assert.match(bare.guidance || "", /do NOT write that the delivery was on time or within any window/);
  assert.ok(has(violations(letter(`Your order was delivered on time. ${ATOZ}`), input(bare, nothing, { customerMessage: "The cooler arrived cracked" })), /claims an on-time delivery/));
  // The photos-first reply follows the same rule.
  const photos = decide(THAWED, unknownPromise);
  assert.equal(photos.pattern, "CONDITION_PHOTOS_FIRST");
  assert.match(photos.guidance || "", /never "on time", "as promised" or "within the promised window"/);
  assert.match(photos.rule, /обещанная дата купленного сервиса неизвестна/);
  // With the proven date the statement is allowed.
  assert.deepEqual(decide(THAWED).deliveryOnTime, { service: true, amazon: true });
});

test("finding 8: when the buyer's words contradict the pack-size rule, the draft asks for a photo of the label and states nothing", () => {
  const e = evidence({ orderLines: FRESHPET });
  const message = "I received one pack. It is marked 1 lb";
  const p = decide(message, e, { productType: "Dry" });
  assert.equal(p.pattern, "PACK_SIZE_PHOTO");
  assert.equal(p.action, "clarify");
  assert.match(p.alertRu || "", /черновик НЕ утверждает, что ушла пачка 2 lb/);
  assert.match(p.guidance || "", /photo of the front of the package and of the label showing the net weight/);
  assert.ok(p.unknownRu?.some((u) => /слова покупателя говорят о пачке 1 lb/.test(u)));
  const i = input(p, e, { customerMessage: message, productType: "Dry" });
  assert.ok(has(violations(letter("You ordered two 1 lb packages and we shipped one 2 lb package of the same product. Could you send a photo of the label?"), i), /pack-size statement/));
  assert.ok(has(violations(letter("Thank you for letting us know. We will look into it."), i), /does not ask the buyer for photos/));
  assert.ok(has(violations(letter("Could you send a photo of the label? We will send you a replacement."), i), /money back or a new shipment/));
  assert.deepEqual(violations(letter("Thank you for letting us know. Could you please send a photo of the front of the package and of the label showing the net weight, and a photo of everything you received together? This will help us review the order. We will follow up as soon as we have reviewed the photos."), i), []);
  // No size named, or the buyer names the 2 lb pack: the owner's rule is stated directly, as before.
  assert.equal(decide("I only received one bag, I ordered two.", e, { productType: "Dry" }).pattern, "PACK_SIZE_RULE");
  assert.equal(decide("I ordered two 1 lb bags but only got one 2 lb bag.", e, { productType: "Dry" }).pattern, "PACK_SIZE_RULE");
  assert.equal(decide("I ordered two 1 lb bags but only got one 1 lb bag.", e, { productType: "Dry" }).pattern, "PACK_SIZE_PHOTO");
  assert.match(DECISION_MATRIX, /Preselected as PACK_SIZE_PHOTO/);
});

// ══ Facts and text checks ═══════════════════════════════════════════════

test("finding 9: a FedEx scan keeps its UTC offset and is compared with the end of the Pacific day", () => {
  const payload = (scan: string) => ({ output: { completeTrackResults: [{ trackResults: [{ scanEvents: [{ date: scan, eventDescription: "Picked up", eventType: "PU", scanLocation: { city: "Clearwater", stateOrProvinceCode: "FL", countryCode: "US" } }] }] }] } });
  const early = parseFedexTrackingPayload("123456789012", payload("2026-08-05T01:30:00-04:00"));
  assert.equal(early.events[0].date, "2026-08-05"); // local to the scan, as before
  assert.equal(early.events[0].time, "01:30");
  assert.equal(early.events[0].instant, "2026-08-05T01:30:00-04:00"); // …and the offset is no longer dropped
  const tf = transitFacts(early.events);
  assert.equal(tf.firstCarrierScanInstant, "2026-08-05T01:30:00-04:00");
  // 5 Aug 01:30 Eastern is 4 Aug 22:30 Pacific: inside Ship by 4 Aug.
  assert.equal(handedOverOnTime(tf.firstCarrierScan, "2026-08-04", tf.firstCarrierScanInstant), true);
  // 5 Aug 17:48 Eastern is 5 Aug Pacific: late, not "unknown".
  assert.equal(handedOverOnTime("2026-08-05 17:48", "2026-08-04", "2026-08-05T17:48:00-04:00"), false);
  // The zone is really absent: the boundary day stays unknown.
  assert.equal(handedOverOnTime("2026-08-05 01:30", "2026-08-04"), null);
  assert.equal(parseFedexTrackingPayload("123456789012", payload("2026-08-05T01:30:00")).events[0].instant, null);
  assert.equal(handedOverOnTime("2026-08-05 01:30", "2026-08-04", "2026-08-05T01:30:00"), null);
  // The whole assessment follows.
  const a = (instant: string | null) => assessDelivery({ firstCarrierScan: "2026-08-05 01:30", firstCarrierScanInstant: instant, delivered: null, shipBy: "2026-08-04", deliverBy: "2026-08-10", label: LABEL, today: "2026-08-06" });
  assert.equal(a("2026-08-05T01:30:00-04:00").shippedOnTime, true);
  assert.equal(a("2026-08-05T17:48:00-04:00").shippedOnTime, false);
  assert.equal(a(null).shippedOnTime, null);
  // The planned day has no stated zone: only what both clocks agree on is called.
  assert.equal(handedOverOnPlannedDay("2026-08-04 17:48", "2026-08-04", "2026-08-04T17:48:00-04:00"), true);
  assert.equal(handedOverOnPlannedDay("2026-08-05 01:30", "2026-08-04", "2026-08-05T01:30:00-04:00"), null);
  assert.equal(handedOverOnPlannedDay("2026-08-05 17:48", "2026-08-04", "2026-08-05T17:48:00-04:00"), false);
  // And the decision: the same thawed order is on time with the offset, unproven without it.
  const events = [{ ...pickup("2026-08-05", "01:30"), instant: "2026-08-05T01:30:00-04:00" }, { ...dropoff("2026-08-06", "13:45"), instant: "2026-08-06T13:45:00-04:00" }];
  assert.equal(decide(THAWED, evidence({ events })).delivery?.shippedOnTime, true);
  assert.equal(decide(THAWED, evidence({ events: events.map((ev) => ({ date: ev.date, time: ev.time, status: ev.status, description: ev.description, location: ev.location })) })).delivery?.shippedOnTime, null);
});

test("finding 10: hours stay unknown without both scan times, and the threshold is compared before rounding", () => {
  // Acceptance on 4 Aug with no time, delivery on the 6th at 15:00: it used to be an invented 51 hours.
  const noTime = [pickup("2026-08-04", null), dropoff("2026-08-06", "15:00")];
  const tf = transitFacts(noTime);
  assert.equal(tf.transitHours, null);
  assert.equal(tf.transitHoursExact, null);
  assert.equal(tf.firstCarrierScan, "2026-08-04"); // the day is still a fact
  const p = decide(THAWED, evidence({ events: noTime }));
  assert.equal(p.pattern, "CONDITION_PHOTOS_FIRST"); // not flipped to "beyond the hold time"
  assert.ok(p.factsRu?.some((f) => /время в пути: неизвестно/.test(f) && /часы не выдумываем/.test(f) && /сравнить нельзя/.test(f)));
  assert.ok(p.notesRu?.some((n) => /Время в пути неизвестно/.test(n)));
  // A reply that names hours anyway fails.
  assert.ok(has(violations(letter("Your order was in transit for approximately 51 hours. Could you please send photos of the product as received?"), input(p, evidence({ events: noTime }))), /\(transit hours\)/));
  // 48.4 hours rounds to 48 but is beyond a 48-hour hold.
  const justOver = [pickup("2026-08-04", "13:00"), dropoff("2026-08-06", "13:24")];
  assert.equal(transitFacts(justOver).transitHours, 48);
  assert.ok((transitFacts(justOver).transitHoursExact as number) > 48);
  assert.equal(decide(THAWED, evidence({ events: justOver })).pattern, "SLOW_SERVICE_OWNER");
  assert.equal(decide(THAWED, evidence({ events: [pickup("2026-08-04", "13:00"), dropoff("2026-08-06", "13:00")] })).pattern, "CONDITION_PHOTOS_FIRST"); // exactly 48
});

test("finding 11: waiting, picked up by the customer and left the point are three states; delivery statements are checked against them", () => {
  assert.equal(pickupPointState("Delivered to UPS Access Point™ for customer pickup"), "waiting");
  assert.equal(pickupPointState("Picked up by customer at UPS Access Point"), "collected");
  assert.equal(pickupPointState("Departed UPS Access Point"), "left");
  assert.equal(pickupPointState("Delivered, Left at front door"), null);
  const base = [pickup(), { date: "2026-08-05", time: "11:02", status: "I", description: "Delivered to UPS Access Point™ for customer pickup", location: "Erlanger, KY, US" }];
  // Left the point, no code "D": nobody is waiting there.
  const departed = [...base, { date: "2026-08-09", time: "09:00", status: "I", description: "Departed UPS Access Point", location: "Erlanger, KY, US" }];
  assert.equal(pickupHold(departed).waiting, false);
  assert.equal(pickupHold(departed).state, "left");
  assert.equal(transitFacts(departed).delivered, null);
  // Picked up by the customer, no code "D": a delivery.
  const collected = [...base, { date: "2026-08-07", time: "16:20", status: "I", description: "Picked up by customer at UPS Access Point", location: "Erlanger, KY, US" }];
  assert.equal(pickupHold(collected).waiting, false);
  assert.equal(pickupHold(collected).state, "collected");
  assert.equal(transitFacts(collected).delivered, "2026-08-07 16:20");
  // Really waiting.
  assert.equal(pickupHold(base).waiting, true);
  assert.equal(pickupHold(base).state, "waiting");
  const at = Date.parse("2026-08-06T15:00:00Z");
  const e = evidence({ events: base, at });
  const plan = decide("Where is my order?", e, { now: at });
  const i = input(plan, e, { customerMessage: "Where is my order?" });
  const atPoint = letter("The parcel was delivered to the UPS Access Point for customer pickup on August 5. You can collect it there with a photo ID.");
  assert.equal(has(violations(atPoint, i), /delivery statement/), false);
  assert.equal(factCheckResponse(atPoint, i).passed, true); // it used to be rejected as "says delivered"
  const toBuyer = letter("The parcel arrived on August 5.");
  assert.ok(has(violations(toBuyer, i), /delivery statement the scans do not support: the parcel WAITS at a pickup point/));
  assert.equal(factCheckResponse(toBuyer, i).passed, false);
  // After it left the point the card says so and the buyer is not sent there.
  const gone = decide("Where is my order?", evidence({ events: departed, at: Date.parse("2026-08-09T15:00:00Z") }), { now: Date.parse("2026-08-09T15:00:00Z") });
  assert.equal(gone.pickup, null);
  assert.ok(gone.notesRu?.some((n) => /ПОКИНУЛА пункт выдачи/.test(n)));
  assert.match(gone.guidance || "", /PARCEL LEFT THE PICKUP POINT/);
});

test("finding 12: a date is checked against its role, ISO dates are read, stated hours are checked against the scans", () => {
  const e = evidence({ events: [pickup(), dropoff("2026-08-05")] }); // delivery scan 5 Aug, Deliver by 10 Aug
  const i = input(decide(THAWED, e), e);
  const borrowed = letter("The parcel arrived on August 10 after just 18 hours. Could you please send photos of the product as received?");
  const v = violations(borrowed, i);
  assert.ok(has(v, /gives August 10 as the day the parcel was delivered, but the scan is of 2026-08-05 13:45/)); // 10 Aug is Deliver by, not the delivery
  assert.ok(has(v, /states 18 hours in transit, but the scans give about 20/));
  assert.deepEqual(roleDates("The promised delivery date was August 6, and UPS delivered it on August 8.").map((d) => [d.role, d.md]), [["delivery", "08-08"]]);
  assert.deepEqual(roleDates("If it is not delivered by August 10, please contact us again.").length, 0);
  // The label date is not a ship date.
  assert.ok(has(violations(letter("Your order was shipped on August 3. Could you please send photos of the product as received?"), i), /a label date is not a ship date/));
  // ISO and numeric spellings are dates too.
  assert.deepEqual(statedDates("on 2026-08-12, Aug. 5th and 8/5/2026; 1/2 lb; within 1-2 business days").map((d) => d.md), ["08-12", "08-05", "08-05"]);
  assert.equal(factCheckResponse(letter("Your order was delivered on 2026-08-07."), i).passed, false);
  // A withheld carrier estimate, in ISO form.
  const at = Date.parse("2026-08-07T15:00:00Z");
  const road = evidence({ events: [pickup(), { date: "2026-08-05", time: "09:10", status: "I", description: "Arrived at Facility", location: "Louisville, KY, US" }], at, carrierEstimate: "2026-08-12" });
  const waiting = input(decide("Where is my package?", road, { now: at }), road, { customerMessage: "Where is my package?", carrierEstimatedDelivery: "2026-08-12" });
  const iso = letter("Your order is on its way. We expect it to arrive on 2026-08-12.");
  assert.ok(has(violations(iso, waiting), /quotes the carrier estimate 2026-08-12/));
  assert.equal(factCheckResponse(iso, waiting).passed, false); // a withheld estimate is not a verified date
});

test("finding 13: an on-time statement in any words needs the confirmed scan; with only a label the scrubber states the label fact", () => {
  for (const claim of ["We got your order out on schedule", "Your order was dispatched as scheduled.", "It left our facility on time.", "Your order shipped by the ship-by date."]) assert.equal(claimsShippedOnTime(claim), true, claim);
  for (const fine of ["Your order shipped on August 4 and was delivered on time.", "Your order was processed and shipped promptly.", "Your order was handed to UPS on August 4."]) assert.equal(claimsShippedOnTime(fine), false, fine);
  // First scan the day after Ship by, no offset: not proven.
  const e = evidence({ events: [pickup("2026-08-05"), dropoff("2026-08-06")], purchasedLabel: { ...LABEL, plannedShipDay: "2026-08-05" } });
  const p = decide(THAWED, e);
  assert.equal(p.delivery?.shippedOnTime, null);
  assert.ok(has(violations(letter("We got your order out on schedule. Could you please send photos of the product as received?"), input(p, e)), /says we shipped on time/));
  // Only a label: "in transit" used to be turned into "has been shipped" by the processor itself.
  const scrubbed = scrubBuyerReply("Hello Dana,\n\nYour package is in transit with UPS.\n\nBest regards,\nSalutem Solutions", false);
  assert.doesNotMatch(scrubbed, /has been shipped|in transit/i);
  assert.match(scrubbed, /Your package has a shipping label created with UPS\./);
  const labelOnly = evidence({ events: LABEL_ONLY });
  const i = input(decide("Where is my order?", labelOnly), labelOnly, { customerMessage: "Where is my order?" });
  for (const bad of ["Your package has been shipped.", "Your order was shipped on August 3.", "Your package is on its way."]) assert.ok(has(violations(letter(bad), i), /only a label exists/), bad);
  assert.equal(has(violations(letter("We apologize for the delay. Your order will ship within 1-2 business days; please confirm your delivery address."), i), /only a label exists/), false);
  assert.match(CURRENT_RULES, /state the label fact only/);
});

test("finding 14: the photos-first reply requires the photo request, bans money and a new shipment in any wording, and accepts its own required sentence", () => {
  const i = input(decide(THAWED));
  assert.equal(i.decisionPlan?.pattern, "CONDITION_PHOTOS_FIRST");
  const ask = "Could you please send photos of the outer shipping box, the insulation, the gel packs and the product as received?";
  for (const bad of ["We would be happy to send you a fresh box.", "We will credit your original payment method.", "We can ship you another one at no charge.", "We are unable to offer a refund at this time."])
    assert.ok(has(violations(letter(`${ask} ${bad}`), i), /money back or a new shipment/), bad);
  assert.equal(offersReplacement("We would be happy to send you a fresh box."), true);
  assert.equal(offersRefund("We will credit your original payment method."), true);
  assert.ok(has(violations(letter("We're sorry to hear this. Please do not consume the product if it arrived warm."), i), /does not ask the buyer for photos/));
  // The engine's own sentence is not a refund hint: a hint is about money.
  assert.equal(hintsRefundReason(READY_SENTENCES.packagingMayBeDamaged), false);
  assert.equal(hintsRefundReason("We cannot refund unless the item arrived damaged."), true);
  assert.equal(hintsRefundReason("As there is no issue with the condition of the item, we are unable to issue a refund."), true);
  assert.equal(has(violations(letter(`${READY_SENTENCES.packagingMayBeDamaged} ${ask}`), i), /refund reason hint/), false);
  // The reply shape is built from the same constants the check accepts.
  for (const sentence of [READY_SENTENCES.packagingMayBeDamaged, READY_SENTENCES.photosHelp, READY_SENTENCES.doNotConsume, READY_SENTENCES.photosNextStep]) assert.ok((i.decisionPlan?.guidance || "").includes(sentence), sentence);
});

test("finding 15: the A-to-z ban reads every spelling; the mandatory referral is the recommendation itself", () => {
  for (const spelled of ["Please file an A2Z claim with Amazon", "an A-to-z Guarantee review", "the A to Z Guarantee", "an AtoZ claim", "an A-2-Z claim", "an A–Z Guarantee claim"]) assert.ok(ATOZ_REDIRECT_RE.test(spelled), spelled);
  assert.equal(ATOZ_REDIRECT_RE.test("We shipped your order from A to B."), false);
  assert.equal(recommendsAtozReview("An A-to-z Guarantee review is unavailable for this order."), false);
  assert.equal(recommendsAtozReview("You do not need to contact Amazon Customer Service and request an A-to-z Guarantee review."), false);
  assert.equal(recommendsAtozReview(ATOZ), true);
  // Mandatory under a carrier-delay rule.
  const late = LATE_CARRIER();
  const delay = input(decide(THAWED, late), late);
  assert.equal(delay.decisionPlan?.pattern, "CARRIER_DELAY_ATOZ");
  assert.ok(has(violations(letter("Your order was delivered on August 8. An A-to-z Guarantee review is unavailable for this order."), delay), /does not send the buyer to the A-to-z Guarantee/));
  assert.equal(has(violations(letter(`Your order was delivered on August 8. ${ATOZ}`), delay), /does not send the buyer to the A-to-z Guarantee/), false);
  assert.match(delay.decisionPlan?.guidance || "", /Use these exact words in ONE sentence: "please contact Amazon Customer Service and request an A-to-z Guarantee review"/);
  // Banned under the slow-service rule, whatever the spelling.
  const slowE = evidence({ events: [pickup(), dropoff("2026-08-08")], purchasedLabel: { ...LABEL, service: "UPS® Ground Saver", promisedDate: "2026-08-08" } });
  const slow = input(decide(THAWED, slowE), slowE);
  assert.equal(slow.decisionPlan?.pattern, "SLOW_SERVICE_OWNER");
  assert.ok(has(violations(letter("Please file an A2Z claim with Amazon."), slow), /A-to-z Guarantee although the selected rule forbids it/));
});

test("finding 16: a hold time is stated in the approved sentence only, and only when the order's facts permit it", () => {
  for (const bad of ["Independent tests show the packaging keeps food cold for up to 48 hours.", "Rest assured, it will stay chilled for seventy-two hours.", "Our cooler is built to keep products frozen for 3 days.", "The packaging has been tested to hold temperature."])
    assert.ok(packagingClaimViolations(bad, "2026-08-04").length > 0, bad);
  assert.deepEqual(packagingClaimViolations(packagingClaimSentence(48), "2026-08-04"), []);
  // Plain facts are not packaging claims.
  assert.deepEqual(packagingClaimViolations("Your frozen order was in transit for approximately 44 hours. It was shipped in an insulated cooler with gel packs.", "2026-08-04"), []);
  // The sentence is allowed when the trip fits the figure…
  const ask = "Could you please send photos of the product as received?";
  assert.equal(has(violations(letter(`${packagingClaimSentence(48)} ${ask}`), input(decide(THAWED))), /packaging-claim rule/), false);
  // …and not when the trip was longer, unknown, or the product is not frozen.
  const longE = evidence({ events: [pickup(), dropoff("2026-08-07")], purchasedLabel: null });
  assert.ok(has(violations(letter(`${packagingClaimSentence(48)} ${ask}`), input(decide(THAWED, longE), longE)), /longer than the 48-hour figure/));
  const noTime = evidence({ events: [pickup("2026-08-04", null), dropoff("2026-08-06")] });
  assert.ok(has(violations(letter(`${packagingClaimSentence(48)} ${ask}`), input(decide(THAWED, noTime), noTime)), /transit time of this order is not known/));
  assert.ok(has(violations(letter(`${packagingClaimSentence(48)} ${ask}`), input(decide(THAWED, evidence(), { productType: "Dry" }), evidence(), { productType: "Dry" })), /not frozen/));
});

test("finding 17: fault, refusal of delivery, return, carrier referral and apologies are caught in their other forms", () => {
  const i = input(decide("Where is my order? I have a question."), evidence(), { customerMessage: "Where is my order? I have a question." });
  assert.equal(admitsFault("We packed your order incorrectly."), true);
  assert.equal(admitsFault("Your order was shipped by mistake."), true);
  assert.equal(admitsFault("The item is packed as a complete unit and was handed to UPS on August 4."), false);
  assert.ok(has(violations(letter("We packed your order incorrectly."), i), /admits fault/));
  assert.ok(REFUSE_DELIVERY_RE.test("You can reject the parcel at the door."));
  assert.ok(has(violations(letter("You can reject the parcel at the door."), i), /refuse the delivery/));
  assert.equal(invitesReturn("Please send it to our warehouse."), true);
  assert.ok(has(violations(letter("Please send it to our warehouse."), i), /invites a return/));
  assert.equal(refersToCarrier("Please get in touch directly with UPS."), true);
  assert.equal(refersToCarrier("UPS delivered your order on August 6."), false);
  assert.ok(has(violations(letter("Please get in touch directly with UPS."), i), /sends the buyer to the carrier/));
  // Two apologies inside one sentence.
  const twice = "We regret the delay and apologize for the inconvenience.";
  assert.equal(auditApologies(twice).count, 2);
  assert.ok(has(violations(letter(twice), i), /more than one apology/));
  assert.equal(limitApologies(letter(twice)), letter("We regret the delay."));
});

test("finding 18: a review request needs explicit satisfaction or a confirmed resolution, and is one ready sentence", () => {
  // "Thank you in advance for checking" is a pending request, not satisfaction.
  assert.equal(buyerClearlySatisfied("Thank you in advance for checking"), false);
  const pending = decide("Thank you in advance for checking");
  assert.notEqual(pending.pattern, "BUYER_SATISFIED");
  assert.equal(pending.reviewRequestAllowed, false);
  // A bare thank-you gets the short thank-you reply — without the invitation.
  const thanks = decide("Thank you so much!");
  assert.equal(thanks.pattern, "BUYER_SATISFIED");
  assert.equal(buyerConfirmedResolution("Thank you so much!"), false);
  assert.equal(thanks.reviewRequestAllowed, false);
  assert.match(thanks.rule, /покупатель только поблагодарил/);
  assert.match(thanks.guidance || "", /Do NOT mention reviews or feedback/);
  // An explicit confirmation opens it — as the ready sentence, once.
  const confirmed = "Thank you so much, the package arrived today!";
  const ok = decide(confirmed);
  assert.equal(ok.reviewRequestAllowed, true);
  assert.ok((ok.guidance || "").includes(READY_SENTENCES.reviewInvite));
  const i = input(ok, evidence(), { customerMessage: confirmed });
  assert.deepEqual(violations(letter(`You're very welcome. ${READY_SENTENCES.reviewInvite}`), i), []);
  assert.ok(has(violations(letter(`You're very welcome. ${READY_SENTENCES.reviewInvite} We would also welcome your feedback on the product.`), i), /asks for a review more than once/));
  assert.ok(has(violations(letter(`${READY_SENTENCES.reviewInvite} ${READY_SENTENCES.reviewInvite}`), i), /asks for a review more than once/));
  assert.match(reviewRequestViolation("We would love it if you could leave us a review.", { customerMessage: confirmed }) || "", /in its own words/);
  assert.match(reviewRequestViolation(READY_SENTENCES.reviewInvite, { customerMessage: "Thank you in advance for checking" }) || "", /not clearly satisfied/);
});

test("finding 19: examples are filtered by what the current decision has proven, and the fallback branch pins its permitted actions", () => {
  assert.equal(canonicalExampleAction("clarify_offer_replacement"), "replacement");
  assert.equal(canonicalExampleAction("deny_cancel"), "no_refund");
  assert.equal(canonicalExampleAction("no_refund"), "no_refund");
  assert.equal(canonicalExampleAction("info"), "info");
  // A bare thawing complaint on a parcel the carrier has not delivered: nothing proves A-to-z.
  const at = Date.parse("2026-08-07T15:00:00Z");
  const e = evidence({ events: [pickup(), { date: "2026-08-05", time: "09:10", status: "I", description: "Arrived at Facility", location: "Louisville, KY, US" }], at });
  const plan = decide("It is all thawed.", e, { now: at });
  assert.equal(plan.pattern, "MATRIX_PATTERN");
  assert.equal(plan.action, null);
  assert.deepEqual(plan.allowedActions, ["clarify", "reassure", "none", "investigate", "no_refund"]);
  assert.match(plan.guidance || "", /PERMITTED ACTIONS for this case/);
  const example = { problemType: "T4", correctAction: "redirect_amazon" };
  assert.match(exampleConflictsWithDecision(example, plan) || "", /permit only clarify, reassure, none, investigate, no_refund/);
  assert.equal(exampleConflictsWithDecision({ problemType: "T4", correctAction: "clarify" }, plan), null);
  assert.equal(exampleConflictsWithDecision(example, null), null); // no decision, no filter
  // A preselected action shows only the examples that chose it.
  const photos = decide(THAWED);
  assert.match(exampleConflictsWithDecision(example, photos) || "", /lead to clarify/);
  assert.equal(exampleConflictsWithDecision({ problemType: "T4", correctAction: "clarify" }, photos), null);
  const delay = decide(THAWED, LATE_CARRIER());
  assert.equal(exampleConflictsWithDecision(example, delay), null);
  assert.match(exampleConflictsWithDecision({ problemType: "T4", correctAction: "clarify" }, delay) || "", /lead to redirect_amazon/);
  // The draft's own action is held to the pinned list.
  const i = input(plan, e, { customerMessage: "It is all thawed." });
  const neutral = letter("Thank you for your message. Your order is in transit; the latest carrier scan is of August 5 in Louisville, KY.");
  const bad = finalizeDraft(parsed(neutral, "redirect_amazon", i), i);
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? "" : bad.reasons.join(" "), /Decision mismatch: action redirect_amazon is not permitted for this case \(MATRIX_PATTERN\)/);
  assert.equal(finalizeDraft(parsed(neutral, "reassure", i), i).ok, true);
  // A-to-z from the matrix only for the rows about Amazon itself; a reship only for our own late shipment.
  assert.ok(decide("I did not order this. This is an unauthorized purchase.", e, { now: at }).allowedActions?.includes("redirect_amazon"));
  assert.deepEqual(decide("Where is my order?", evidence({ events: LABEL_ONLY })).allowedActions, ["clarify", "reassure", "none", "investigate", "no_refund", "replacement", "full_refund"]);
});

// ══ The two test gaps the review named ══════════════════════════════════

test("E3: the FULL photos-first template passes every check — including the sentence the earlier test left out", () => {
  const plan = decide(THAWED);
  const i = input(plan);
  const full = letter(
    [
      "Thank you for letting us know, and we're sorry to hear this.",
      "Your order was sent with UPS Ground; UPS delivered it on August 6 at 13:45, approximately 44 hours after the pickup scan of August 4.",
      packagingClaimSentence(48),
      READY_SENTENCES.packagingMayBeDamaged,
      "Could you please send photos of the outer shipping box, the insulation, the gel packs and the product as received?",
      READY_SENTENCES.photosHelp,
      READY_SENTENCES.doNotConsume,
      READY_SENTENCES.photosNextStep,
    ].join(" ")
  );
  assert.deepEqual(violations(full, i), []);
  assert.equal(factCheckResponse(full, i).passed, true);
  const verdict = finalizeDraft(parsed(full, "clarify", i), i);
  assert.equal(verdict.ok, true);
  assert.match(verdict.ok ? verdict.result.ownerBriefRu || "" : "", /Правило: CONDITION_PHOTOS_FIRST/);
});

test("a draft that fails a hard check reaches the owner as a card that names the rule — never a silent empty card", () => {
  const plan = decide(THAWED);
  const i = input(plan);
  const rejected = letter("We're sorry to hear this. We would be happy to send you a fresh box right away.");
  const verdict = finalizeDraft(parsed(rejected, "clarify", i), i);
  assert.equal(verdict.ok, false);
  const reasons = verdict.ok ? [] : verdict.reasons;
  assert.ok(has(reasons, /money back or a new shipment/));
  assert.ok(has(reasons, /does not ask the buyer for photos/));
  // The owner reads Russian: every failed rule is named, and nothing is hidden when a rule has no translation.
  const brief = draftFailureBriefRu(reasons, plan);
  assert.match(brief, /Черновик не выпущен: текст модели не прошёл проверку правил\. Покупателю ничего не отправлено\./);
  assert.match(brief, /в тексте деньги или новая отправка/);
  assert.match(brief, /нет обязательной просьбы о фото/);
  assert.match(brief, /Правило: CONDITION_PHOTOS_FIRST/);
  assert.equal(violationRu("Some check nobody translated yet"), "нарушено правило текста: Some check nobody translated yet");
  // The card text built from it carries the reasons and no draft.
  const card = renderCardText({
    orderId: "111-0000000-0000000",
    store: "Salutem Solutions",
    version: 1,
    deadlineRu: "ответить до 13.08 10:00 ET",
    clientRu: "Всё пришло растаявшим.",
    historyRu: null,
    facts: [{ what: "Правило", value: `${plan.pattern}: ${plan.rule}` }],
    verdictRu: "Черновик не выпущен — текст не прошёл проверку правил",
    pointsRu: [...new Set(reasons.map(violationRu))],
    missing: [],
    draftRu: null,
    draftEn: "",
    attachments: [],
  });
  assert.match(card, /Черновик не выпущен — текст не прошёл проверку правил/);
  assert.match(card, /- в тексте деньги или новая отправка/);
  assert.doesNotMatch(card, /We would be happy to send you/); // the rejected text itself is not offered for sending
  // Every violation fails the draft; the only one that merely flags it is named in one place.
  const flagged = finalizeDraft(parsed(letter("Could you please send photos of the product as received?"), "clarify", i), i);
  assert.equal(flagged.ok, true);
  // The pipeline hands the brief, the verdict and the reasons to the card (the model-free part of the path).
  const pipeline = readFileSync(join(__dirname, "..", "cs-pipeline.ts"), "utf8");
  assert.match(pipeline, /const brief = a\.ownerBriefRu \|\|/);
  assert.match(pipeline, /createCard\(m, snapshot, \{ ownerBriefRu: brief, verdictRu: a\.verdictRu, pointsRu: a\.pointsRu/);
});
