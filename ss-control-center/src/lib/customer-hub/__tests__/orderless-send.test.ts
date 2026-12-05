import assert from "node:assert/strict";
import test from "node:test";
import { originalCaseKey, parseOrderlessReceipt } from "../gmail-parser";
import { matchesOrderlessReceipt } from "../answered";
import { replaceEarlierSends } from "../cs-tasks";
import { bodyHash, claimMark, verifySentEvidence } from "../send-verification";

const key = "11111111-2222-3333-4444-555555555555";
const other = "22222222-2222-3333-4444-555555555555";
const mailbox = "seller@example.test";
const body = "Hello Buyer,\n\nThe selected offer shows its delivery options at checkout.";
const destination = (value = key) => `https://sellercentral.amazon.com/messaging/inbox?cc=${value}&fi=all`;
const button = (url: string) => `<a href="https://sellercentral.amazon.com/nms/sellermobile/redirect/example?u=${Buffer.from(url).toString("base64url")}">View Message</a>`;
const html = (link: string, words = "Question") => `<table><tr><th><pre>${words}</pre></th></tr></table><table><tr><td>${link}</td></tr></table>`;
function envelope(content: string, sender = "Buyer <relay@marketplace.amazon.com>", auth = "mx.google.com; dmarc=pass header.from=amazon.com") {
  return {mimeType: "text/html", headers: [
    {name: "From", value: sender}, {name: "Authentication-Results", value: auth}, {name: "Delivered-To", value: mailbox},
  ], body: {data: Buffer.from(content).toString("base64url")}};
}

test("orderless destination must come from the one signed Amazon action for this mailbox", () => {
  const action = button(destination());
  const original = envelope(html(action));
  assert.equal(originalCaseKey(original, mailbox), key);
  assert.equal(originalCaseKey(original, "other@example.test"), null);
  assert.equal(originalCaseKey(envelope(html(action), "Buyer <buyer@example.test>"), mailbox), null);
  assert.equal(originalCaseKey(envelope(html(action), undefined, "mx.google.com; dmarc=fail header.from=amazon.com"), mailbox), null);
  for (const content of [html("", action), html(action, button(destination(other))), html(button(destination() + "&cc=" + other)), html(button(destination().replace("amazon.com", "amazon.com.example.test"))), html(button(destination("invalid")))]) {
    assert.equal(originalCaseKey(envelope(content), mailbox), null);
  }
});

test("an unresolved send for an earlier notification blocks another one in the same Amazon conversation", async () => {
  let writes = 0;
  const m = {id: "later", amazonOrderId: null, storeIndex: 1, gmailThreadId: "another-gmail-thread"} as Parameters<typeof replaceEarlierSends>[0];
  const db = {buyerMessage: {findMany: async () => [{id: "later"}]}, csTask: {
    findMany: async ({where}: {where: {storeIndex: number; amazonOrderId: unknown; OR: object[]}}) => {
      assert.equal(where.storeIndex, 1);
      assert.equal(where.amazonOrderId, null);
      assert.ok(where.OR.some(x => JSON.stringify(x).includes(key)));
      return [{id: "prior", buyerMessageId: "earlier", status: "UNKNOWN"}];
    }, updateMany: async () => { writes++; },
  }} as unknown as Parameters<typeof replaceEarlierSends>[3];
  await assert.rejects(() => replaceEarlierSends(m, JSON.stringify({caseKey: key}), undefined, db), /Prior send prior/);
  assert.equal(writes, 0);
});

test("the orderless permit and screen observation must both identify the approved conversation", () => {
  const now = new Date(), sentAt = new Date(+now - 1000).toISOString();
  const permit = {id: "p", claim: claimMark("token"), issuedAt: new Date(+now-2000).toISOString(), expiresAt: new Date(+now+20000).toISOString(), caseKey: key, bodySha256: bodyHash(body)};
  const task = {storeIndex: 1, amazonOrderId: null, payloadJson: JSON.stringify({caseKey: key, body}), claimedAt: new Date(+now-5000), claimedBy: "vps#token", resultJson: JSON.stringify({permit})};
  const proof = {source: "seller_central_screen", method: "uia_read", storeIndex: 1, caseKey: key, bodySha256: bodyHash(body),
    observedAt: now.toISOString(), sentAt, permit: "p", sellerMessageVisible: true, processingResponse: false, afterReload: true, followsBuyerMessage: true, evidenceRef: "thread-read"};
  assert.doesNotThrow(() => verifySentEvidence(task, {sentVerification: proof}, now));
  for (const change of [{caseKey: other}, {caseKey: undefined}, {orderId: "111-1111111-1111111"}, {bodySha256: "wrong"}]) {
    assert.throws(() => verifySentEvidence(task, {sentVerification: {...proof, ...change}}, now));
  }
  assert.throws(() => verifySentEvidence({...task, resultJson: JSON.stringify({permit: {...permit, caseKey: other}})}, {sentVerification: proof}, now));
});

test("a separate Gmail receipt needs the exact approved body and the matching permitted click", () => {
  const at = new Date();
  const content = `Here is a copy of the e-mail. ------------- Begin message -------------${body}------------- End message -------------`;
  const payload = envelope(content, "Amazon <donotreply@amazon.com>");
  payload.headers.push({name: "Subject", value: "Your e-mail to Buyer"}, {name: "Date", value: at.toUTCString()});
  const receipt = parseOrderlessReceipt({id: "receipt", threadId: "separate", payload}, mailbox)!;
  assert.ok(receipt);
  assert.equal(parseOrderlessReceipt({id: "x", payload: {...payload, body: envelope("Order ID: 111-1234567-1234567 " + content).body}}, mailbox), null);
  const message = {gmailThreadId: "inbound", customerName: "Buyer", receivedAt: new Date(+at-600000), createdAt: new Date(+at-600000)};
  const report = {phase: "verify", sendClickedAt: new Date(+at-15000).toISOString(), permitIssued: {caseKey: key, bodySha256: bodyHash(body)}};
  const task = {payloadJson: JSON.stringify({caseKey: key, body}), approvedAt: new Date(+at-180000), resultJson: JSON.stringify(report)};
  assert.equal(matchesOrderlessReceipt(receipt, task, message), true);
  assert.equal(matchesOrderlessReceipt(receipt, {...task, resultJson: null}, message), false);
  assert.equal(matchesOrderlessReceipt({...receipt, body: body + " extra"}, task, message), false);
  assert.equal(matchesOrderlessReceipt(receipt, {...task, resultJson: JSON.stringify({...report, permitIssued: {...report.permitIssued, caseKey: other}})}, message), false);
  assert.equal(matchesOrderlessReceipt(receipt, task, {...message, receivedAt: new Date(+at+600000)}), false);
});
