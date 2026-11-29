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
import { closeAnsweredByReply } from "./answered";
import { screenInbox } from "./screen-inbox";
import { caseEvidence, findMailItem, loadQueueSources, type CaseEvidence, type QueueSources } from "./case-queue";
import { urgencyOf, type Urgency, type UrgencyLevel } from "./inbox-rules";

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
/** Messages synced less than this ago are still being processed by the sync. */
const FRESH_SYNC_MIN = 10;
/** The hub's own Gmail ingest counts as current within this time. */
const INGEST_FRESH_MIN = 45;
/** Setting: reconcile builds missing cards only for messages received after this ISO time. */
export const AUTOBUILD_SINCE_KEY = "cs_autobuild_since_v1";

/** Mailbox of store 1, the only active Customer Service store (config.ts). */
const ACTIVE_MAIL_ACCOUNT = "amazon@salutem.solutions";
const LIVE_TASK = ["QUEUED", "CLAIMED"];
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
  card: { id: string; status: string; version: number; createdAt: Date; publishedAt: Date | null; telegramMessageId: string | null } | null;
  sendTask: { id: string; status: string; createdAt: Date } | null;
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
  receivedAt: true,
  createdAt: true,
  status: true,
  responseSentAt: true,
} as const;

async function openMessages(now: Date) {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
  return prisma.buyerMessage.findMany({
    where: {
      direction: "incoming",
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
  const [cards, tasks] = await Promise.all([
    prisma.csCard.findMany({ where: { buyerMessageId: { in: ids }, status: { in: LIVE_CARD } }, orderBy: { version: "desc" } }),
    prisma.csTask.findMany({ where: { buyerMessageId: { in: ids }, status: { in: LIVE_TASK } }, orderBy: { createdAt: "desc" } }),
  ]);

  const groups = new Map<string, typeof msgs>();
  for (const m of msgs) {
    const key = `${m.storeIndex}:${m.amazonOrderId || m.id}`;
    groups.set(key, [...(groups.get(key) || []), m]);
  }

  const out: OpenCase[] = [];
  for (const [key, list] of groups) {
    const at = (m: (typeof msgs)[number]) => (m.receivedAt || m.createdAt).getTime();
    list.sort((a, b) => at(a) - at(b));
    const oldest = list[0];
    const newest = list[list.length - 1];
    const mids = new Set(list.map((m) => m.id));
    const card = cards.find((c) => mids.has(c.buyerMessageId)) || null;
    const sendTask = tasks.find((t) => mids.has(t.buyerMessageId) && t.kind === "SEND") || null;
    const lookupTask = tasks.find((t) => mids.has(t.buyerMessageId) && t.kind === "LOOKUP") || null;
    const lookupLive = Boolean(lookupTask) && now.getTime() - lookupTask!.createdAt.getTime() < LOOKUP_STALE_MIN * 60_000;
    const covered = Boolean(card) || Boolean(sendTask) || lookupLive;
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
      card: card
        ? { id: card.id, status: card.status, version: card.version, createdAt: card.createdAt, publishedAt: card.publishedAt, telegramMessageId: card.telegramMessageId }
        : null,
      sendTask: sendTask ? { id: sendTask.id, status: sendTask.status, createdAt: sendTask.createdAt } : null,
      lookupTask: lookupTask ? { id: lookupTask.id, status: lookupTask.status, createdAt: lookupTask.createdAt } : null,
      covered,
      urgency: urgencyOf({ receivedAt, now, card, sendTask, covered }),
      evidence,
      aged: now.getTime() - receivedAt.getTime() > ACTIVE_DAYS * 86_400_000,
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
export async function syncMailClosures(now: Date, src: QueueSources): Promise<string[]> {
  const closed: string[] = [];
  const done = new Set<string>();
  for (const m of await openMessages(now)) {
    const ev = caseEvidence(m, src);
    if (ev.mail === "answered" && ev.replyAt) {
      const sentAt = new Date(ev.replyAt);
      if (m.amazonOrderId) {
        const key = `${m.storeIndex}:${m.amazonOrderId}:${ev.replyAt}`;
        if (done.has(key)) continue;
        done.add(key);
        closed.push(...(await closeAnsweredByReply(m.storeIndex, m.amazonOrderId, sentAt, "SELLER_CENTRAL")));
      } else {
        const note = `Ответ продавца; source=SELLER_CENTRAL; sentAt=${ev.replyAt}`;
        await prisma.buyerMessage.update({
          where: { id: m.id },
          data: { status: "SENT", responseSentVia: "SELLER_CENTRAL", responseSentAt: sentAt, caseStage: "SENT", resolution: note },
        });
        await prisma.csCard.updateMany({ where: { buyerMessageId: m.id, status: { in: [...LIVE_CARD, "SEND_FAILED"] } }, data: { status: "SENT", ownerComment: note } });
        closed.push(m.id);
      }
    } else if (ev.mail === "closed") {
      const note = "Ответ не требуется: ветка в списке cs_mail_ignore (почта)";
      await prisma.buyerMessage.update({ where: { id: m.id }, data: { status: "RESOLVED", caseStage: "CLOSED", resolution: note } });
      await prisma.csCard.updateMany({ where: { buyerMessageId: m.id, status: { in: LIVE_CARD } }, data: { status: "SUPERSEDED", ownerComment: note } });
      await prisma.csTask.updateMany({ where: { buyerMessageId: m.id, status: "QUEUED" }, data: { status: "CANCELLED", error: note } });
      closed.push(m.id);
    }
  }
  return closed;
}

/** Mail shows a buyer waiting, but the hub never ingested the message. */
async function notIngested(src: QueueSources): Promise<{ order: string | null; buyer: string; lastMessageAt: string | null }[]> {
  const waiting = src.mail.items.filter((i) => (i.status ?? "awaiting_reply") === "awaiting_reply");
  if (!waiting.length) return [];
  const orders = waiting.map((i) => i.order).filter((x): x is string => Boolean(x));
  const threads = waiting.flatMap((i) => i.threadIds ?? [i.thread]);
  const known = await prisma.buyerMessage.findMany({
    where: { direction: "incoming", channel: "Amazon", OR: [{ amazonOrderId: { in: orders } }, { gmailThreadId: { in: threads } }] },
    select: { storeEmail: true, amazonOrderId: true, gmailThreadId: true },
  });
  return waiting
    .filter((i) => !known.some((k) => findMailItem([i], k)))
    .map((i) => ({ order: i.order ?? null, buyer: i.buyer, lastMessageAt: i.lastMessageAt ?? null }));
}

const LEVEL_RU: Record<UrgencyLevel, string> = {
  overdue: "ПРОСРОЧЕНО",
  due_soon: "МЕНЬШЕ 6 Ч",
  no_card: "НЕТ КАРТОЧКИ",
  send_stuck: "ОТПРАВКА ЗАСТРЯЛА",
  card_stale: "ЖДЁТ РЕШЕНИЯ",
  ok: "в срок",
};

function cardStateRu(c: OpenCase): string {
  if (c.sendTask) return `ответ утверждён, отправка ${c.sendTask.status} с ${etTime(c.sendTask.createdAt)} ET`;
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

async function ingestFresh(now: Date): Promise<boolean> {
  const last = await prisma.syncLog.findFirst({ where: { jobName: "customer-hub-sync", status: "done" }, orderBy: { startedAt: "desc" }, select: { startedAt: true } });
  return Boolean(last && now.getTime() - last.startedAt.getTime() < INGEST_FRESH_MIN * 60_000);
}

async function buildView(now: Date) {
  const src = await loadQueueSources(now);
  const [cases, missing, ingest] = await Promise.all([loadOpenCases(now, src), notIngested(src), ingestFresh(now)]);
  const active = cases.filter((c) => !c.aged);
  const aged = cases.filter((c) => c.aged);
  const account = src.mail.accounts.find((a) => a.account === ACTIVE_MAIL_ACCOUNT);
  const mailFresh = Boolean(account && !account.stale);
  const stale = !mailFresh && !ingest;
  const state = mailFresh ? "fresh" : ingest ? "hub_only" : "unknown";
  const lastScanAt = mailFresh ? account!.lastSuccessfulCheckAt : null;
  const overdue = active.filter((c) => c.urgency.flags.includes("overdue")).length;
  const dueSoon = active.filter((c) => c.urgency.flags.includes("due_soon")).length;

  const screenRu = src.screen.stale
    ? "экран Seller Central не проверен"
    : `экран Seller Central ${etTime(new Date(src.screen.lastScanAt as string))} ET: Response needed ${src.screen.metrics.responseNeeded}`;
  const sourceRu = mailFresh
    ? `почта Amazon, проверено ${etTime(new Date(lastScanAt as string))} ET`
    : ingest
      ? "приём писем хабом (сводка почты устарела)"
      : "НЕ ПРОВЕРЕНО: почта не читалась больше 45 минут";
  const lines: string[] = [];
  if (active.length || aged.length || missing.length || stale) {
    lines.push(`Customer Service — ждут ответа: ${active.length}${overdue ? `, просрочено: ${overdue}` : ""}${dueSoon ? `, меньше 6 ч: ${dueSoon}` : ""}`);
    lines.push(`Источник: ${sourceRu}; ${screenRu}.`);
    if (active.length) lines.push("", ...active.map(digestLine));
    if (missing.length) lines.push("", ...missing.map((x) => `В почте есть, хаб не принял: ${x.buyer} · ${x.order || "без номера заказа"}`));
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
      coverage: stale ? null : { expected: active.length, read: active.length },
      metrics: {
        unread: null,
        responseNeeded: stale ? null : active.length,
        overSla: stale ? null : overdue,
        dueUnder6h: stale ? null : dueSoon,
        reportedUnresolved: null,
        aged: aged.length,
      },
      screen: { state: src.screen.state, lastScanAt: src.screen.lastScanAt, responseNeeded: src.screen.metrics.responseNeeded, reason: src.screen.reason },
      notIngested: missing,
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
  }

  let cases = await loadOpenCases(now, src);
  const since = await autobuildSince();
  const built: ReconcileResult["built"] = [];
  let deferred = 0;
  for (const c of cases) {
    if (c.covered || c.aged || c.receivedAt < since) continue;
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
  const missing = await notIngested(src);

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
