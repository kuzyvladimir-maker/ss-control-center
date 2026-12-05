import assert from "node:assert/strict";
import test from "node:test";
import { parseAmazonBuyerEmail } from "../gmail-parser";
import { nextStep, missingKeys, type CaseDataSnapshot } from "../case-data-gate";
import { assertGeneratedDecisionEvidence, factsFingerprint } from "../decision-send-gate";
import { inquiryDecision, inquiryDraft, isListingShippingQuestion, ownListingOffer, reportedShipping } from "../listing-inquiry";
import { assertSendPolicy } from "../reply-policy";
import { assertSendTarget } from "../cs-tasks";
import { buildCardSummary } from "../card-summary";

const asin = "B000000123";
const marketplace = "ATVPDKIKX0DER";
const question = "I have Prime. Why does this deal come with a 21.00 delivery fee?";
const listing = { asin, title: "Example", buyerText: question, quotedShippingUsd: 21, asksAboutPrime: true, offer: null };
function mail(body: string, mimeType = "text/html") {
  const email = "store@example.org";
  return parseAmazonBuyerEmail({ id: "m1", threadId: "t1", payload: {
    headers: [{ name: "From", value: "Buyer <relay@marketplace.amazon.com>" }, { name: "To", value: email }],
    mimeType, body: { data: Buffer.from(body).toString("base64url") },
  } }, new Map([[email, { storeIndex: 1, storeName: "Store" }]]));
}

test("reads the labelled ASIN above Message in both Amazon mail formats", () => {
  assert.equal(mail("<p>ASIN: <b>" + asin + "</b></p><p>Message:</p><p>" + question + "</p>")?.asin, asin);
  assert.equal(mail("ASIN: " + asin + "\n--- Message: ---\n" + question, "text/plain")?.asin, asin);
  assert.equal(mail("Message: The ASIN: B012345678 is what I received", "text/plain")?.asin, null);
  assert.equal(mail("You have received a message: ASIN: " + asin + "\n--- Message: ---\nSee /dp/B012345678/", "text/plain")?.asin, asin);
  assert.equal(mail("Message: another listing /dp/B012345678/", "text/plain")?.asin, null);
  assert.equal(mail("ASIN: B012345678\nASIN: " + asin + "\n--- Message: ---\nQuestion", "text/plain")?.asin, null);
  assert.equal(mail('<a href="https://www.amazon.com/dp/B012345678/">Item</a>')?.asin, "B012345678");
});

test("requires an offer-level shipping question and excludes post-order and mixed complaints", () => {
  for (const value of [question, "What is the shipping cost for this item?", "Is shipping free with Prime?", "Why do I see a shipping charge at checkout?"]) assert.equal(isListingShippingQuestion(value), true, value);
  for (const value of ["My delivery is late", "Why was I charged a shipping fee for this deal?", "I paid a delivery fee at checkout.", "I placed an order. Why does this item have a shipping fee?", "I want a refund for shipping on this deal.", "How many pieces are in this item?", "Why was the shipping fee $21?"]) assert.equal(isListingShippingQuestion(value), false, value);
  assert.equal(reportedShipping(question), 21);
  assert.equal(isListingShippingQuestion("I just bought this item and paid a $8.99 shipping fee even though I have Prime."), false);
  assert.equal(isListingShippingQuestion("I recently ordered this product, why is there a shipping fee with Prime?"), false);
  assert.equal(isListingShippingQuestion("Why is there a shipping fee on this when I have Prime?"), true);
  assert.equal(isListingShippingQuestion("I still see the $8.99 fee", true), true);
  assert.equal(isListingShippingQuestion("I still see the $8.99 fee", false), false);
  assert.equal(isListingShippingQuestion("Now I have been charged that fee", true), false);
  assert.equal(reportedShipping("I have 12 items. Why is the delivery fee $21.25?"), 21.25);
  assert.equal(reportedShipping("Is shipping free on this pack of 21?"), null);
  assert.equal(reportedShipping("A $21 shipping fee and a $15 shipping fee?"), null);
});

test("only a unique offer for the same seller, ASIN and market can support a rate or Prime badge", () => {
  const ours = { SellerId: "store", Shipping: { Amount: 21, CurrencyCode: "USD" }, PrimeInformation: { IsPrime: false } };
  const other = { SellerId: "other", Shipping: { Amount: 0, CurrencyCode: "USD" }, PrimeInformation: { IsPrime: true } };
  const result = { status: "Success", Identifier: { MarketplaceId: marketplace, ASIN: asin }, Offers: [other, ours] };
  assert.deepEqual(ownListingOffer(result, asin, marketplace, "store"), { prime: false, shippingUsd: 21 });
  assert.equal(ownListingOffer({ ...result, Offers: [other] }, asin, marketplace, "store"), null);
  assert.equal(ownListingOffer({ ...result, Offers: [ours, ours] }, asin, marketplace, "store"), null);
  assert.equal(ownListingOffer(result, "B000000456", marketplace, "store"), null);
  assert.equal(ownListingOffer(result, asin, "other-market", "store"), null);
  assert.equal(ownListingOffer(result, asin, marketplace, null), null);
  assert.equal(ownListingOffer({ ...result, Offers: [{ SellerId: "store" }] }, asin, marketplace, "store"), null);
});

const snapshot: CaseDataSnapshot = {
  collectedAt: new Date().toISOString(), listingInquiry: listing, decision: inquiryDecision(listing, false),
  items: (["M1", "M2"] as const).map(key => ({ key, present: true, fact: "fact", factRu: "факт", tried: [{ source: "Gmail", ok: true }] })),
};
test("a presale reply can be reviewed with verified mail and history; a missing order in other cases still blocks", () => {
  assert.deepEqual(missingKeys(snapshot), []);
  assert.equal(nextStep(snapshot), "READY");
  assert.doesNotThrow(() => assertGeneratedDecisionEvidence(JSON.stringify(snapshot)));
  assert.equal(nextStep({ ...snapshot, items: snapshot.items.slice(0, 1) }), "OWNER");
  assert.notEqual(nextStep({ ...snapshot, listingInquiry: undefined }), "READY");
  assert.notEqual(nextStep({ ...snapshot, decision: { ...snapshot.decision!, ready: false } }), "READY");
  assert.notEqual(factsFingerprint(snapshot), factsFingerprint({ ...snapshot, listingInquiry: { ...listing, asin: "B000000456" } }));
  const card = buildCardSummary({ caseDataJson: JSON.stringify(snapshot) });
  assert.equal(card.listingInquiry?.asin, asin);
  assert.ok(card.details.facts.some(x => x.value === "$21.00" && x.sources.includes("Сообщение покупателя")));
});

test("the draft distinguishes the buyer's quote from the seller's verified terms and requires an identified automatic target", () => {
  const unknown = inquiryDraft(listing);
  assert.match(unknown.en, /\$21\.00 delivery fee you see/);
  assert.doesNotMatch(unknown.en, /our offer for this item without the Prime badge|lists shipping for our offer at|order (ID|number)|refund/i);
  const known = inquiryDraft({ ...listing, offer: { prime: false, shippingUsd: 18 } });
  assert.match(known.en, /currently lists shipping for our offer at \$18\.00/);
  for (const draft of [known, unknown]) { assert.match(draft.ru, /Prime/); assert.doesNotThrow(() => assertSendPolicy(draft.en, null)); }
  assert.throws(() => assertSendTarget("auto", null), /manual/);
  assert.doesNotThrow(() => assertSendTarget("auto", null, "11111111-1111-1111-1111-111111111111"));
  assert.doesNotThrow(() => assertSendTarget("manual", null));
});
