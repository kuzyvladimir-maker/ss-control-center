/** The command center's own note to the owner (no agent in between). */
import test from "node:test";
import assert from "node:assert/strict";
import { cardNoteHtml, caseUrl, etHour, DIGEST_HOURS_ET } from "../owner-notify";

const now = new Date("2026-11-29T20:00:00Z");
const card = { cardId: "c1", buyerMessageId: "m 1", orderId: "114-9973587-4401856", deadline: "2026-11-26T17:21:00Z", hoursLeft: -74.6 };

test("the note names the buyer, the order, the deadline and links to the case", () => {
  const text = cardNoteHtml(card, "Jason <b>", now);
  assert.match(text, /нужно ваше решение/);
  assert.match(text, /Jason &lt;b&gt; · 114-9973587-4401856/);
  assert.match(text, /просрочено на 75 ч/);
  assert.ok(text.includes(`<a href="${caseUrl("m 1")}">`));
  assert.ok(caseUrl("m 1").endsWith("/customer-hub?message=m%201"));
});

test("time left is shown before the deadline; info cards are labelled as information", () => {
  const soon = cardNoteHtml({ ...card, deadline: "2026-11-30T01:00:00Z" }, null, now);
  assert.match(soon, /Ответить до .* ET \(осталось 5 ч\)/);
  assert.match(soon, /Покупатель · /);
  assert.match(cardNoteHtml({ ...card, kind: "info" }, "Jason", now), /информация по обращению/);
});

test("reminder hours are Eastern and DST-proof", () => {
  assert.equal(etHour(new Date("2026-11-29T14:00:00Z")), 9);  // EST
  assert.equal(etHour(new Date("2026-07-01T13:00:00Z")), 9);  // EDT
  assert.equal(etHour(new Date("2026-11-30T05:00:00Z")), 0);
  assert.deepEqual(DIGEST_HOURS_ET, [9, 13, 17, 21]);
});
