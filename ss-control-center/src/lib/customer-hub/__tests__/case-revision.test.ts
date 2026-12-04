import assert from "node:assert/strict";
import test from "node:test";
import { OFFER_MARKER, refundParagraph, revisedRefund, sameOfferTerms, type CaseRevision } from "../case-revision";
import { finalizeDraft, systemForDecision, type AnalysisInput, type AnalysisResult } from "../message-analyzer";
import { assertSendPolicy } from "../reply-policy";
import { buildOffer, offersMoney } from "../two-options";

const oldOffer = buildOffer("two_options", { orderId: null, total: 115.69, productType: "Frozen", productTitle: null });
const revision: CaseRevision = {
  fromVersion: 2, scope: "case", draft: oldOffer.draftEn,
  comment: "Давай вместо 30%, там, в данном случае дадим ему 50% скидки, потому что только 50% заказа мы не выполнили.",
};

test("the case-specific refund follows the instruction, including an odd cent, while new cases still start at 30%", () => {
  for (const comment of [revision.comment, "Замени 30% на 50%", "вместо 30% дать 50% за половину заказа", "50% возврата вместо 30%", "50% refund instead of 30%", "Не предлагай 30%, предложи 50%", "Дай 50% скидки, не надо просить фото", "Два варианта: частичный возврат 50% и оставляет товар себе, либо возвращает товар и полный возврат", "Вернём ему половину заказа", "Offer him fifty percent instead of thirty percent"]) {
    const terms = revisedRefund({ ...revision, comment }, 115.69);
    assert.equal(terms?.percent, 50, comment);
    assert.equal(terms?.amount, 57.85, comment);
    assert.equal(terms?.keepReturnOption, true, comment);
  }
  assert.equal(revisedRefund(revision, null)?.amount, null);
  assert.equal(oldOffer.percent, 30);
  assert.equal(oldOffer.partialAmount, 34.70);
});

test("a buyer claim, a question about a limit or a request for photos is not an order to offer money", () => {
  for (const comment of ["Клиент говорит, что 50% заказа нет", "Покупатель просит возврат 50%. Запроси фото.", "Покупатель просит вернуть половину", "Offer 50% only after we receive photos", "Give him 50% if he sends a photo", "Не давай 50% скидки", "Можно ли до 50%?", "Give him 120%", "Сократи ответ"]) {
    assert.equal(revisedRefund({ ...revision, comment }, 115.69), null, comment);
  }
  const noReturn = { ...revision, draft: "We cannot accept a return for a full refund." };
  assert.equal(revisedRefund(noReturn, 115.69)?.keepReturnOption, false);
  assert.equal(revisedRefund(noReturn, 115.69, oldOffer.draftEn)?.keepReturnOption, true);
  const standard = revisedRefund({ ...revision, comment: "Offer two options: a partial refund if they keep it or a full refund if they return it." }, 115.69);
  assert.equal(standard?.amount, 34.70);
  const both = revisedRefund({ ...revision, comment: "Предложи два варианта: оставить товар и получить частичный возврат или вернуть товар за полный возврат. Поблагодари за фото." }, 115.69);
  assert.deepEqual(both, { percent: 30, amount: 34.70, fullAmount: 115.69, keepReturnOption: true });
});

test("revising an already priced offer retains its cents and can remove just the return alternative", () => {
  const terms = revisedRefund(revision, 115.69)!;
  for (const comment of ["Убери второе предложение", "Thank the buyer for keeping the packaging"]) {
    assert.deepEqual(revisedRefund({ ...revision, comment }, 115.69, "", terms), terms);
  }
  const keepOnly = revisedRefund({ ...revision, comment: "Убери возврат товара, оставь только частичный" }, 115.69, "", terms)!;
  assert.equal(keepOnly.keepReturnOption, false);
  assert.equal(keepOnly.amount, 57.85);
  assert.equal(revisedRefund({ ...revision, comment: "Откажи в компенсации" }, 115.69, "", terms), null);
  const draft = refundParagraph(terms, "en");
  assert.ok(sameOfferTerms(draft, "Dear buyer,\n" + draft));
  assert.ok(!sameOfferTerms(draft, draft.replace("50%", "75%")));
  assert.doesNotMatch(draft, /still available|half of the order matched/);
  assert.match(draft, /full refund \(\$115\.69\) once we receive it/);
  for (const body of [refundParagraph(keepOnly, "en"), "Would you accept a $57.85 refund?", "We can offer $57.85 back."]) {
    assert.ok(offersMoney(body), body);
    assert.throws(() => assertSendPolicy(body + "\nSalutem Solutions", 115.69, false), /owner/i);
  }
});

test("dictated feedback prices both alternatives on the first revision and keeps them on a wording edit", () => {
  const initial = { ...revision, draft: "Thank you. We are reviewing the flavors and packaging." };
  const comment = "Извинись за пересорт. Объясни, как мы упаковали заказ. Предлагаем оставить этот товар им, но мы им предложим 50% дисконта и ждём подтверждения. Либо, если они не хотят этого, тогда мы ждём полного возврата и сделаем полный возврат денег. Два варианта мы предлагаем.";
  const terms = revisedRefund({ ...initial, comment }, 110.15);
  assert.deepEqual(terms, { percent: 50, amount: 55.08, fullAmount: 110.15, keepReturnOption: true });
  const next = { ...initial, fromVersion: 2, draft: refundParagraph(terms!, "en"), comment: "Сократи приветствие" };
  assert.deepEqual(revisedRefund(next, 110.15, "", terms!), terms);
  for (const condition of [
    "Но только после фото.", "Только если пришлют фото.", "Only if they send pictures.",
    "Only if they agree to provide proof.", "Только на следующий заказ.",
  ]) assert.equal(revisedRefund({ ...initial, comment: comment + " " + condition }, 110.15), null, condition);
  assert.equal(revisedRefund({ ...initial, comment: comment.replace("не хотят этого,", "не хотят этого и пришлют фото,") }, 110.15), null);
  const english = "Offer them 50% off if they keep it. Or, if they decline, they can return it for a full refund.";
  assert.deepEqual(revisedRefund({ ...initial, comment: english }, 110.15), terms);
  const timing = "Предложим 50% дисконта, они могут оставить этот товар; либо, если не захотят, полный возврат после получения.";
  assert.deepEqual(revisedRefund({ ...initial, comment: timing }, 110.15), terms);
  for (const qualifier of ["после получения фото", "когда пришлют фото", "в случае фото"]) {
    assert.equal(revisedRefund({ ...initial, comment: timing.replace("50% дисконта", "50% дисконта " + qualifier) }, 110.15), null);
  }
  assert.equal(revisedRefund({ ...initial, comment: timing.replace("после получения.", "после получения фото.") }, 110.15), null);
  assert.equal(revisedRefund({ ...initial, comment: english.replace("full refund.", "full refund upon receipt of photos.") }, 110.15), null);
});

test("the writer applies additional feedback and both languages receive identical financial terms", () => {
  const terms = revisedRefund(revision, 115.69)!;
  const input = { revision, revisedRefund: terms, decisionPlan: { pattern: "OWNER_CASE_OFFER", ready: true, action: "partial_refund", issues: [] },
    customerMessage: "I kept the original packaging", trackingEvents: [], productType: "Frozen", orderTotal: 115.69 } as unknown as AnalysisInput;
  const result = {
    suggestedResponse: `Hi,\n\nThank you for keeping the original packaging.\n\n${OFFER_MARKER}\n\nBest regards,\nSalutem Solutions`,
    draftRu: `Здравствуйте!\n\nСпасибо, что сохранили упаковку.\n\n${OFFER_MARKER}\n\nС уважением,\nSalutem Solutions`,
    revisionApplied: true, factCheck: { passed: true, mismatches: [], confidence: "HIGH" }, action: "partial_refund",
  } as AnalysisResult;
  assert.match(systemForDecision(input), /50% refund \(\$57\.85\)/);
  const verdict = finalizeDraft({ ...result }, input);
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  if (!verdict.ok) return;
  assert.match(verdict.result.suggestedResponse, /keeping the original packaging/);
  assert.match(verdict.result.suggestedResponse, /50% refund \(\$57\.85\)/);
  assert.match(verdict.result.draftRu!, /50%.*\$57\.85/);
  assert.doesNotMatch(verdict.result.suggestedResponse, /30%|CaseOfferParagraph/);
  assert.throws(() => assertSendPolicy(verdict.result.suggestedResponse, 115.69, false));
  assert.doesNotThrow(() => assertSendPolicy(verdict.result.suggestedResponse, 115.69, true));
  for (const bad of [
    { ...result, revisionApplied: false, revisionIssueRu: "Неясно, когда предложить возврат." },
    { ...result, suggestedResponse: oldOffer.draftEn },
    { ...result, suggestedResponse: result.suggestedResponse.replace("Thank you", "We have issued a $100 refund. Thank you") },
    { ...result, draftRu: result.draftRu!.replace(OFFER_MARKER, "Вернем 30%") },
  ]) assert.equal(finalizeDraft(bad, input).ok, false);
});
