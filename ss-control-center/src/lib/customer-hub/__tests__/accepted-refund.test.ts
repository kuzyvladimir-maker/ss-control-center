import assert from "node:assert/strict";
import test from "node:test";
import { acceptedPercent, acceptedRefundParagraph, matchSentOffer, ownerIssuanceSource, ownerReportedIssued, postedRefundMatches, standardIssuedReply, type AcceptedRefund } from "../accepted-refund";
import { OFFER_MARKER } from "../case-revision";
import { nextStep, type CaseDataSnapshot, type CaseDataKey } from "../case-data-gate";
import { decideFromFacts, type DecisionEvidence } from "../decision-facts";
import { assertGeneratedDecisionEvidence, factsFingerprint } from "../decision-send-gate";
import { finalizeDraft, type AnalysisInput, type AnalysisResult } from "../message-analyzer";
import { assertSendPolicy } from "../reply-policy";

const buyer = "Yes I will take the 50% refund. Thank you for your response.\r\n\r\n View Message";
const owner = "Я уже сделал 50% возврата и надо сказать спасибо им за понимание, и возврат придёт в ближайшее время.";
const priorBody = "Would you keep the items for a 50% refund ($55.08) to your original payment method?";
const offer = { key: "two_options", percent: 50, partialAmount: 55.08, fullAmount: 110.15 };
const unissued: AcceptedRefund = { percent: 50, amount: 55.08, offerCardId: "original-offer", issuedBy: null };

test("explicit choice must match one complete sent offer on the same terms", () => {
  assert.equal(acceptedPercent(buyer), 50);
  assert.equal(acceptedPercent("I'll accept the 25% partial refund. Thanks!"), 25);
  for (const text of ["I did not accept the 50% refund.", "Yes I will take the 50% refund if you send a replacement.", "Can I take the 50% refund?", "The seller wrote: I will take the 50% refund", "Thank you", "I will take the 100% refund."])
    assert.equal(acceptedPercent(text), null, text);
  const card = { draftEn: priorBody, mainRefund: true, mainOffer: offer };
  const variant = { ...offer, refund: true, draftEn: priorBody };
  assert.deepEqual(matchSentOffer("original-offer", card, priorBody, 50), unissued);
  assert.deepEqual(matchSentOffer("original-offer", { variants: [variant] }, priorBody, 50), unissued);
  assert.equal(matchSentOffer("id", card, priorBody, 75), null);
  assert.equal(matchSentOffer("id", card, "Would you keep everything?", 50), null);
  assert.equal(matchSentOffer("id", { ...card, variants: [variant] }, priorBody, 50), null);
  assert.equal(matchSentOffer("id", { ...card, mainOffer: { ...offer, partialAmount: 115.55 } }, priorBody, 50), null);
});

test("issuance requires an unambiguous operator statement on the accepted rate", () => {
  assert.ok(ownerReportedIssued(owner, 50));
  assert.ok(ownerReportedIssued("I've issued the 50% refund.", 50));
  for (const text of ["Я ещё не сделал 50% возврата", "Я уже сделал 30% возврата.", "Я уже сделал 50% возврата, но ошибся.", "Напиши, что я сделал 50% возврата.", "I will issue a 50% refund.", "I issued a 50% refund for a different order.", "I issued a 50% discount.", "Я уже сделал 50% возврата и надо вернуть ещё $20.", "Yes I will take the 50% refund."])
    assert.equal(ownerReportedIssued(text, 50), false, text);
  const earlier = { id: "confirmation", ownerComment: owner };
  assert.equal(ownerIssuanceSource([{ id: "edit", ownerComment: "Сократи приветствие." }, earlier], 50), earlier.id);
  assert.equal(ownerIssuanceSource([{ id: "edit", ownerComment: "Я перепутал заказ" }, earlier], 50), null);
});

test("Amazon evidence matches the buyer amount, currency, order, timing and unique event", () => {
  const charge = (value: number, code = "USD") => ({ ChargeType: "Principal", ChargeAmount: { CurrencyCode: code, CurrencyAmount: value } });
  const event = { AmazonOrderId: "order", PostedDate: "2026-12-06T00:00:00Z", ShipmentItemAdjustmentList: [{ItemChargeAdjustmentList: [charge(-55.08)]}] };
  const date = "2026-12-05T00:00:00Z";
  assert.ok(postedRefundMatches([event], "order", date, 55.08));
  for (const changed of [{...event, AmazonOrderId:"other"}, {...event, PostedDate:"2026-12-01T01:00:00Z"}, {...event, ShipmentItemAdjustmentList:[{ ItemChargeAdjustmentList:[charge(-55.08, "CAD")] }]}, {...event, ShipmentItemAdjustmentList:[{ ItemChargeAdjustmentList:[charge(-55.07)] }]}])
    assert.equal(postedRefundMatches([changed], "order", date, 55.08), false);
  assert.equal(postedRefundMatches([], "order", date, 55.08), false);
  assert.equal(postedRefundMatches([event, event], "order", date, 55.08), false);
});

test("the owner's issued-refund confirmation and thank-you produce a complete bilingual draft without a model flag", () => {
  const fact: AcceptedRefund = { ...unissued, issuedBy: "owner", ownerCardId: "same-case" };
  const reply = standardIssuedReply(fact, [owner], "alex");
  assert.ok(reply);
  assert.match(reply.en, /^Hello Alex,/);
  assert.match(reply.en, /Thank you for your understanding\./);
  assert.match(reply.en, /issued your 50% refund \(\$55\.08\)/);
  assert.match(reply.en, /may take a few business days/);
  assert.match(reply.ru, /Спасибо за понимание/);
  assert.match(reply.ru, /оформили возврат 50%.*\$55\.08/);
  assert.throws(() => assertSendPolicy(reply.en, 110.15, false));
  assert.doesNotThrow(() => assertSendPolicy(reply.en, 110.15, true));
  assert.equal(standardIssuedReply(unissued, [owner], "Alex"), null);
  for (const comments of [[], [owner + " Добавь также информацию об упаковке."], ["Поменяй сумму", owner], ["I issued a 25% refund."]]) {
    assert.equal(standardIssuedReply(fact, comments, "Alex"), null);
  }
});

test("the follow-up can be approved when its payment and conversation facts are complete even if tracking is unavailable", () => {
  const at = "2026-12-05T22:10:00.000Z";
  const evidence: DecisionEvidence = { receivedAt: at, threadMode: "reply", previousBuyerMessages: 1,
    label:{ state:"unknown", at:null, checkedAt:at, source:"unavailable" }, tracking:{ live:false, checkedAt:at, source:"unavailable", events:[] },
    issues:[], thread:{ photosRequested:false, reviewRequested:false, acceptedRefund:unissued }};
  const input = { customerMessage:buyer, orderTotal:110.15, productType:"Frozen", evidence };
  const decide = (value: typeof input) => decideFromFacts(value, Date.parse(at));
  const plan=decide(input);
  assert.equal(plan.pattern, "ACCEPTED_PARTIAL_REFUND"); assert.equal(plan.action, "none"); assert.equal(plan.reviewRequestAllowed, false);
  assert.equal(decide({ ...input, customerMessage: "I do not accept the 50% refund." }).ready, false);
  assert.equal(decide({ ...input, evidence:{ ...evidence, threadMode:"new" } }).ready, false);
  const keys: CaseDataKey[] = ["M1","M2","M3","M8"];
  const snapshot: CaseDataSnapshot={ collectedAt:at, decision:plan, evidence, items:keys.map(key=>({key,present:true,fact:"",factRu:"",tried:[]})) };
  assert.equal(nextStep(snapshot), "READY");
  assert.doesNotThrow(()=>assertGeneratedDecisionEvidence(JSON.stringify(snapshot), Date.parse(at)));
  assert.notEqual(nextStep({...snapshot,items:snapshot.items.filter(i=>i.key!=="M8")}),"READY");
  assert.equal(factsFingerprint(snapshot),factsFingerprint({...snapshot,evidence:{...evidence,tracking:{...evidence.tracking,live:true}}}));
  assert.notEqual(factsFingerprint(snapshot),factsFingerprint({...snapshot,evidence:{...evidence,thread:{...evidence.thread!,acceptedRefund:{...unissued,issuedBy:"owner",ownerCardId:"receipt"}}}}));
});

test("accepted, issued and credited remain distinct in both drafts and approval policy", () => {
  assert.match(acceptedRefundParagraph(unissued, "en"), /check the refund status/);
  assert.doesNotMatch(acceptedRefundParagraph(unissued,"ru"), /оформили/);
  for (const issuedBy of [null, "owner", "amazon"] as const) {
    const input = { acceptedRefund:{...unissued,issuedBy},customerMessage:buyer,orderTotal:110.15,trackingEvents:[],productType:"Frozen",
      revision:{fromVersion:1,scope:"case",draft:"Thank you",comment:owner}, decisionPlan:{pattern:"ACCEPTED_PARTIAL_REFUND",action:"none",ready:true,issues:[]} } as unknown as AnalysisInput;
    const result = { suggestedResponse:["Hello,","Thank you for your understanding.",OFFER_MARKER,"Best regards,","Salutem Solutions"].join("\n\n"),
      draftRu:["Здравствуйте!","Спасибо за понимание.",OFFER_MARKER,"С уважением,","Salutem Solutions"].join("\n\n"),
      revisionApplied:true,factCheck:{passed:true,mismatches:[],confidence:"HIGH"},action:"none" } as AnalysisResult;
    const verdict = finalizeDraft({...result},input);
    assert.ok(verdict.ok,JSON.stringify(verdict));
    assert.equal(verdict.result.action,"none");
    assert.equal(verdict.result.internalAction,issuedBy ? "none" : "support_case");
    const en=verdict.result.suggestedResponse;
    assert.match(en, /50% refund \(\$55\.08\)/);
    assert.match(verdict.result.draftRu!, /50%.*\$55\.08/);
    assert.equal(en.includes("We've issued"),Boolean(issuedBy));
    assert.doesNotMatch(en,/we will issue|has been credited|would you|review/i);
    assert.throws(()=>assertSendPolicy(en,110.15,false));
    assert.doesNotThrow(()=>assertSendPolicy(en,110.15,true));
    for (const bad of [{...result,revisionApplied:false}, {...result,draftRu:"Спасибо!"}, {...result,suggestedResponse:"The funds are already in your bank.\n"+result.suggestedResponse}])
      assert.equal(finalizeDraft(bad,input).ok,false);
  }
});
