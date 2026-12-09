import { refundParagraph, revisedRefund, sameOfferTerms, type CaseRevision, type RevisedRefund } from "./case-revision";
import { assertCaseOpen, openSiblings } from "./case-queue";
import { createHash } from "node:crypto";
import { transitFacts } from "./transit";
import { decisionPrompt } from "./decision-facts";
import { learnOwnerReply } from "./owner-learning";
import { assertActiveCsStore } from "./config";
/**
 * Customer Hub case pipeline (owner design, 2026-10-20 — topic 42):
 *
 *   collect minimum data (case-data.ts, source chains)
 *     → missing & Seller Central can help → LOOKUP task for the account VPS
 *     → still missing after that          → card to the owner with a Russian
 *                                            "searched / where / missing" note
 *     → complete                          → analysis with verified facts and
 *                                            owner corrections → card
 *   card (Telegram topic 42, published by Jackie)
 *     approve → SEND task for the account VPS (Seller Central Buyer-Seller
 *               Messaging) → agent reports DONE / FAILED / UNKNOWN
 *     wrong / rework + owner comment → CsOwnerRule (append-only) → new card
 *
 * Nothing here talks to a buyer. Sending happens only on the VPS, only for an
 * owner-approved card (or an autopilot-approved one once the owner turns the
 * autopilot on). docs/wiki/customer-hub-vps-send.md
 */
import { prisma } from "@/lib/prisma";
import { analyzeMessage, type AnalysisInput } from "./message-analyzer";
import { translateText } from "./translator";
import { collectCaseData, type ThreadEntry } from "./case-data";
import {
  MINIMUM,
  exhaustedNoteRu,
  factsForPrompt,
  missingKeys,
  nextStep,
  type CaseDataSnapshot,
} from "./case-data-gate";
import { runAutosend } from "./autosend-runner";
import { FACT_LABEL_RU, renderCardText, verdictFromBrief } from "./card-format";
import { cancelAlertRu, cancelFactRu, easternDay } from "./cancel-rules";
import { buildOffer, offerBriefRu, ourErrorClaimed, wantsTwoOptions, type Offer } from "./two-options";
import { splitDecision } from "./card-summary";
import { productPhoto } from "./product-photo";
import { requestsPhotos } from "./reply-policy";
import { inquiryDraft } from "./listing-inquiry";
import { standardIssuedReply } from "./accepted-refund";
import { STALE_EVIDENCE, evidenceOnlyStale, factsFingerprint } from "./decision-send-gate";
export { enqueueSendTask } from "./cs-tasks";

type Msg = NonNullable<Awaited<ReturnType<typeof prisma.buyerMessage.findUnique>>>;

function parseSnapshot(json: string | null): CaseDataSnapshot | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as CaseDataSnapshot;
  } catch {
    return null;
  }
}

function analysisInput(
  m: Msg,
  history: ThreadEntry[],
  caseFacts: string,
  extra?: string,
  flags?: { hasAtozClaim?: boolean; hasNegativeFeedback?: boolean }
): AnalysisInput {
  let events: AnalysisInput["trackingEvents"] = [];
  try {
    events = m.trackingEvents ? JSON.parse(m.trackingEvents) : [];
  } catch {
    events = [];
  }
  const transit = transitFacts(events);
  return {
    customerMessage: m.customerMessage || "",
    customerName: m.customerName,
    language: m.language,
    storeName: m.storeName,
    channel: m.channel === "Walmart" ? "Walmart" : "Amazon",
    amazonOrderId: m.amazonOrderId,
    orderDate: m.orderDate,
    orderTotal: m.orderTotal,
    product: m.product,
    productType: m.productType,
    carrier: m.carrier,
    service: m.service,
    trackingNumber: m.trackingNumber,
    trackingStatus: m.trackingStatus,
    shipDate: transit.firstCarrierScan?.slice(0, 10) || null,
    promisedEdd: m.promisedEdd,
    actualDelivery: transit.delivered?.slice(0, 10) || null,
    daysInTransit: transit.daysInTransit,
    daysLate: m.daysLate,
    requestedShippingService: m.requestedShippingService,
    actualShippingService: m.actualShippingService,
    shippingMismatch: m.shippingMismatch,
    carrierEstimatedDelivery: m.carrierEstimatedDelivery,
    trackingEvents: events,
    boughtThroughVeeqo: m.boughtThroughVeeqo,
    claimsProtected: m.claimsProtected,
    shippedOnTime: m.shippedOnTime,
    messageNumber: history.filter((h) => h.who !== "us" && !h.notice).length + 1,
    conversationHistory: history.map((h) => ({
      date: h.at.slice(0, 10),
      direction: h.who === "us" ? "outgoing" : "incoming",
      text: h.text,
      action: null,
    })),
    hasAtozClaim: Boolean(flags?.hasAtozClaim),
    hasNegativeFeedback: Boolean(flags?.hasNegativeFeedback),
    caseFacts,
    extraInstruction: extra,
  } as AnalysisInput;
}

// ── Tasks ─────────────────────────────────────────────────────────────

async function enqueueLookupTask(m: Msg, snap: CaseDataSnapshot) {
  const need = missingKeys(snap);
  const idempotencyKey = `lookup:${m.id}:${need.join(",")}`;
  const existing = await prisma.csTask.findUnique({ where: { idempotencyKey } });
  if (existing) return existing;
  return prisma.csTask.create({
    data: {
      kind: "LOOKUP",
      storeIndex: m.storeIndex,
      amazonOrderId: m.amazonOrderId,
      buyerMessageId: m.id,
      payloadJson: JSON.stringify({
        need,
        needRu: need.map((k) => `${k}: ${MINIMUM[k].labelRu}`),
        instructionsRu:
          "ТОЛЬКО ЧТЕНИЕ. Seller Central на VPS этого аккаунта → заказ по номеру. Найти перечисленные данные (страница заказа: статус, состав, сумма, Ship by / Deliver by, трекинг; Buyer-Seller Messaging: вся переписка; возвраты/претензии). Ничего не нажимать, кроме навигации. Вернуть result как {\"M6\": \"текст найденного\", …} по ключам.",
      }),
      idempotencyKey,
    },
  });
}

// ── Cards ─────────────────────────────────────────────────────────────

function deadlineRu(received: Date): string {
  const due = new Date(received.getTime() + 24 * 3600_000);
  const left = Math.round((due.getTime() - Date.now()) / 3600_000);
  const fmt = due.toLocaleString("ru-RU", { timeZone: "America/New_York", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  return left > 0 ? `ответить до ${fmt} ET (осталось ~${left} ч)` : `срок ответа прошёл ${fmt} ET`;
}

export interface CardPayload {
  revision?: Pick<CaseRevision, "fromVersion" | "comment" | "scope">;
  promptAuditId?: string | null;
  evidenceHash?: string;
  draftSource?: string;
  cardId: string;
  version: number;
  /** "info": no buttons, nothing to send (owner decides off-card). */
  kind?: "info";
  /** Red line at the top of the card (cancellation before shipment). */
  alertRu?: string | null;
  /** Queue priority as data (Amazon relay / overdue) — nothing sorts on it yet. */
  priority?: { amazonRelay: boolean; overdue: boolean; hoursWaiting: number | null; rank: number } | null;
  buyerMessageId: string;
  store: string;
  storeIndex: number;
  orderId: string | null;
  deadlineRu: string;
  clientRu: string;
  clientOriginal: string;
  historyRu: string | null;
  dataRu: string[];
  missingRu: string | null;
  decisionRu: string;
  /** Russian translation of draftEn for the owner (never sent). */
  draftRu: string | null;
  /** What the card's own decision is, for the switch between variants (English, UI). */
  mainLabelEn?: string;
  /** The card's own reply names a refund: approving it needs the owner's explicit authorization. */
  mainRefund?: boolean;
  /** The amounts of the card's own offer, for the authorization line. */
  mainOffer?: { key: string; percent: number; partialAmount: number | null; fullAmount: number | null };
  /** What the owner must know about the card's own offer (a frozen order and a return, for one). */
  mainWarningsRu?: string[];
  /**
   * Other ready decisions for the same case — the owner picks one with a
   * click instead of a rework round (owner, 2026-11-29: "я предложил
   * альтернативное решение"). Each carries its own reply in both languages.
   */
  variants?: CardVariant[];
  draftEn: string;
  attachments: string[];
  buttons: Array<{ action: "approve" | "wrong" | "rework"; label: string; callbackData: string }>;
  textRu: string;
}

export interface CardVariant {
  key: string;
  labelEn: string;
  headlineRu: string;
  nextRu: string[];
  notSaidRu: string[];
  warningsRu: string[];
  draftEn: string;
  draftRu: string;
  /** The reply names money: the owner authorizes it when he approves. */
  refund: boolean;
  percent?: number;
  partialAmount?: number | null;
  fullAmount?: number | null;
}

/**
 * The listing title in full — only from the order line the facts carry, and
 * only for a one-item order. The message's own `product` field is a display
 * string cut to fit: a letter goes without a title rather than with that.
 */
function listingTitle(snap: CaseDataSnapshot): string | null {
  const lines = (snap.evidence as { orderLines?: Array<{ title?: string | null }> } | undefined)?.orderLines || [];
  return lines.length === 1 && lines[0].title?.trim() ? lines[0].title.trim() : null;
}

/** Rules that answer the complaint in their own way: the money offer is not put next to them. */
const NO_OFFER_PATTERNS = new Set(["PACK_SIZE_RULE", "PACK_SIZE_PHOTO", "BUYER_SATISFIED", "ACCEPTED_PARTIAL_REFUND", "FOOD_CHANGE_OF_MIND", "CANCEL_BEFORE_LABEL", "CANCEL_MESSAGE_HOLD", "CANCEL_MESSAGE_SHIPPED", "CANCEL_LABEL_HOLD", "MISSING_FACTS", "POLICY_CONFLICT"]);

/**
 * "Keep it or send it back" makes sense only for goods the buyer holds: the
 * parcel is delivered, and no rule of its own (pack size, cancellation,
 * satisfied buyer) already answers the message.
 */
function offerFits(snap: CaseDataSnapshot): boolean {
  return snap.decision?.delivery?.delivered === true && !NO_OFFER_PATTERNS.has(snap.decision?.pattern || "");
}

const asVariant = (o: Offer): CardVariant => ({
  key: o.key,
  labelEn: o.labelEn,
  headlineRu: o.headlineRu,
  nextRu: o.nextRu,
  notSaidRu: o.notSaidRu,
  warningsRu: o.warningsRu,
  draftEn: o.draftEn,
  draftRu: o.draftRu,
  refund: o.refund,
  percent: o.percent,
  partialAmount: o.partialAmount,
  fullAmount: o.fullAmount,
});

export async function createCard(
  m: Msg,
  snap: CaseDataSnapshot,
  a: {
    clientGistRu?: string | null;
    historyRu?: string | null;
    ownerBriefRu?: string | null;
    verdictRu?: string | null;
    pointsRu?: string[] | null;
    promptAuditId?: string | null;
    draftSource?: "verified_refund_acknowledgement" | "owner_revision";
  } | null,
  missingRu: string | null,
  /**
   * infoOnly (owner, 2026-11-02): an information card on a case that is
   * already answered — no buttons, no draft to send, the message's
   * caseStage is left as is.
   */
  opts: {
    infoOnly?: boolean;
    /** The card's own decision is this offer (the owner instructed it, or the facts call for it). */
    offer?: Offer;
    revision?: CaseRevision;
    revisedRefund?: RevisedRefund;
  } = {}
) {
  assertActiveCsStore(m.storeIndex);
  const queueEvidence = opts.infoOnly ? null : await assertCaseOpen(m);
  // The buyer may have written more than once. The deadline counts from the
  // oldest unanswered message; cards and queued replies prepared for the
  // earlier ones are retired — they were written before this message.
  const siblings = await openSiblings(m);
  const earlier = siblings.filter((s) => s.id !== m.id && s.at.getTime() <= (m.receivedAt || m.createdAt).getTime()).map((s) => s.id);
  if (!opts.infoOnly && earlier.length) {
    const note = "Покупатель написал снова; карточка пересобрана по новому сообщению";
    await prisma.csCard.updateMany({ where: { buyerMessageId: { in: earlier }, status: { in: ["PENDING", "PUBLISHED", "WRONG", "REWORK", "APPROVED"] } }, data: { status: "SUPERSEDED", ownerComment: note } });
    await prisma.csTask.updateMany({ where: { buyerMessageId: { in: earlier }, kind: "SEND", status: { in: ["QUEUED", "MANUAL"] } }, data: { status: "CANCELLED", error: note } });
  }
  const prev = await prisma.csCard.findMany({
    where: { buyerMessageId: m.id },
    orderBy: { version: "desc" },
    take: 1,
  });
  const version = (prev[0]?.version ?? 0) + 1;
  await prisma.csCard.updateMany({
    where: { buyerMessageId: m.id, status: { in: ["PENDING", "PUBLISHED", "WRONG", "REWORK"] } },
    data: { status: "SUPERSEDED" },
  });
  // A new card for the same message replaces whatever was approved on the
  // previous one: its reply must not go out, by the sender or by the owner
  // reading an old screen. (A reply an executor holds right now reports first;
  // the claim and the permit both refuse once this card exists.)
  if (!opts.infoOnly) {
    await prisma.csCard.updateMany({ where: { buyerMessageId: m.id, status: "APPROVED" }, data: { status: "SUPERSEDED", ownerComment: "Карточка пересобрана: утверждение прежней версии снято" } });
    await prisma.csTask.updateMany({ where: { buyerMessageId: m.id, kind: "SEND", status: { in: ["QUEUED", "MANUAL"] } }, data: { status: "CANCELLED", error: "Карточка пересобрана: утверждение прежней версии снято" } });
  }
  const original = (m.customerMessage || "").replace(/\s*View Message\s*$/i, "").trim();
  const clientRu = (
    a?.clientGistRu ||
    m.customerMessageRu ||
    (await translateText(original.slice(0, 1500), "en-ru").catch(() => null)) ||
    original.slice(0, 300)
  )
    // The stored translation keeps Amazon's "View Message" footer and its
    // blank lines.
    .replace(/\s*(View Message|Просмотреть сообщение)\s*$/i, "")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
  const card = await prisma.csCard.create({
    data: { buyerMessageId: m.id, version, cardJson: "{}" },
  });
  // Top line: the official-cancellation alert, or what the decision itself
  // needs from the owner (hold the shipment, a cancel message before the label).
  // Both lines are shown: the cancellation alert used to REPLACE the decision's
  // own line, which is where the card says that approving the reply commits the
  // owner to issue the refund in Seller Central himself.
  const alertRu =
    [snap.decision?.pattern === "CANCEL_BEFORE_LABEL" && snap.cancelRequest ? cancelAlertRu(snap.cancelRequest) : null, snap.decision?.alertRu]
      .filter(Boolean)
      .join(" · ") || null;
  const facts = snap.items
    .filter((i) => i.present && i.factRu && i.key !== "M1")
    .map((i) => ({ what: FACT_LABEL_RU[i.key] || i.key, value: `${i.factRu} [источник: ${i.tried.filter(t => t.ok).map(t => t.source).join("; ")}; ${snap.collectedAt}]` }));
  if (snap.evidence) facts.unshift({ what: "Обращение", value: `${snap.evidence.receivedAt}; ${snap.evidence.threadMode}; предыдущих сообщений покупателя: ${snap.evidence.previousBuyerMessages} [источник: Gmail receivedAt / подтверждённая история хаба]` });
  if (snap.cancelRequest) facts.push({ what: "Отмена", value: cancelFactRu(snap.cancelRequest) });
  // Rule E1 (2026-11-29): the promised date of the service we bought against
  // the real delivery — or a plain statement that the date is not known.
  if (snap.decision?.delivery) facts.push({ what: "Обещание сервиса", value: `${snap.decision.delivery.factRu} [источник: Shipping Labels / SP-API Orders / API перевозчика; ${snap.collectedAt}]` });
  if (snap.decision) facts.push({ what: "Правило", value: `${snap.decision.pattern}: ${snap.decision.rule}; обращение: ${snap.decision.threadMode}` });
  // Addendum of 2026-11-29: the facts the rules were chosen on — each one
  // known, or plainly said to be unknown (edit 20) — and the priority (edit 24).
  if (snap.decision?.factsRu?.length) facts.push({ what: "Факты правил", value: snap.decision.factsRu.join("; ") });
  const waitedHours = Math.round((Date.now() - siblings[0].at.getTime()) / 3600_000);
  const priority = snap.decision?.priority
    ? { ...snap.decision.priority, overdue: snap.decision.priority.overdue || waitedHours >= 24 }
    : null;
  if (priority && (priority.amazonRelay || priority.overdue))
    facts.push({
      what: "Приоритет",
      value: [priority.amazonRelay ? "обращение передано службой поддержки Amazon (ждут ответа за 48 ч)" : null, priority.overdue ? `ответ просрочен: ждёт ${Math.max(waitedHours, priority.hoursWaiting ?? 0)} ч` : null]
        .filter(Boolean)
        .join("; "),
    });
  for (const note of snap.decision?.notesRu || []) facts.push({ what: "Для вас", value: note });
  const payload: CardPayload = {
    cardId: card.id,
    ...(opts.revision ? { revision: { fromVersion: opts.revision.fromVersion, comment: opts.revision.comment, scope: opts.revision.scope } } : {}),
    ...(opts.revisedRefund ? {
      mainRefund: true,
      mainOffer: { key: opts.revisedRefund.keepReturnOption ? "two_options" : "partial_only", percent: opts.revisedRefund.percent, partialAmount: opts.revisedRefund.amount, fullAmount: opts.revisedRefund.fullAmount },
      mainWarningsRu: opts.revisedRefund.keepReturnOption && m.productType === "Frozen" ? ["Предложение допускает возврат замороженного заказа. Можно выбрать вариант без возврата товара."] : [],
    } : {}),
    evidenceHash: createHash("sha256").update(JSON.stringify(snap)).digest("hex"),
    promptAuditId: a?.promptAuditId ?? null,
    draftSource: m.editedResponse ? "owner_verbatim" : opts.infoOnly ? "information" : a?.draftSource ?? "analysis",
    version,
    ...(missingRu && opts.revision ? { feedbackDraftEn: opts.revision.draft } : {}),
    ...(opts.infoOnly ? { kind: "info" as const } : {}),
    alertRu,
    priority: priority
      ? { amazonRelay: priority.amazonRelay, overdue: priority.overdue, hoursWaiting: priority.hoursWaiting, rank: priority.overdue ? (priority.amazonRelay ? 0 : 1) : priority.amazonRelay ? 2 : 3 }
      : null,
    buyerMessageId: m.id,
    store: m.storeName,
    storeIndex: m.storeIndex,
    orderId: m.amazonOrderId,
    deadlineRu: deadlineRu(siblings[0].at),
    clientRu,
    clientOriginal: original,
    historyRu: a?.historyRu || null,
    // M1 is the buyer text itself — already shown as "Клиент".
    dataRu: facts.map((f) => f.value),
    missingRu,
    decisionRu: a?.ownerBriefRu || (missingRu ? "Решения нет: не хватает данных (см. выше)." : "—"),
    draftRu: null,
    draftEn: opts.infoOnly || missingRu ? "" : (m.editedResponse || m.suggestedResponse || "").trim(),
    attachments: [],
    buttons: opts.infoOnly || missingRu
      ? []
      : [
          { action: "approve", label: "Утвердить и отправить", callbackData: `cs:${card.id}:approve` },
          { action: "wrong", label: "Не так", callbackData: `cs:${card.id}:wrong` },
          { action: "rework", label: "Доработать", callbackData: `cs:${card.id}:rework` },
        ],
    textRu: "",
  };
  // Ready alternatives for "we sent the wrong thing" (owner ruling 2026-11-29,
  // two-options.ts): the offer in two shapes, one click away from the card's
  // own decision. Never on an information card or one without a reply.
  if (!opts.infoOnly && !missingRu && payload.draftEn) {
    const offerInput = { orderId: m.amazonOrderId, total: m.orderTotal, productTitle: listingTitle(snap), productType: m.productType, percent: opts.offer?.percent };
    const frozen = m.productType === "Frozen";
    if (opts.revisedRefund?.keepReturnOption && frozen && m.suggestedResponseRu) {
      const terms = opts.revisedRefund;
      const partial = { ...terms, keepReturnOption: false };
      payload.mainLabelEn = `Keep + ${terms.percent}% or return`;
      payload.variants = [{
        key: "partial_only", labelEn: `Keep + ${terms.percent}%, no return`,
        headlineRu: `Покупатель оставляет заказ и получает ${terms.percent}% его стоимости.`,
        nextRu: ["Оформить частичный возврат после согласия покупателя."], notSaidRu: [], warningsRu: [],
        draftEn: payload.draftEn.replace(refundParagraph(terms, "en"), refundParagraph(partial, "en")),
        draftRu: m.suggestedResponseRu.replace(refundParagraph(terms, "ru"), refundParagraph(partial, "ru")),
        refund: true, percent: terms.percent, partialAmount: terms.amount, fullAmount: terms.fullAmount,
      }];
    } else if (opts.offer) {
      payload.mainLabelEn = opts.offer.labelEn;
      payload.mainRefund = true;
      payload.mainOffer = { key: opts.offer.key, percent: opts.offer.percent, partialAmount: opts.offer.partialAmount, fullAmount: opts.offer.fullAmount };
      payload.mainWarningsRu = opts.offer.warningsRu;
      payload.variants = frozen && opts.offer.key === "two_options" ? [asVariant(buildOffer("partial_only", offerInput))] : [];
    } else if (!opts.revision && !m.editedResponse && offerFits(snap) && ourErrorClaimed([m.customerMessage], m.problemType)) {
      payload.mainLabelEn = requestsPhotos(payload.draftEn) ? "Ask for photos first" : "Reply as proposed";
      payload.variants = [asVariant(buildOffer("two_options", offerInput)), ...(frozen ? [asVariant(buildOffer("partial_only", offerInput))] : [])];
    }
  }
  payload.draftRu = opts.infoOnly || missingRu
    ? null
    : (m.editedResponse ? m.editedResponseRu : m.suggestedResponseRu) ||
      (payload.draftEn && !a?.promptAuditId ? await translateText(payload.draftEn, "en-ru").catch(() => null) : null);
  payload.textRu = renderCardText({
    orderId: payload.orderId,
    store: payload.store,
    version,
    alertRu,
    infoOnly: opts.infoOnly,
    deadlineRu: payload.deadlineRu,
    clientRu,
    historyRu: payload.historyRu,
    facts,
    verdictRu: a?.verdictRu || verdictFromBrief(a?.ownerBriefRu),
    pointsRu: a?.pointsRu || [],
    missing: [...(snap.decision?.issues || []), ...(snap.decision?.delivery?.missingRu || []), ...(snap.decision?.unknownRu || []), ...snap.items
      .filter((i) => !i.present)
      .map((i) => {
        const tried = i.tried.map((t) => `${t.source}${t.note ? ` (${t.note})` : ""}`).join(" → ");
        return `${MINIMUM[i.key].labelRu}${tried ? ` — искали: ${tried}` : ""}`;
      })],
    draftRu: payload.draftRu,
    draftEn: payload.draftEn,
    attachments: payload.attachments,
  });
  await prisma.csCard.update({ where: { id: card.id }, data: { cardJson: JSON.stringify({ ...payload, queueSource: queueEvidence?.source ?? null, queueObservedAt: queueEvidence?.lastScanAt ?? null, screenCheck: queueEvidence?.screen ?? null }) } });
  if (!opts.infoOnly) await prisma.buyerMessage.update({ where: { id: m.id }, data: { caseStage: missingRu ? "NEEDS_OWNER_DATA" : "CARD_PENDING" } });
  // The product photo is looked up now, so it is already there when the owner opens the card.
  await productPhoto(m.asin, m.storeIndex).catch(() => null);
  return card.id;
}

/**
 * Put an EXACT owner-approved reply on a case (owner, topic 42, 2026-10-25).
 * The English text is stored on the message as `editedResponse` and used
 * VERBATIM — it is never run through the analyzer/scrubber — so the card draft
 * and the SEND task (enqueueSendTask reads editedResponse first) carry exactly
 * what the owner approved. A fresh PENDING card is built from the message's
 * existing case-data snapshot (facts preserved); prior versions are superseded.
 */
export async function setApprovedReply(
  messageId: string,
  textEn: string,
  textRu?: string | null
): Promise<{ cardId: string; version: number }> {
  const text = (textEn || "").trim();
  if (!text) throw new Error("text_en is required");
  const existing = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  if (!existing) throw new Error(`Message ${messageId} not found`);
  assertActiveCsStore(existing.storeIndex);
  const ru =
    (textRu && textRu.trim()) ||
    (await translateText(text, "en-ru").catch(() => null));
  await prisma.buyerMessage.update({
    where: { id: messageId },
    data: { editedResponse: text, editedResponseRu: ru },
  });
  const m = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  if (!m) throw new Error(`Message ${messageId} not found`);
  assertActiveCsStore(m.storeIndex);
  const snap: CaseDataSnapshot =
    parseSnapshot(m.caseDataJson) ?? { collectedAt: new Date().toISOString(), items: [] };
  // Verbatim owner text is explicitly authored by the owner — never blank it out for missing auto-collection keys.
  const cardId = await createCard(m, snap, { ownerBriefRu: m.ownerBrief }, null);
  await learnOwnerReply(m, text, cardId, null, true);
  const card = await prisma.csCard.findUnique({ where: { id: cardId } });
  return { cardId, version: card?.version ?? 1 };
}

/**
 * A card whose facts are complete but older than the send gate allows (two
 * hours for a parcel still moving): collect them again. The same facts → the
 * card stands, on the new stamp. Different facts → the card is out of date and
 * must be rebuilt. A collection that came back poorer than the one the card
 * rests on is a source that did not answer, not news: nothing is changed.
 */
export async function refreshCardEvidence(messageId: string, cardId: string): Promise<"fresh" | "refreshed" | "changed" | "unavailable"> {
  const m = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  const card = await prisma.csCard.findUnique({ where: { id: cardId } });
  if (!m || !card) return "fresh";
  if (!evidenceOnlyStale(m.caseDataJson)) return "fresh";
  const prev = parseSnapshot(m.caseDataJson) as CaseDataSnapshot;
  const { snapshot, patch } = await collectCaseData(m, prev);
  // Fewer facts than before — a missing item, a lost label record, a shorter
  // scan list — is a source that did not answer, not a change in the case.
  if (!snapshot.decision?.ready || missingKeys(snapshot).length > missingKeys(prev).length || factCount(snapshot) < factCount(prev)) return "unavailable";
  if (factsFingerprint(snapshot) !== factsFingerprint(prev)) return "changed";
  const json = JSON.stringify(snapshot);
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(card.cardJson) as Record<string, unknown>;
  } catch {
    return "changed";
  }
  payload.evidenceHash = createHash("sha256").update(json).digest("hex");
  // Both rows exactly as they were read: a rebuild that wrote newer facts
  // while the sources were answering is never overwritten by this stamp.
  const written = await prisma.$transaction(async (tx) => {
    const a = await tx.buyerMessage.updateMany({ where: { id: m.id, caseDataJson: m.caseDataJson, updatedAt: m.updatedAt }, data: { ...patch, caseDataJson: json } });
    if (a.count !== 1) return false;
    const b = await tx.csCard.updateMany({ where: { id: card.id, updatedAt: card.updatedAt, status: card.status }, data: { cardJson: JSON.stringify(payload) } });
    if (b.count !== 1) throw new Error("card changed during the evidence refresh");
    return true;
  }).catch(() => false);
  return written ? "refreshed" : "changed";
}

/** How many facts a collection holds — the structured evidence and the delivery assessment. */
function factCount(s: CaseDataSnapshot): number {
  const count = (v: unknown): number => (Array.isArray(v) ? v.reduce<number>((n, x) => n + count(x), 0) : v && typeof v === "object" ? Object.values(v as object).reduce<number>((n, x) => n + count(x), 0) : v === null || v === undefined || v === "" ? 0 : 1);
  return count(s.evidence) + count(s.decision?.delivery) + count(s.listingInquiry);
}
export { STALE_EVIDENCE };

// ── Main entry ────────────────────────────────────────────────────────

/** How long a case stays claimed by a running pipeline (model call + one corrective retry). */
export const PROCESS_LOCK_MIN = 10;

export interface ProcessResult {
  stage: string;
  cardId?: string;
  lookupTaskId?: string;
  missing?: string[];
}

export async function processCase(
  messageId: string,
  opts: {
    ownerInstruction?: string;
    /** Build a card now even if data is missing (owner-requested test /
     *  urgent case): skips the VPS lookup wait, the card lists the gaps. */
    forceCard?: boolean;
  } = {}
): Promise<ProcessResult> {
  let m = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  if (!m || m.direction !== "incoming") return { stage: "SKIPPED" };
  assertActiveCsStore(m.storeIndex);
  if (m.responseSentAt || m.status === "RESOLVED") return { stage: "SENT" };

  // One run per case at a time. On 2026-11-29 a manual rebuild overlapped the
  // cron: three runs worked on one message, each superseded the other's card
  // and the model lane timed out, so a good card was replaced by an empty
  // one. The claim is atomic; a run that died leaves COLLECTING behind and the
  // claim frees itself after PROCESS_LOCK_MIN.
  const claimed = await prisma.buyerMessage.updateMany({
    where: {
      id: m.id,
      OR: [
        { caseStage: null }, // Imported messages may already have a card before their first pipeline run.
        { caseStage: { not: "COLLECTING" } },
        { updatedAt: { lte: new Date(Date.now() - PROCESS_LOCK_MIN * 60_000) } },
      ],
    },
    data: { caseStage: "COLLECTING" },
  });
  if (claimed.count !== 1) return { stage: "BUSY" };

  // Re-analysis invalidates the previous generated decision immediately,
  // including when collection/model execution fails or the request times out.
  await prisma.csCard.updateMany({ where: { buyerMessageId: m.id, status: { in: ["PENDING", "PUBLISHED", "WRONG", "REWORK"] } }, data: { status: "SUPERSEDED" } });
  m = await prisma.buyerMessage.update({ where: { id: m.id }, data: { caseStage: "COLLECTING", suggestedResponse: null, suggestedResponseRu: null, action: "investigate" } });
  const prevSnap = parseSnapshot(m.caseDataJson);
  const { snapshot, thread, patch } = await collectCaseData(m, prevSnap);
  m = await prisma.buyerMessage.update({
    where: { id: m.id },
    data: { ...patch, caseDataJson: JSON.stringify(snapshot), caseStage: "COLLECTING" },
  });

  const gate = nextStep(snapshot);
  const step = opts.forceCard && gate === "VPS_LOOKUP" ? "OWNER" : gate;
  if (step === "VPS_LOOKUP") {
    const task = await enqueueLookupTask(m, snapshot);
    snapshot.vpsLookup = { status: task.status, at: new Date().toISOString() };
    await prisma.buyerMessage.update({
      where: { id: m.id },
      data: { caseDataJson: JSON.stringify(snapshot), caseStage: "WAITING_VPS_LOOKUP" },
    });
    return { stage: "WAITING_VPS_LOOKUP", lookupTaskId: task.id, missing: missingKeys(snapshot) };
  }

  // Owner rework comments on earlier versions of THIS case's card.
  const cards = await prisma.csCard.findMany({
    where: { buyerMessageId: m.id }, select: { id: true },
  });
  const caseRules = cards.length ? await prisma.csOwnerRule.findMany({
    where: { active: true, kind: { in: ["rework", "correction"] }, cardId: { in: cards.map(c => c.id) } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  }) : [];
  const latestRule = caseRules.at(-1);
  const latestInstruction = opts.ownerInstruction?.trim() || latestRule?.text || "";
  const earlierNotes = [...new Set(caseRules.map(r => r.text))].filter(note => note !== latestInstruction);
  const ownerInstruction = [...earlierNotes, latestInstruction].filter(Boolean).join("\n") || undefined;
  const sourceCard = latestRule && latestRule.text === latestInstruction && latestRule.cardId
    ? await prisma.csCard.findUnique({ where: { id: latestRule.cardId }, select: { version: true, cardJson: true } }) : null;
  let revision: CaseRevision | undefined;
  let previousTerms: RevisedRefund | undefined;
  if (sourceCard) {
    const source = JSON.parse(sourceCard.cardJson) as Partial<CardPayload> & { feedbackDraftEn?: string };
    revision = { fromVersion: sourceCard.version, comment: latestInstruction, previousComments: earlierNotes, scope: latestRule?.kind === "correction" ? "similar" : "case", draft: source.feedbackDraftEn ?? source.draftEn ?? "" };
    const baseDraft = revision.draft;
    const chosen = source.variants?.find(v => sameOfferTerms(v.draftEn, baseDraft));
    const terms = chosen ?? (sameOfferTerms(source.draftEn || "", baseDraft) ? source.mainOffer : null);
    if (terms && typeof terms.percent === "number" && terms.partialAmount !== undefined && terms.fullAmount === m.orderTotal) {
      previousTerms = { percent: terms.percent, amount: terms.partialAmount, fullAmount: terms.fullAmount, keepReturnOption: terms.key === "two_options" };
    }
  }
  const lastSent = thread.filter(entry => entry.who === "us" && !entry.notice).at(-1)?.text;
  const revisedTerms = revision && snapshot.decision?.ready && snapshot.decision.delivery?.delivered &&
    (offerFits(snapshot) || ["PACK_SIZE_RULE", "PACK_SIZE_PHOTO", "FOOD_CHANGE_OF_MIND"].includes(snapshot.decision.pattern))
    ? revisedRefund(revision, m.orderTotal, lastSent, previousTerms) : null;

  const missingRu = step === "OWNER" ? exhaustedNoteRu(snapshot) : null;
  const ownerOverrideOnMissing = Boolean(missingRu && ownerInstruction && snapshot.items.some((i) => i.key === "M1" && i.present));
  if (missingRu && !ownerOverrideOnMissing) {
    m = await prisma.buyerMessage.update({ where: { id: m.id }, data: { action: "investigate", suggestedResponse: null, suggestedResponseRu: null, editedResponse: null, editedResponseRu: null, ownerBrief: "Не хватает фактов / конфликт правил: " + missingRu } });
    const cardId = await createCard(m, snapshot, { ownerBriefRu: m.ownerBrief }, missingRu, { revision });
    return { stage: "NEEDS_OWNER_DATA", cardId, missing: missingKeys(snapshot) };
  }
  // An explicit issuance, thank-you and ordinary posting time have a complete
  // bilingual rendering. Unrecognised instructions continue to the revision writer.
  const accepted = snapshot.decision?.pattern === "ACCEPTED_PARTIAL_REFUND" ? snapshot.evidence?.thread?.acceptedRefund : null;
  const issuedReply = accepted && revision && standardIssuedReply(accepted, [...earlierNotes, latestInstruction], m.customerName);
  if (accepted && issuedReply) {
    const gist = `Покупатель согласился на предложенный возврат ${accepted.percent}%.`;
    const source = accepted.issuedBy === "amazon" ? "Amazon подтвердил сумму операции." : "Владелец подтвердил оформление возврата по этому заказу.";
    const headline = "Поблагодарить покупателя и подтвердить оформленный возврат.";
    const brief = `Факты: ${gist} ${source}\nРешение: ${headline} Указать срок зачисления с учётом банка покупателя.`;
    m = await prisma.buyerMessage.update({ where: { id: m.id }, data: {
      suggestedResponse: issuedReply.en, suggestedResponseRu: issuedReply.ru, editedResponse: null, editedResponseRu: null,
      action: "none", whoShouldPay: "none", internalAction: "none", secondaryAction: null, supplierReorderNote: null,
      status: "ANALYZED", factCheckJson: null, reasoning: null, ownerBrief: brief,
    } });
    const cardId = await createCard(m, snapshot, {
      draftSource: "verified_refund_acknowledgement", clientGistRu: gist, historyRu: `В последнем ответе магазин предложил покупателю возврат ${accepted.percent}%.`,
      ownerBriefRu: brief, verdictRu: headline,
    }, null, { revision });
    return { stage: "CARD_PENDING", cardId, missing: missingKeys(snapshot) };
  }
  // Owner ruling 2026-11-29: "offer two options" on a card is carried out as
  // he gave it — by the hub's own wording with computed amounts, not by the
  // model, whose rules ("food is not asked back", "over $50 the owner
  // decides") exist for cases where he has NOT decided. Here he has.
  //
  // Only his LATEST word counts: "offer two options" followed by "no, just
  // ask for photos" must not bring the offer back. And only for goods the
  // buyer holds — an order not delivered yet, or one a rule of its own
  // answers, goes the normal way with his comment.
  const offerAsked = offerFits(snapshot) ? wantsTwoOptions(latestInstruction) : null;
  if (offerAsked && !revision) {
    const prevCard = await prisma.csCard.findFirst({ where: { buyerMessageId: m.id }, orderBy: { version: "desc" }, select: { cardJson: true } });
    let prevPayload: Partial<CardPayload> = {};
    try {
      prevPayload = prevCard ? (JSON.parse(prevCard.cardJson) as Partial<CardPayload>) : {};
    } catch {
      prevPayload = {};
    }
    const offer = buildOffer("two_options", { orderId: m.amazonOrderId, total: m.orderTotal, productTitle: listingTitle(snapshot), productType: m.productType, percent: offerAsked.percent });
    // The previous card's fact lines are reused only while the facts are the
    // ones it was written from; after a new scan the rule's own fact lines
    // of the fresh collection stand in.
    const sameFacts = Boolean(prevSnap && factsFingerprint(prevSnap) === factsFingerprint(snapshot));
    const facts = sameFacts && prevPayload.decisionRu ? splitDecision(prevPayload.decisionRu).reasons : snapshot.decision?.factsRu || [];
    const brief = offerBriefRu(offer, facts, { byOwnerInstruction: true });
    m = await prisma.buyerMessage.update({
      where: { id: m.id },
      // The model's fact check belonged to its own draft, which this reply replaces.
      data: { action: "partial_refund", whoShouldPay: "us", suggestedResponse: offer.draftEn, suggestedResponseRu: offer.draftRu, editedResponse: null, editedResponseRu: null, ownerBrief: brief, status: "ANALYZED", factCheckJson: null, reasoning: null },
    });
    // The buyer's words and the thread summary stay as the previous card had them.
    const historyRu = (prevPayload.historyRu || "").split("\n").filter((l) => l.trim() && !/запись хаба|служебная пометка/i.test(l)).join("\n") || null;
    const cardId = await createCard(m, snapshot, { ownerBriefRu: brief, clientGistRu: prevPayload.clientRu || null, historyRu }, null, { offer, revision });
    return { stage: "CARD_PENDING", cardId, missing: missingKeys(snapshot) };
  }

  const [orderClaims, orderNegFeedback] = m.amazonOrderId
    ? await Promise.all([
        prisma.atozzClaim.count({ where: { amazonOrderId: m.amazonOrderId } }).catch(() => 0),
        prisma.sellerFeedback.findMany({
          where: { amazonOrderId: m.amazonOrderId, rating: { lte: 3 } },
          select: { rating: true, comments: true },
          take: 2,
        }).catch(() => []),
      ])
    : [0, []];
  const feedbackNote = orderNegFeedback.length > 0
    ? `ORDER FEEDBACK ON FILE: buyer left ${orderNegFeedback.map(f => `${f.rating}-star feedback${f.comments ? ` ("${f.comments.slice(0, 180)}")` : ""}`).join("; ")}. Never ask the buyer to change, update, or remove their feedback/review (Amazon policy violation).`
    : null;

  const input = analysisInput(
      m,
      thread,
      factsForPrompt(snapshot, Boolean(revision)),
      [
        snapshot.decision && !revisedTerms && !ownerOverrideOnMissing ? decisionPrompt(snapshot.decision) : null,
        ownerOverrideOnMissing ? `MISSING DATA (do NOT invent, assume, or guess these details; follow the owner's instruction using only verified facts and what the owner explicitly stated):\n${missingRu}` : null,
        snapshot.listingInquiry ? `Suggested wording from the current listing evidence (adapt to the conversation and applicable owner rules): ${JSON.stringify(inquiryDraft(snapshot.listingInquiry))}` : null,
        feedbackNote,
        ownerInstruction ? `OWNER'S CORRECTIONS FOR THIS CASE (follow them, they are facts from the owner): ${ownerInstruction}` : null,
      ]
        .filter(Boolean)
        .join("\n") || undefined,
      { hasAtozClaim: orderClaims > 0, hasNegativeFeedback: orderNegFeedback.length > 0 }
    );
  input.cancelRequest = snapshot.cancelRequest ?? null;
  if (snapshot.listingInquiry) input.product = snapshot.listingInquiry.title;
  input.revision = revision;
  input.revisedRefund = revisedTerms ?? undefined;
  if (accepted) input.acceptedRefund = accepted;
  input.decisionPlan = revisedTerms && snapshot.decision
    ? { ...snapshot.decision, pattern: "OWNER_CASE_OFFER", action: "partial_refund", allowedActions: ["partial_refund"], rule: "Owner feedback on this case" }
    : ownerOverrideOnMissing
      ? {
          ...(snapshot.decision ?? {
            pattern: "MATRIX_PATTERN" as const,
            action: null,
            rule: "Доработка по прямому указанию владельца",
            issues: [],
            threadMode: thread.some(t => t.who === "us" && !t.notice) ? ("reply" as const) : ("new" as const),
          }),
          ready: true,
          rule: "Доработка по прямому указанию владельца (часть автоданных недоступна — не выдумывать отсутствующие факты)",
          allowedActions: undefined,
        }
      : snapshot.decision;
  const a = await analyzeMessage(input);
  if (a.isFallback) {
    // Never a silent empty card: the brief names the rule checks the rejected
    // draft failed (message-analyzer.ts → draftFailureBriefRu), or says plainly
    // that the model did not answer.
    const brief = a.ownerBriefRu || "Решение не подготовлено: модель недоступна или результат не прошёл проверку.";
    m = await prisma.buyerMessage.update({ where: { id: m.id }, data: { action: "investigate", suggestedResponse: null, suggestedResponseRu: null, editedResponse: null, editedResponseRu: null, ownerBrief: brief } });
    const cardId = await createCard(m, snapshot, { ownerBriefRu: brief, verdictRu: a.verdictRu, pointsRu: a.pointsRu, promptAuditId: a.promptAuditId }, brief, { revision });
    return { stage: "NEEDS_OWNER_DATA", cardId };
  }
  const suggestedRu = a.draftRu || null;
  m = await prisma.buyerMessage.update({
    where: { id: m.id },
    data: {
      problemType: a.problemType,
      problemTypeName: a.problemTypeName,
      riskLevel: a.riskLevel,
      action: a.action,
      secondaryAction: a.secondaryAction,
      whoShouldPay: a.whoShouldPay,
      internalAction: a.internalAction,
      foodSafetyRisk: a.foodSafetyRisk,
      atozRisk: a.atozRisk,
      suggestedResponse: a.suggestedResponse,
      suggestedResponseRu: suggestedRu,
      // A fresh draft replaces an older manual edit only when the owner
      // asked for a rework.
      editedResponse: ownerInstruction ? null : undefined,
      editedResponseRu: ownerInstruction ? null : undefined,
      supplierReorderNote: a.supplierReorderNote,
      reasoning: a.reasoning,
      ownerBrief: a.ownerBriefRu ?? null,
      category: a.problemType,
      categoryName: a.problemTypeName,
      priority: a.riskLevel,
      status: "ANALYZED",
      factCheckJson: JSON.stringify(a.factCheck),
    },
  });

  try {
    // Owner 13.11: no customer sends without an explicit approval.
    await runAutosend(m.id, { kbTopScore: a.kbTopScore, isFallback: a.isFallback, neverSend: true });
  } catch (e) {
    console.warn("[cs-pipeline] autosend verdict failed:", e);
  }

  const cardId = await createCard(
    m,
    snapshot,
    ownerOverrideOnMissing ? { ...a, draftSource: "owner_revision" as const } : a,
    ownerOverrideOnMissing ? null : missingRu,
    { revision, revisedRefund: revisedTerms ?? undefined }
  );
  return { stage: !ownerOverrideOnMissing && step === "OWNER" ? "NEEDS_OWNER_DATA" : "CARD_PENDING", cardId, missing: missingKeys(snapshot) };
}

/**
 * Information card for a case that is ALREADY answered (owner, topic 42,
 * 2026-11-02 — brenda v4: the refusal went out on 01.11 before the hub knew
 * of her 17.10 cancellation request). Fresh case data (incl. the
 * cancellation fact), the owner's decision line, no draft, no buttons —
 * nothing can be sent from it.
 */
export async function infoCard(messageId: string, decisionRu?: string | null): Promise<{ cardId: string; version: number }> {
  const m = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  if (!m || m.direction !== "incoming") throw new Error(`Incoming message ${messageId} not found`);
  assertActiveCsStore(m.storeIndex);
  const { snapshot, thread, patch } = await collectCaseData(m, parseSnapshot(m.caseDataJson));
  await prisma.buyerMessage.update({
    where: { id: m.id },
    data: { ...patch, caseDataJson: JSON.stringify(snapshot) },
  });
  const whoRu = { buyer: "покупатель", us: "мы", amazon: "Amazon" } as const;
  const day = (iso: string) => {
    if (!iso) return "—";
    const d = easternDay(new Date(iso));
    return `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  };
  const historyRu = [
    ...thread,
    {
      at: (m.receivedAt || m.createdAt).toISOString(),
      who: "buyer" as const,
      text: (m.customerMessage || "").replace(/\s*View Message\s*$/i, ""),
    },
  ]
    .sort((x, y) => x.at.localeCompare(y.at))
    .map((t) => `${day(t.at)} ${whoRu[t.who]}: ${t.text.replace(/\s+/g, " ").trim().slice(0, 220)}`)
    .join("\n");
  const c = snapshot.cancelRequest;
  const verdictRu =
    (decisionRu && decisionRu.trim()) ||
    (c && cancelAlertRu(c)?.replace(/^🔴\s*/, "")) ||
    "Только информация — решение за вами.";
  const pointsRu = [
    m.responseSentAt
      ? `Ответ покупателю уже отправлен ${m.responseSentAt.toLocaleString("ru-RU", { timeZone: "America/New_York", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })} ET (${m.responseSentVia || "—"}) — повторно не шлём.`
      : "Ответ покупателю по этому сообщению не отправлялся.",
    c?.beforeShipment === true
      ? "Возврат — в Seller Central вручную или командой агенту на VPS; отсюда ничего не уходит."
      : null,
  ].filter((x): x is string => Boolean(x));
  const cardId = await createCard(m, snapshot, { historyRu, verdictRu, pointsRu, ownerBriefRu: verdictRu }, null, {
    infoOnly: true,
  });
  const card = await prisma.csCard.findUnique({ where: { id: cardId } });
  return { cardId, version: card?.version ?? 1 };
}
