import { assertCaseOpen, assertReplyCurrent, loadQueueSources, openSiblings } from "./case-queue";
import { assertSendPolicy } from "./reply-policy";
import { offersMoney } from "./two-options";
export { offersMoney } from "./two-options";
import { ACTIVE_CS_STORES, assertActiveCsStore } from "./config";
/**
 * Telegram approval cards for Customer Hub (topic 42). The hub writes cards;
 * Jackie publishes them with inline buttons and relays the owner's press and
 * comment back through cardAction(). Owner corrections are stored append-only
 * in CsOwnerRule and injected into every later analysis.
 */
import { prisma } from "@/lib/prisma";
import { enqueueSendTask, normalizeBody, setSendMode, type SendMode } from "./cs-tasks";
import { autoSendState, sendTransportEnabled } from "./send-verification";
import { wakeCustomerHubSender } from "./send-wake";
import type { ApprovalAttempt } from "./approval-history";
import { learnOwnerReply, ownerRuleId } from "./owner-learning";
import { ALERT_CARD_MESSAGE_ID, urgencyOf } from "./inbox-watch";

/**
 * Cards to post, only for active stores. Alert cards are never returned
 * (owner, 2026-11-06: reminders go out as a digest instead).
 * Every reply card carries `urgency` (overdue / due_soon / card_stale / ok),
 * its Amazon deadline and hours left (owner, 2026-11-01).
 *
 * A card is posted while its case is open per case-queue.ts: mail is the
 * signal, the Seller Central screen only annotates (owner, 2026-11-29).
 */
export async function pendingCards(limit = 10) {
  const rows = await prisma.csCard.findMany({
    where: { status: "PENDING", buyerMessageId: { not: ALERT_CARD_MESSAGE_ID } },
    orderBy: { createdAt: "asc" },
    // Cards of cases answered meanwhile are skipped below; over-fetch so
    // they cannot crowd out the actionable ones.
    take: limit * 5,
  });
  if (!rows.length) return [];
  const messages = await prisma.buyerMessage.findMany({
    where: { id: { in: rows.map((r) => r.buyerMessageId) }, storeIndex: { in: ACTIVE_CS_STORES } },
  });
  const src = await loadQueueSources();
  const now = new Date();
  const out: unknown[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    const card = JSON.parse(r.cardJson);
    if (card.kind === "alert") continue;
    const message = messages.find((m) => m.id === r.buyerMessageId);
    if (!message) continue;
    if (card.kind === "info") {
      out.push(card);
      continue;
    }
    let evidence;
    try {
      evidence = await assertCaseOpen(message, src);
    } catch {
      continue;
    }
    // Same clock as the queue: the oldest unanswered message of the case.
    const u = urgencyOf({ receivedAt: (await openSiblings(message))[0].at, now, card: r, covered: true });
    out.push({
      ...card,
      urgency: u.level,
      urgencyFlags: u.flags,
      deadline: u.deadline,
      hoursLeft: u.hoursLeft,
      queueSource: evidence.source,
      screenCheck: evidence.screen,
    });
  }
  return out;
}

export async function markPublished(cardId: string, telegramMessageId: string) {
  const card = await prisma.csCard.findUniqueOrThrow({ where: { id: cardId } });
  if (JSON.parse(card.cardJson).kind !== "info") {
    const m = await prisma.buyerMessage.findUniqueOrThrow({ where: { id: card.buyerMessageId } });
    await assertCaseOpen(m);
  }
  const res = await prisma.csCard.updateMany({
    where: { id: cardId, status: "PENDING" },
    data: { status: "PUBLISHED", telegramMessageId, publishedAt: new Date() },
  });
  if (res.count !== 1) throw new Error(`Card ${cardId} is not PENDING`);
  return { ok: true };
}

/** The card's facts moved on since it was written: it is rebuilt, not approved. */
export class CardOutdated extends Error {
  constructor(public messageId: string, message: string) {
    super(message);
  }
}

export const ASK_COMMENT_RU =
  "Что именно не так и как бы вы ответили? Ответьте на карточку голосом или текстом — я сохраню это как правило и пересоберу ответ.";

export interface CardActionResult {
  ok: boolean;
  /** approve → the queued SEND task. */
  taskId?: string;
  /** approve → what happens next, for the owner (auto-send or by hand). */
  noteRu?: string;
  /** approve / send_mode → who sends this reply. */
  sendMode?: SendMode;
  replacementCardId?: string;
  /** wrong/rework without a comment → ask the owner this, then call again with the comment. */
  askOwnerRu?: string;
  /** wrong/rework with a comment → re-run processCase(messageId) in the background. */
  reprocessMessageId?: string;
  ownerInstruction?: string;
}

/** The ready variant of the card whose reply is exactly the approved text, if any. */
function pickedVariant(cardJson: string, shown: string): { labelEn: string; headlineRu: string; refund?: boolean } | null {
  try {
    const variants = (JSON.parse(cardJson) as { variants?: Array<{ labelEn: string; headlineRu: string; draftEn: string; refund?: boolean }> }).variants || [];
    return variants.find((v) => normalizeBody(v.draftEn) === shown) ?? null;
  } catch {
    return null;
  }
}

/** The card's own reply is a money offer (the owner-instructed offer) and the approved text is that reply. */
function mainOffersMoney(cardJson: string, shown: string): boolean {
  try {
    const p = JSON.parse(cardJson) as { mainRefund?: boolean; draftEn?: string };
    return Boolean(p.mainRefund) && normalizeBody(p.draftEn || "") === shown;
  } catch {
    return false;
  }
}

async function sendNoteRu(mode: SendMode): Promise<string> {
  if (mode === "manual") return "Ответ утверждён. Отправьте этот текст сами в Seller Central — хаб закроет обращение, когда придёт письмо-подтверждение Amazon.";
  const auto = await autoSendState(prisma).catch(() => null);
  if (!auto) return "Ответ утверждён и поставлен в очередь на автоотправку.";
  return auto.executorLive
    ? "Ответ утверждён. Ответ поставлен в очередь на отправку. Отправщик работает круглосуточно и первым берёт ответ с ближайшим сроком."
    : "Ответ утверждён и стоит в очереди на автоотправку. Отправщик на VPS сейчас не на связи — ответ уйдёт, как только он заработает.";
}

/**
 * The owner changes who sends an approved reply: "auto" hands it to the VPS
 * sender (a fresh approval of the same text), "manual" takes it back.
 */
export async function cardSendMode(cardId: string, mode: SendMode, actor: string, approvalAttempt?: ApprovalAttempt): Promise<CardActionResult> {
  const card = await prisma.csCard.findUnique({ where: { id: cardId } });
  if (!card) throw new Error(`Card ${cardId} not found`);
  if (card.status !== "APPROVED") throw new Error(`Card ${cardId} is ${card.status} — only an approved reply has a send mode`);
  const latest = await prisma.csCard.findFirst({ where: { buyerMessageId: card.buyerMessageId }, orderBy: { version: "desc" }, select: { id: true } });
  if (latest?.id !== cardId) throw new Error("A newer card replaced this one — decide on the latest card");
  const task = await prisma.csTask.findFirst({ where: { cardId, kind: "SEND" }, orderBy: { updatedAt: "desc" } });
  if (!task) throw new Error("This card has no send task — approve the reply again");
  const m = await prisma.buyerMessage.findUnique({ where: { id: card.buyerMessageId } });
  if (!m) throw new Error("Buyer message not found");
  assertActiveCsStore(m.storeIndex);
  // The task must still carry the text the card shows as approved.
  if (normalizeBody(m.editedResponse || m.suggestedResponse || "") !== normalizeBody(String(JSON.parse(task.payloadJson).body))) throw new Error("The reply text changed after the approval — approve it again");
  const changed = await setSendMode(task.id, mode, actor, prisma, assertReplyCurrent, approvalAttempt);
  if (mode === "auto") await wakeCustomerHubSender();
  return { ok: true, taskId: changed.id, sendMode: mode, noteRu: await sendNoteRu(mode) };
}

export async function cardAction(
  cardId: string,
  action: "approve" | "wrong" | "rework",
  comment: string | null,
  actor: string,
  /**
   * Owner, topic 42, 2026-10-25: approve with an EXACT reply text. When set, it
   * becomes the message's editedResponse and the SEND task carries it verbatim
   * (no regeneration/scrub). For wrong/rework it creates a corrected approval card.
   */
  overrideText?: string | null,
  ownerRefundAuthorized = false,
  /**
   * Owner, 2026-11-29: who sends the approved reply — "auto" = the VPS sender,
   * "manual" = he pastes it into Seller Central himself. Not given = manual:
   * nothing is sent automatically unless he chose it for this very reply.
   */
  sendMode?: SendMode,
  /**
   * The reply text as it stood on the owner's screen when he pressed Approve.
   * Exactly this text is approved: if it differs from the stored reply it
   * becomes his edit; the queued task must carry it or the approval fails.
   */
  shownText?: string | null,
  draftToRevise?: string | null,
  approvalAttempt?: ApprovalAttempt
): Promise<CardActionResult> {
  const card = await prisma.csCard.findUnique({ where: { id: cardId } });
  if (!card) throw new Error(`Card ${cardId} not found`);
  if (card.buyerMessageId === ALERT_CARD_MESSAGE_ID) throw new Error(`Card ${cardId} is an alert — it has no buttons`);
  // Information cards (cancellation before shipment on an answered case,
  // 2026-11-02) have no buttons: approving one would re-send to the buyer.
  if (/"kind":"info"/.test(card.cardJson)) throw new Error(`Card ${cardId} is information only — it has no buttons`);
  if (!["PENDING", "PUBLISHED", "WRONG", "REWORK"].includes(card.status))
    throw new Error(`Card ${cardId} is ${card.status} — act on the latest version`);
  if (["WRONG", "REWORK"].includes(card.status) && card.ownerComment?.trim())
    throw new Error("Changes have already been requested on this version. Review the next draft.");
  let m = await prisma.buyerMessage.findUnique({ where: { id: card.buyerMessageId } });
  if (!m) throw new Error("Buyer message not found");
  assertActiveCsStore(m.storeIndex);

  if (action === "approve") {
    const mode: SendMode = sendMode ?? "manual";
    if (mode === "auto" && !(await sendTransportEnabled(prisma))) throw new Error("Auto-send is switched off — turn it on, or approve and send the reply yourself");
    // Facts older than the send gate allows are checked again here, so a card
    // read in the evening can still be approved: the same facts → it stands;
    // new scans → it is rebuilt and the owner reads the new one.
    const { refreshCardEvidence } = await import("./cs-pipeline");
    const freshness = await refreshCardEvidence(m.id, cardId);
    if (freshness === "changed") throw new CardOutdated(m.id, "The facts changed since this card was written (the tracking moved on). The hub is rebuilding the card — it will be here in about a minute.");
    if (freshness === "unavailable") throw new Error("The facts could not be re-checked just now — a data source did not answer. Try again in a minute.");
    if (freshness === "refreshed") {
      const again = await prisma.csCard.findUnique({ where: { id: cardId } });
      m = await prisma.buyerMessage.findUnique({ where: { id: card.buyerMessageId } });
      if (!again || !m) throw new Error("Card not found after the facts were re-checked");
      // Another approval may have gone through while the facts were being
      // collected: an already decided card is not a state to approve from.
      if (again.status !== card.status || !["PENDING", "PUBLISHED", "WRONG", "REWORK"].includes(again.status)) throw new Error(`Card ${cardId} is ${again.status} — it was decided meanwhile; refresh the case`);
      Object.assign(card, again);
    }
    // Open, and still the buyer's latest word — by the hub's rows and by mail,
    // which can know of a follow-up before the hub has taken it in.
    await assertReplyCurrent(m);
    const stored = normalizeBody(m.editedResponse || m.suggestedResponse || "");
    const shown = normalizeBody(shownText ?? overrideText ?? stored);
    if (!shown) throw new Error("No reply text to approve");
    const ownerEdited = shown !== normalizeBody(m.suggestedResponse || "");
    // One of the hub's own ready variants, picked with a click: his choice of
    // decision, recorded as such — not an edit of the wording.
    const variant = pickedVariant(card.cardJson, shown);
    // Money offered to a buyer — any amount, in any of the hub's wordings — is
    // approved only with the owner's explicit authorization of THIS text.
    if ((variant?.refund || offersMoney(shown) || mainOffersMoney(card.cardJson, shown)) && !ownerRefundAuthorized)
      throw new Error("This reply offers money: tick the box to authorize the refund it names, then approve");
    assertSendPolicy(shown, m.orderTotal, ownerRefundAuthorized);
    if (shown !== stored) m = { ...m, editedResponse: shown, editedResponseRu: null };
    const task = await enqueueSendTask(m, {
      approvedBy: `owner via ${actor}`, cardId, ownerRefundAuthorized, sendMode: mode, expectedBody: shown,
      approvalAttempt, cardDecision: { status: card.status, updatedAt: card.updatedAt, comment },
    });
    // Dispatch the durable approval before learning from the edit or loading the UI note.
    if (mode === "auto") await wakeCustomerHubSender();
    // The approval stands from here on: the record of how it was made must
    // not be able to undo it.
    try {
      if (variant) await prisma.csCard.update({ where: { id: cardId }, data: { ownerComment: [comment, `Выбран вариант: ${variant.labelEn}`].filter(Boolean).join(" · ") } });
      await learnOwnerReply(m, shown, cardId, variant ? `${comment ? `${comment}. ` : ""}Владелец выбрал готовый вариант решения: ${variant.headlineRu}` : comment, variant ? false : ownerEdited);
    } catch (e) {
      console.error("[customer-hub] approval recorded, its audit note failed:", e);
    }
    return { ok: true, taskId: task.id, sendMode: mode, noteRu: await sendNoteRu(mode) };
  }

  const text = (comment || "").trim();
  if (!text) return { ok: true, askOwnerRu: ASK_COMMENT_RU };
  await assertReplyCurrent(m);
  const payload = JSON.parse(card.cardJson);
  payload.feedbackDraftEn = draftToRevise || m.editedResponse || m.suggestedResponse || payload.draftEn || payload.feedbackDraftEn || "";
  const problemType = m.problemType;
  const kind = action === "wrong" ? "correction" : "rework";
  const ruleId = ownerRuleId(cardId, kind, text);
  // A committed request always has both its exact base draft and its feedback,
  // even if the background worker is interrupted before it starts.
  await prisma.$transaction(async tx => {
    const marked = await tx.csCard.updateMany({
      where: { id: cardId, status: card.status, updatedAt: card.updatedAt },
      data: { status: action === "wrong" ? "WRONG" : "REWORK", decision: action, decidedAt: new Date(), ownerComment: text, cardJson: JSON.stringify(payload) },
    });
    if (marked.count !== 1) throw new Error("This card changed while you were deciding — refresh the case and decide again");
    await tx.csOwnerRule.upsert({ where: { id: ruleId }, update: {}, create: { id: ruleId, text, problemType, cardId, kind } });
  });
  if (overrideText?.trim()) {
    const { setApprovedReply } = await import("./cs-pipeline");
    const replacement = await setApprovedReply(m.id, overrideText.trim());
    return { ok: true, replacementCardId: replacement.cardId };
  }
  return { ok: true, reprocessMessageId: m.id, ownerInstruction: text };
}

/**
 * Owner explicitly marks a case as already handled in Seller Central (e.g. answered
 * directly or marked "No response needed"). Never sends anything to a buyer; cancels
 * any non-claimed send tasks so nothing can double-send.
 */
export async function markHandledInSellerCentral(cardId: string, actor: string): Promise<{ ok: true; closedIds: string[] }> {
  const card = await prisma.csCard.findUnique({ where: { id: cardId } });
  if (!card) throw new Error(`Card ${cardId} not found`);
  const m = await prisma.buyerMessage.findUnique({ where: { id: card.buyerMessageId } });
  if (!m) throw new Error("Buyer message not found");
  assertActiveCsStore(m.storeIndex);
  const siblings = await openSiblings(m);
  const ids = [...new Set([m.id, ...siblings.map((s) => s.id)])];
  const note = `Закрыто владельцем (${actor}): уже обработано в Seller Central`;
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.csTask.findFirst({ where: { buyerMessageId: { in: ids }, kind: "SEND", status: "CLAIMED" } });
    if (claimed) throw new Error("The VPS agent is actively sending a reply right now — wait for its report first");
    await tx.buyerMessage.updateMany({
      where: { id: { in: ids }, responseSentAt: null },
      data: { status: "RESOLVED", caseStage: "CLOSED", resolution: note },
    });
    await tx.csCard.updateMany({
      where: { buyerMessageId: { in: ids }, status: { in: ["PENDING", "PUBLISHED", "WRONG", "REWORK", "APPROVED"] } },
      data: { status: "SUPERSEDED", ownerComment: note },
    });
    await tx.csTask.updateMany({
      where: { buyerMessageId: { in: ids }, status: { in: ["QUEUED", "MANUAL", "FAILED", "BLOCKED", "UNKNOWN"] } },
      data: { status: "CANCELLED", error: note },
    });
  });
  return { ok: true, closedIds: ids };
}
