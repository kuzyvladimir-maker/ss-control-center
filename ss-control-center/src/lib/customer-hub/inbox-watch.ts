/**
 * Inbox watch — no buyer message may sit unanswered without the owner knowing.
 *
 * Owner decision 2026-11-29: mail is the signal (case-queue.ts). This module
 *   - lists the open cases with Amazon's 24-hour clock (openThreads,
 *     inboxStatus) — the hub screen, Jackie's tools and the reminder digest
 *     all read this one view;
 *   - closes cases the mail history shows as answered, so a reply typed by
 *     hand in Seller Central reaches the hub (syncMailClosures);
 *   - retries cards the sync could not build (reconcileInbox, cron every
 *     15 min).
 *
 * No alert cards: owner, 2026-11-06 — reminders go out as a digest four times
 * a day (ops/customer-service/digest.py prints openThreads().digestRu).
 * The Seller Central screen snapshot only annotates a case.
 */
import { prisma } from "@/lib/prisma";
import { ACTIVE_CS_STORES } from "./config";
import { closeMessageAnswered } from "./answered";
import { screenInbox } from "./screen-inbox";
import { CASE_SOURCE_MAIL, arrivalKey, caseEvidence, compareArrival, loadQueueSources, type CaseEvidence, type QueueSources } from "./case-queue";
import { approvalExpired, releaseAbandonedClaims, sendModeOf } from "./cs-tasks";
import { urgencyOf, type Urgency, type UrgencyLevel } from "./inbox-rules";
import { sendTransportEnabled } from "./send-verification";

export { closeAnsweredByReply } from "./answered";
export * from "./inbox-rules";
export { ACTIVE_CS_STORES as WATCHED_STORES } from "./config";

export const ALERT_CARD_MESSAGE_ID = "cs-alert";
export const LIVE_CARD = ["PENDING", "PUBLISHED", "WRONG", "REWORK", "APPROVED"];
export const telegramLink = (id: string | null | undefined) => (id ? `https://t.me/c/3924739153/${id}` : null);

/** Open messages are looked up this far back. */
export const LOOKBACK_DAYS = 30;
/** Past this age an unanswered case is listed for review, not chased. */
export const ACTIVE_DAYS = 7;
/** A LOOKUP task nobody picked up within this time no longer blocks the card. */
export const LOOKUP_STALE_MIN = 30;
/**
 * Messages synced less than this ago may still be in the sync's own run. Three
 * minutes, not ten: with the sync on :00/:10… and this check on :05/:20/:35/:50,
 * ten minutes made a message synced at :10 miss the :20 check by seconds and wait
 * for :35 (29.11: a buyer's follow-up got its card 30 minutes after it arrived).
 * A build that overlaps the sync is harmless — processCase claims the case atomically.
 */
const FRESH_SYNC_MIN = 3;
/** A buyer email mail has seen is given this long to reach the hub before it is reported. */
const INGEST_GRACE_MIN = 20;
/** The hub's own Gmail ingest counts as current within this time. */
const INGEST_FRESH_MIN = 45;
/** Setting: reconcile builds missing cards only for messages received after this ISO time. */
export const AUTOBUILD_SINCE_KEY = "cs_autobuild_since_v1";

/** Mailbox of store 1, the only active Customer Service store (config.ts). */
const ACTIVE_MAIL_ACCOUNT = "amazon@salutem.solutions";
const LIVE_TASK = ["QUEUED", "CLAIMED"];
/** Send states the queue shows on a case: waiting, running, the owner's own, and attempts that ended badly. */
const SHOWN_TASK = [...LIVE_TASK, "MANUAL", "FAILED", "UNKNOWN", "BLOCKED"];
const OPEN_STATUS = ["NEW", "ANALYZED"];

function etTime(d: Date): string {
  return d.toLocaleString("ru-RU", {
    timeZone: "America/New_York",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface OpenCase {
  key: string;
  storeIndex: number;
  storeName: string;
  orderId: string | null;
  buyer: string | null;
  /** Newest unanswered message — the one the card is built for. */
  messageId: string;
  messageIds: string[];
  /** Oldest unanswered message: Amazon's clock starts there. */
  receivedAt: Date;
  newestCreatedAt: Date;
  /** When the buyer's latest message arrived (Amazon's time, else the hub's). */
  newestReceivedAt: Date;
  card: { id: string; status: string; version: number; createdAt: Date; publishedAt: Date | null; telegramMessageId: string | null } | null;
  sendTask: { id: string; status: string; createdAt: Date; mode: "auto" | "manual"; expired: boolean; leftList: boolean } | null;
  lookupTask: { id: string; status: string; createdAt: Date } | null;
  covered: boolean;
  urgency: Urgency;
  evidence: CaseEvidence;
  /** Older than ACTIVE_DAYS: listed for review only. */
  aged: boolean;
}

const MESSAGE_SELECT = {
  id: true,
  storeIndex: true,
  storeName: true,
  storeEmail: true,
  customerName: true,
  amazonOrderId: true,
  gmailThreadId: true,
  gmailMessageId: true,
  source: true,
  receivedAt: true,
  createdAt: true,
  status: true,
  responseSentAt: true,
} as const;

async function openMessages(now: Date, messageIds?: string[]) {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
  return prisma.buyerMessage.findMany({
    where: {
      direction: "incoming",
      ...(messageIds ? { id: { in: messageIds } } : {}),
      channel: "Amazon",
      status: { in: OPEN_STATUS },
      responseSentAt: null,
      storeIndex: { in: ACTIVE_CS_STORES },
      OR: [{ receivedAt: { gte: since } }, { receivedAt: null, createdAt: { gte: since } }],
    },
    select: MESSAGE_SELECT,
  });
}

export async function loadOpenCases(now: Date, src: QueueSources): Promise<OpenCase[]> {
  // A message mail already shows as answered is not open (reconcile closes it).
  const msgs = (await openMessages(now)).filter((m) => !["answered", "closed"].includes(caseEvidence(m, src).mail));
  if (msgs.length === 0) return [];
  const ids = msgs.map((m) => m.id);
  const [cards, tasks, autoSendOn] = await Promise.all([
    prisma.csCard.findMany({ where: { buyerMessageId: { in: ids }, status: { in: LIVE_CARD } }, orderBy: { version: "desc" } }),
    prisma.csTask.findMany({ where: { buyerMessageId: { in: ids }, status: { in: SHOWN_TASK } }, orderBy: { createdAt: "desc" } }),
    sendTransportEnabled(prisma),
  ]);

  const groups = new Map<string, typeof msgs>();
  for (const m of msgs) {
    // One case per order; orderless mail is one case per Gmail thread.
    const key = `${m.storeIndex}:${m.amazonOrderId || (m.gmailThreadId ? `t:${m.gmailThreadId}` : m.id)}`;
    groups.set(key, [...(groups.get(key) || []), m]);
  }

  const out: OpenCase[] = [];
  for (const [key, list] of groups) {
    const at = (m: (typeof msgs)[number]) => (m.receivedAt || m.createdAt).getTime();
    // The same order of arrival everywhere "the newest message" is decided (case-queue.ts).
    list.sort((a, b) => compareArrival(arrivalKey(a), arrivalKey(b)));
    const oldest = list[0];
    // A row created from the Seller Central screen is only a cross-check: it
    // never outranks the buyer's own email as the message the card is for.
    const fromMail = list.filter((m) => m.source !== "screenshot");
    const newest = (fromMail.length ? fromMail : list)[(fromMail.length ? fromMail : list).length - 1];
    // Coverage is judged on the NEWEST message: a card built before the
    // buyer's follow-up does not answer the follow-up.
    const card = cards.find((c) => c.buyerMessageId === newest.id) || null;
    const sendTask = tasks.find((t) => t.buyerMessageId === newest.id && t.kind === "SEND") || null;
    const lookupTask = tasks.find((t) => t.buyerMessageId === newest.id && t.kind === "LOOKUP" && LIVE_TASK.includes(t.status)) || null;
    const lookupLive = Boolean(lookupTask) && now.getTime() - lookupTask!.createdAt.getTime() < LOOKUP_STALE_MIN * 60_000;
    const revisionRequested = card && ["REWORK", "WRONG"].includes(card.status) && Boolean(card.ownerComment);
    const covered = Boolean(card && !revisionRequested) || Boolean(sendTask && LIVE_TASK.includes(sendTask.status)) || lookupLive;
    // Amazon's clock runs from the OLDEST unanswered message.
    const receivedAt = oldest.receivedAt || oldest.createdAt;
    const evidence = caseEvidence(newest, src);
    out.push({
      key,
      storeIndex: newest.storeIndex,
      storeName: newest.storeName,
      orderId: newest.amazonOrderId,
      buyer: newest.customerName || evidence.buyer,
      messageId: newest.id,
      messageIds: list.map((m) => m.id),
      receivedAt,
      newestCreatedAt: newest.createdAt,
      newestReceivedAt: newest.receivedAt || newest.createdAt,
      card: card
        ? { id: card.id, status: card.status, version: card.version, createdAt: card.createdAt, publishedAt: card.publishedAt, telegramMessageId: card.telegramMessageId }
        : null,
      sendTask: sendTask ? { id: sendTask.id, status: sendTask.status, createdAt: sendTask.createdAt, mode: sendModeOf(sendTask), expired: approvalExpired(sendTask), leftList: /"leftResponseNeeded":true/.test(sendTask.resultJson || "") } : null,
      lookupTask: lookupTask ? { id: lookupTask.id, status: lookupTask.status, createdAt: lookupTask.createdAt } : null,
      covered,
      // A queued reply is "stuck" only while something is meant to take it:
      // with the owner's auto-send switch off it simply waits for him. A reply
      // an executor already holds is stuck whatever the switch says.
      urgency: urgencyOf({ receivedAt, now, card, sendTask: autoSendOn || sendTask?.status === "CLAIMED" ? sendTask : null, covered }),
      evidence,
      // "Old" means the buyer has been silent that long, not that the case began then.
      aged: now.getTime() - at(newest) > ACTIVE_DAYS * 86_400_000,
    });
  }
  out.sort((a, b) => a.urgency.hoursLeft - b.urgency.hoursLeft);
  return out;
}

/**
 * Mail history → hub. A reply typed by hand in Seller Central produces
 * Amazon's "Your e-mail to …" confirmation; the mail history then shows the
 * conversation as `sent`. Close the hub's open messages it answers, and the
 * ones on the no-reply-needed list.
 */
export async function syncMailClosures(now: Date, src: QueueSources, messageIds?: string[]): Promise<string[]> {
  const closed: string[] = [];
  for (const m of await openMessages(now, messageIds)) {
    // Each message is judged on its own evidence (case-queue.ts): the mail
    // conversation must contain this very message and a seller reply after it.
    const ev = caseEvidence(m, src);
    if (ev.mail === "answered" && ev.replyAt) {
      if (await closeMessageAnswered(m.id, new Date(ev.replyAt), "SELLER_CENTRAL")) closed.push(m.id);
    } else if (!messageIds && ev.mail === "closed") {
      const note = "Ответ не требуется: ветка в списке cs_mail_ignore (почта)";
      const done = await prisma.$transaction(async (tx) => {
        if (await tx.csTask.findFirst({ where: { buyerMessageId: m.id, kind: "SEND", status: "CLAIMED" } })) return false;
        await tx.buyerMessage.update({ where: { id: m.id }, data: { status: "RESOLVED", caseStage: "CLOSED", resolution: note } });
        await tx.csCard.updateMany({ where: { buyerMessageId: m.id, status: { in: LIVE_CARD } }, data: { status: "SUPERSEDED", ownerComment: note } });
        await tx.csTask.updateMany({ where: { buyerMessageId: m.id, status: { in: ["QUEUED", "MANUAL", "UNKNOWN", "FAILED", "BLOCKED"] } }, data: { status: "CANCELLED", error: note } });
        return true;
      });
      if (done) closed.push(m.id);
    }
  }
  return closed;
}

/** Grace period before a complete Seller Central screen read can auto-close an absent order. */
export const SCREEN_CLOSE_GRACE_MS = 10 * 60_000;

/**
 * Seller Central screen → hub (fail-closed).
 * Only when a fresh, complete, single-page UIA snapshot read EVERY Response-needed
 * row with zero errors (`readStatus === "ok"`, `coverage.expected === coverage.read`),
 * an open store-1 order older than SCREEN_CLOSE_GRACE_MS that is absent from Seller
 * Central's Response-needed list is closed as handled in Seller Central (whether the
 * owner replied directly or clicked "No response needed" / "Resolve Case").
 */
export async function syncScreenClosures(
  now: Date,
  screenView: {
    state: string;
    readStatus: string;
    stale: boolean;
    lastScanAt: string | null;
    coverage: { expected: number; read: number } | null;
    errors?: unknown[];
    threads: Array<{ order: string }>;
  },
  db = prisma
): Promise<string[]> {
  if (
    screenView.state !== "fresh" ||
    screenView.readStatus !== "ok" ||
    screenView.stale ||
    !screenView.lastScanAt ||
    (screenView.errors?.length ?? 0) > 0 ||
    !screenView.coverage ||
    screenView.coverage.expected !== screenView.coverage.read
  ) {
    return [];
  }
  const observedMs = Date.parse(screenView.lastScanAt);
  if (!Number.isFinite(observedMs)) return [];
  const listedOrders = new Set(screenView.threads.map((t) => t.order));
  const cutoff = new Date(observedMs - SCREEN_CLOSE_GRACE_MS);
  const candidates = await db.buyerMessage.findMany({
    where: {
      direction: "incoming",
      channel: "Amazon",
      storeIndex: 1,
      status: { in: OPEN_STATUS },
      responseSentAt: null,
      amazonOrderId: { not: null },
      OR: [{ receivedAt: { lte: cutoff } }, { receivedAt: null, createdAt: { lte: cutoff } }],
    },
    select: { id: true, amazonOrderId: true },
  });
  const closed: string[] = [];
  const note = `Синхронизировано с Seller Central: обращение больше не в Response needed (снимок ${screenView.lastScanAt})`;
  for (const m of candidates) {
    if (!m.amazonOrderId || listedOrders.has(m.amazonOrderId)) continue;
    const done = await db.$transaction(async (tx) => {
      if (await tx.csTask.findFirst({ where: { buyerMessageId: m.id, kind: "SEND", status: "CLAIMED" } })) return false;
      const updated = await tx.buyerMessage.updateMany({
        where: { id: m.id, status: { in: OPEN_STATUS }, responseSentAt: null },
        data: { status: "RESOLVED", caseStage: "CLOSED", resolution: note },
      });
      if (updated.count !== 1) return false;
      await tx.csCard.updateMany({
        where: { buyerMessageId: m.id, status: { in: LIVE_CARD } },
        data: { status: "SUPERSEDED", ownerComment: note },
      });
      await tx.csTask.updateMany({
        where: { buyerMessageId: m.id, status: { in: ["QUEUED", "MANUAL", "UNKNOWN", "FAILED", "BLOCKED"] } },
        data: { status: "CANCELLED", error: note },
      });
      return true;
    });
    if (done) closed.push(m.id);
  }
  return closed;
}

/** A receipt can arrive while the sender still holds its claim. The mail upload
 * and the subsequent UNKNOWN report both check, so either arrival order closes
 * the case as soon as Amazon confirms the reply. This path never requeues it. */
export async function syncSendReceipts(taskId?: string) {
  const pending = await prisma.csTask.findMany({
    where: { kind: "SEND", status: "UNKNOWN", storeIndex: { in: ACTIVE_CS_STORES }, ...(taskId ? { id: taskId } : {}) },
    select: { buyerMessageId: true },
  });
  if (!pending.length) return [];
  const now = new Date();
  return syncMailClosures(now, await loadQueueSources(now), pending.map(t => t.buyerMessageId));
}

export interface MailOnlyCase {
  order: string | null;
  buyer: string;
  /** Gmail arrival time of the buyer's newest message. */
  receivedAt: string;
  gmailMessageId: string;
}

/**
 * Mail shows a buyer waiting, but the hub never ingested THAT message.
 * Matched by Gmail message id: an older row of the same order (already
 * answered) is not proof that a new follow-up was imported.
 */
async function notIngested(now: Date, src: QueueSources): Promise<MailOnlyCase[]> {
  const waiting = src.mail.items
    .filter((i) => i.account === ACTIVE_MAIL_ACCOUNT && (i.status ?? "awaiting_reply") === "awaiting_reply")
    .map((i) => {
      const last = [...(i.messages ?? [])].filter((x) => x.sender === "buyer").sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).pop();
      return last ? { order: i.order ?? null, buyer: i.buyer, receivedAt: last.date, gmailMessageId: last.id } : null;
    })
    .filter((x): x is MailOnlyCase => Boolean(x))
    .filter((x) => now.getTime() - Date.parse(x.receivedAt) > INGEST_GRACE_MIN * 60_000);
  if (!waiting.length) return [];
  const known = await prisma.buyerMessage.findMany({
    where: { gmailMessageId: { in: waiting.map((x) => x.gmailMessageId) } },
    select: { gmailMessageId: true },
  });
  const have = new Set(known.map((k) => k.gmailMessageId));
  return waiting.filter((x) => !have.has(x.gmailMessageId));
}

const LEVEL_RU: Record<UrgencyLevel, string> = {
  overdue: "ПРОСРОЧЕНО",
  due_soon: "МЕНЬШЕ 6 Ч",
  no_card: "НЕТ КАРТОЧКИ",
  send_stuck: "ОТПРАВКА ЗАСТРЯЛА",
  card_stale: "ЖДЁТ РЕШЕНИЯ",
  ok: "в срок",
};

const SEND_STATE_RU: Record<string, string> = {
  QUEUED: "ЕЩЁ НЕ ОТПРАВЛЕН, ждёт отправщика",
  CLAIMED: "агент на VPS отправляет",
  MANUAL: "отправляете сами",
  FAILED: "автоотправка не удалась — нужно ваше решение",
  BLOCKED: "автоотправка не удалась — нужно ваше решение",
  UNKNOWN: "результат автоотправки неизвестен — проверьте переписку в Seller Central",
};

function cardStateRu(c: OpenCase): string {
  if (c.sendTask) {
    if (c.sendTask.status === "UNKNOWN" && c.sendTask.leftList) return "ответ отправлен, ждём письмо-подтверждение Amazon";
    const state = c.sendTask.status === "QUEUED" && c.sendTask.mode === "manual" ? "MANUAL" : c.sendTask.status;
    const expired = c.sendTask.status === "QUEUED" && c.sendTask.expired ? " — утверждение старше 24 ч, нужно утвердить заново" : "";
    return `ответ утверждён, ${SEND_STATE_RU[state] || `отправка ${state}`}${expired} (с ${etTime(c.sendTask.createdAt)} ET)`;
  }
  if (!c.card) return c.lookupTask ? "собираю данные" : "карточки нет";
  const link = telegramLink(c.card.telegramMessageId);
  if (c.card.status === "PUBLISHED") return `карточка ждёт решения${link ? `: ${link}` : ""}`;
  if (c.card.status === "PENDING") return "карточка собрана, публикуется";
  if (c.card.status === "APPROVED") return "ответ утверждён";
  return `карточка: ${c.card.status}`;
}

function digestLine(c: OpenCase): string {
  const due = new Date(c.urgency.deadline);
  const h = c.urgency.hoursLeft;
  const when = h <= 0 ? `срок был ${etTime(due)} ET (просрочено на ${Math.round(-h)} ч)` : `до ${etTime(due)} ET (осталось ${Math.max(1, Math.round(h))} ч)`;
  const level = c.urgency.flags.includes("overdue") ? "overdue" : c.urgency.flags.includes("due_soon") ? "due_soon" : c.urgency.level;
  const screen = c.evidence.screen === "not_listed" ? " · на экране Seller Central уже не Response needed" : "";
  return `${LEVEL_RU[level]} · ${c.buyer || "покупатель"} · ${c.orderId || "без номера заказа"} · ${when} · ${cardStateRu(c)}${screen}`;
}

/** A send the VPS agent reported is expected in Amazon's mail within this time. */
const UNCONFIRMED_AFTER_MIN = 45;

export interface UnconfirmedSend {
  messageId: string;
  order: string | null;
  buyer: string | null;
  sentAt: string;
}

/**
 * The independent check of the sender's word. Amazon confirms every reply
 * typed in Seller Central with a "Your e-mail to …" message. A reply the VPS
 * agent reported as sent, which a fresh mail history still shows unanswered
 * 45 minutes later, is listed for the owner to look at the thread.
 */
export async function unconfirmedSends(now: Date, src: QueueSources): Promise<UnconfirmedSend[]> {
  const rows = await prisma.buyerMessage.findMany({
    where: {
      direction: "incoming",
      storeIndex: { in: ACTIVE_CS_STORES },
      responseSentVia: "VPS_SCREEN_VERIFIED",
      responseSentAt: { gte: new Date(now.getTime() - 72 * 3600_000), lte: new Date(now.getTime() - UNCONFIRMED_AFTER_MIN * 60_000) },
    },
    select: MESSAGE_SELECT,
  });
  return rows
    .filter((m) => {
      const ev = caseEvidence(m, src);
      // Mail has this buyer message, was read well after the send, and shows no reply of ours after it.
      return ev.source === CASE_SOURCE_MAIL && ev.mail === "awaiting" && Date.parse(ev.lastScanAt || "") - m.responseSentAt!.getTime() >= UNCONFIRMED_AFTER_MIN * 60_000;
    })
    .map((m) => ({ messageId: m.id, order: m.amazonOrderId, buyer: m.customerName || caseEvidence(m, src).buyer, sentAt: m.responseSentAt!.toISOString() }));
}

async function ingestFresh(now: Date): Promise<boolean> {
  const last = await prisma.syncLog.findFirst({ where: { jobName: "customer-hub-sync", status: "done" }, orderBy: { startedAt: "desc" }, select: { startedAt: true } });
  return Boolean(last && now.getTime() - last.startedAt.getTime() < INGEST_FRESH_MIN * 60_000);
}

async function buildView(now: Date) {
  const src = await loadQueueSources(now);
  const [cases, missing, ingest, unconfirmed] = await Promise.all([loadOpenCases(now, src), notIngested(now, src), ingestFresh(now), unconfirmedSends(now, src)]);
  const active = cases.filter((c) => !c.aged);
  const aged = cases.filter((c) => c.aged);
  const account = src.mail.accounts.find((a) => a.account === ACTIVE_MAIL_ACCOUNT);
  const mailFresh = Boolean(account && !account.stale);
  const stale = !mailFresh && !ingest;
  const state = mailFresh ? "fresh" : ingest ? "hub_only" : "unknown";
  const lastScanAt = mailFresh ? account!.lastSuccessfulCheckAt : null;
  // Buyers mail shows waiting whose email the hub has not ingested are part
  // of the queue too: they get Amazon's deadline from the mail timestamp.
  const mailOnly = missing.map((x) => ({ ...x, urgency: urgencyOf({ receivedAt: new Date(x.receivedAt), now, covered: false }) }));
  const overdue = active.filter((c) => c.urgency.flags.includes("overdue")).length + mailOnly.filter((x) => x.urgency.flags.includes("overdue")).length;
  const dueSoon = active.filter((c) => c.urgency.flags.includes("due_soon")).length + mailOnly.filter((x) => x.urgency.flags.includes("due_soon")).length;
  const waitingCount = active.length + mailOnly.length;

  const screenRu = src.screen.stale
    ? "экран Seller Central не проверен"
    : `экран Seller Central ${etTime(new Date(src.screen.lastScanAt as string))} ET: Response needed ${src.screen.metrics.responseNeeded}`;
  const sourceRu = mailFresh
    ? `почта Amazon, проверено ${etTime(new Date(lastScanAt as string))} ET`
    : ingest
      ? "приём писем хабом (сводка почты устарела)"
      : "НЕ ПРОВЕРЕНО: почта не читалась больше 45 минут";
  const lines: string[] = [];
  if (active.length || aged.length || missing.length || stale || unconfirmed.length) {
    lines.push(`Customer Service — ждут ответа: ${waitingCount}${overdue ? `, просрочено: ${overdue}` : ""}${dueSoon ? `, меньше 6 ч: ${dueSoon}` : ""}`);
    lines.push(`Источник: ${sourceRu}; ${screenRu}.`);
    if (active.length) lines.push("", ...active.map(digestLine));
    if (mailOnly.length)
      lines.push(
        "",
        ...mailOnly.map((x) => {
          const due = new Date(x.urgency.deadline);
          const when = x.urgency.hoursLeft <= 0 ? `срок был ${etTime(due)} ET` : `до ${etTime(due)} ET (осталось ${Math.max(1, Math.round(x.urgency.hoursLeft))} ч)`;
          return `ПИСЬМО НЕ ПРИНЯТО ХАБОМ · ${x.buyer} · ${x.order || "без номера заказа"} · ${when} · карточки не будет, ответить вручную`;
        })
      );
    if (unconfirmed.length)
      lines.push(
        "",
        ...unconfirmed.map((u) => `ОТПРАВКА НЕ ПОДТВЕРЖДЕНА ПОЧТОЙ · ${u.buyer || "покупатель"} · ${u.order || "без номера заказа"} · агент сообщил об отправке ${etTime(new Date(u.sentAt))} ET, письма-подтверждения Amazon нет — проверьте переписку в Seller Central`)
      );
    if (aged.length) lines.push("", `Старше ${ACTIVE_DAYS} дней без ответа в почте: ${aged.length} (${aged.map((c) => c.orderId || c.buyer || "?").join(", ")}) — проверить в Seller Central.`);
    if (active.some((c) => c.card?.status === "PUBLISHED")) lines.push("", "Ответь под карточкой: «отправляй» / «не так» / «доработать + комментарий».");
  }

  return {
    src,
    cases,
    view: {
      source: mailFresh ? "amazon_mail" : "hub_ingest",
      state,
      stale,
      readStatus: stale ? "unknown" : "ok",
      reason: stale ? "Не проверено: почта не читалась больше 45 минут" : null,
      lastScanAt,
      lastSuccessfulCheckAt: lastScanAt,
      generatedAt: now.toISOString(),
      coverage: stale ? null : { expected: waitingCount, read: active.length },
      metrics: {
        unread: null,
        responseNeeded: stale ? null : waitingCount,
        overSla: stale ? null : overdue,
        dueUnder6h: stale ? null : dueSoon,
        reportedUnresolved: null,
        aged: aged.length,
      },
      screen: { state: src.screen.state, lastScanAt: src.screen.lastScanAt, responseNeeded: src.screen.metrics.responseNeeded, reason: src.screen.reason },
      notIngested: mailOnly.map((x) => ({ order: x.order, buyer: x.buyer, lastMessageAt: x.receivedAt, deadline: x.urgency.deadline, hoursLeft: x.urgency.hoursLeft, overSla: x.urgency.flags.includes("overdue") })),
      unconfirmedSends: unconfirmed,
      errors: src.mail.errors,
      threads: cases.map((c) => ({
        order: c.orderId,
        buyer: c.buyer,
        storeIndex: c.storeIndex,
        status: "response_needed",
        receivedAt: c.receivedAt.toISOString(),
        deadline: c.urgency.deadline,
        hoursLeft: c.urgency.hoursLeft,
        overSla: c.urgency.flags.includes("overdue"),
        urgency: c.urgency.level,
        urgencyFlags: c.urgency.flags,
        aged: c.aged,
        mail: c.evidence.mail,
        screenCheck: c.evidence.screen,
        messageId: c.messageId,
        cardStatus: c.card?.status ?? null,
        cardId: c.card?.id ?? null,
        sendTaskStatus: c.sendTask?.status ?? null,
        // Who sends the approved reply; a queued one whose approval ran out waits for the owner again.
        sendMode: c.sendTask?.mode ?? null,
        sendApprovalExpired: c.sendTask?.expired ?? false,
        // Send was pressed and the thread left Amazon's "Response needed" list.
        sendLeftList: c.sendTask?.leftList ?? false,
        telegramLink: telegramLink(c.card?.telegramMessageId),
        stale: false,
        lastScanAt,
      })),
      digestRu: lines.length ? lines.join("\n") : "NO_REPLY",
    },
  };
}

/** The current queue: who waits, for how long, and what stands behind each case. */
export async function openThreads(now = new Date()) {
  return (await buildView(now)).view;
}

export async function inboxStatus(now = new Date()) {
  const { view, cases } = await buildView(now);
  const active = cases.filter((c) => !c.aged);
  return {
    ...view,
    totals: {
      unanswered: view.metrics.responseNeeded,
      overdue: view.metrics.overSla,
      dueUnder6h: view.metrics.dueUnder6h,
      noCard: view.stale ? null : active.filter((c) => !c.covered).length,
      cardsAwaitingOwner: view.stale ? null : active.filter((c) => c.card?.status === "PUBLISHED").length,
      aged: view.metrics.aged,
    },
    stores: [{ storeIndex: 1, state: view.state }],
    cases: view.threads,
  };
}

export interface ReconcileResult {
  open: number;
  built: { messageId: string; stage: string }[];
  deferred: number;
  /** Messages closed because mail shows our reply (or the no-reply list). */
  closedByMail: string[];
  notIngested: number;
  reopened: string[];
  createdFromInbox: string[];
  mismatches: string[];
  scansQueued: number;
  blockedTasksSkipped: number;
  /** Sends an executor claimed and never reported on: `released` sent nothing, `unknown` had a permit out. */
  abandonedSends: { released: string[]; unknown: string[] };
  alertCardId: null;
  errors: string[];
}

async function autobuildSince(): Promise<Date> {
  const row = await prisma.setting.findUnique({ where: { key: AUTOBUILD_SINCE_KEY } });
  const at = row ? Date.parse(row.value) : NaN;
  return Number.isFinite(at) ? new Date(at) : new Date(0);
}

/**
 * Cron, every 15 min. Closes what mail shows as answered, then builds the
 * cards the sync could not (pipeline error, time-out, a LOOKUP nobody took).
 * Never sends anything to a buyer.
 */
export async function reconcileInbox(opts: { now?: Date; budgetMs?: number; dryRun?: boolean } = {}): Promise<ReconcileResult> {
  const now = opts.now ?? new Date();
  const started = Date.now();
  const errors: string[] = [];
  const retired = opts.dryRun
    ? { count: 0 }
    : await prisma.csTask.updateMany({
        where: { kind: "INBOX_SCAN", status: { in: ["QUEUED", "CLAIMED"] } },
        data: { status: "CANCELLED", error: "Chrome inbox scanning permanently disabled" },
      });
  const src = await loadQueueSources(now);
  let closedByMail: string[] = [];
  if (!opts.dryRun) {
    try {
      closedByMail = await syncMailClosures(now, src);
    } catch (e) {
      errors.push(`mail closures: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
    try {
      const closedByScreen = await syncScreenClosures(now, src.screen);
      if (closedByScreen.length) closedByMail = [...new Set([...closedByMail, ...closedByScreen])];
    } catch (e) {
      errors.push(`screen closures: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }

  // Claims the sender never reported on: back to the owner, never retried blindly.
  let abandoned = { released: [] as string[], unknown: [] as string[] };
  if (!opts.dryRun) {
    try {
      abandoned = await releaseAbandonedClaims(now);
    } catch (e) {
      errors.push(`abandoned claims: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }

  let cases = await loadOpenCases(now, src);
  const since = await autobuildSince();
  const built: ReconcileResult["built"] = [];
  let deferred = 0;
  for (const c of cases) {
    // The hold is on the NEWEST message: a follow-up that arrived after it gets
    // its card even when the case began before (2026-11-29: the buyer's second
    // message sat without a card because the first one predated the hold).
    if (c.covered || c.aged || c.newestReceivedAt < since) continue;
    if (now.getTime() - c.newestCreatedAt.getTime() < FRESH_SYNC_MIN * 60_000) continue;
    if (opts.dryRun) {
      built.push({ messageId: c.messageId, stage: "WOULD_BUILD" });
      continue;
    }
    if (opts.budgetMs && Date.now() - started > opts.budgetMs) {
      deferred++;
      continue;
    }
    try {
      if (c.lookupTask) {
        await prisma.csTask.updateMany({
          where: { id: c.lookupTask.id, status: "QUEUED" },
          data: { status: "CANCELLED", error: `no VPS agent within ${LOOKUP_STALE_MIN} min — card built without it (inbox watch)` },
        });
      }
      const { processCase } = await import("./cs-pipeline");
      const r = await processCase(c.messageId, { forceCard: true });
      built.push({ messageId: c.messageId, stage: r.stage });
    } catch (e) {
      errors.push(`${c.messageId}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }
  if (built.length && !opts.dryRun) cases = await loadOpenCases(now, src);
  const missing = await notIngested(now, src);

  return {
    open: cases.filter((c) => !c.aged).length,
    built,
    deferred,
    closedByMail,
    notIngested: missing.length,
    reopened: [],
    createdFromInbox: [],
    mismatches: [],
    scansQueued: 0,
    blockedTasksSkipped: retired.count,
    abandonedSends: abandoned,
    alertCardId: null,
    errors: [...errors, ...src.mail.errors.filter((e) => e.account === ACTIVE_MAIL_ACCOUNT).map((e) => `${e.account}: ${e.error}`)],
  };
}

/**
 * The screen as a cross-check on a mail confirmation: a fresh snapshot taken
 * AFTER our reply that still lists the order as Response needed wins over the
 * email (the buyer wrote again, or the reply did not land).
 */
export async function inboxStillNeedsReply(storeIndex: number, orderId: string, replySentAt: Date) {
  const view = await screenInbox();
  return view.threads.some((t) => t.storeIndex === storeIndex && t.order === orderId && t.lastScanAt && Date.parse(t.lastScanAt) > replySentAt.getTime());
}
