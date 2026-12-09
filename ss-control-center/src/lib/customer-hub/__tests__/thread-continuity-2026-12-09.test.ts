import test from "node:test";
import assert from "node:assert/strict";
import { formatConversationHistory } from "../message-analyzer";

test("formatConversationHistory preserves full prior offers beyond 200 chars and includes order continuity rules", () => {
  const offerReply =
    "Hi Jason,\n\nThank you for keeping the original packaging. We understand you'd like to return the order for a full refund, and that option is still available.\n\n" +
    "Since only half of the sandwiches were what you ordered, would you be willing to keep everything and receive a 50% refund ($57.85) to your original payment method? " +
    "If that works for you, please reply here and we'll issue the partial refund. If you'd still prefer to return the order, we'll help you with the next steps.\n\nBest regards,\nSalutem Solutions";

  assert.ok(offerReply.length > 400, "fixture must exceed old 200-char cutoff");

  const out = formatConversationHistory(
    [
      { date: "2026-11-25", direction: "incoming", text: "Only got half of my package in the mail.", action: null },
      { date: "2026-11-30", direction: "outgoing", text: offerReply, action: null },
      { date: "2026-12-08", direction: "incoming", text: "I would like a 60% back", action: null },
    ],
    "114-9973587-4401856"
  );

  assert.match(out, /PREVIOUS MESSAGES FOR ORDER 114-9973587-4401856/);
  assert.ok(out.includes("receive a 50% refund ($57.85)"), "must keep full 50% offer text past 200 chars");
  assert.ok(out.includes("CONVERSATION CONTINUITY RULES"), "must instruct model to maintain order continuity");
  assert.ok(out.includes("strictly to ORDER 114-9973587-4401856"), "must scope history to exact order ID");
});

test("formatConversationHistory returns empty string when there is no prior history", () => {
  assert.equal(formatConversationHistory([], "114-9973587-4401856"), "");
});

test("formatConversationHistory preserves newest turns intact when mega-thread exceeds total char budget", () => {
  const longTurn = "A".repeat(1400);
  const history = Array.from({ length: 12 }, (_, idx) => ({
    date: `2026-11-${String(idx + 1).padStart(2, "0")}`,
    direction: idx % 2 === 0 ? "incoming" : "outgoing",
    text: idx === 11 ? "FINAL OFFER: 50% refund ($42.34) issued." : `Turn ${idx}: ${longTurn}`,
    action: null,
  }));

  const out = formatConversationHistory(history, "114-0000000-0000001");
  assert.ok(out.includes("FINAL OFFER: 50% refund ($42.34) issued."), "newest turn must remain intact");
  assert.match(out, /earlier messages omitted:/, "oldest turns should be trimmed with an explicit marker");
});
