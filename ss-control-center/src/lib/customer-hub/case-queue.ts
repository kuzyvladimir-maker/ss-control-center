/**
 * Who is waiting for a reply — owner decision, 2026-11-29 (thread «Customer Hub»).
 *
 * Mail is the signal. A buyer email opens a case and starts Amazon's 24-hour
 * clock. The case is closed by Amazon's "Your e-mail to …" confirmation of
 * our reply (mail history), by a verified VPS send, by a manual close receipt
 * or by the mail ignore list ("no reply needed").
 *
 * The Seller Central screen snapshot is a cross-check only: it annotates a
 * case ("listed" / "not listed"), it is never required and it never closes
 * one — an unread or misread screen must not hide a waiting buyer.
 *
 * Evidence is exact (review, 2026-11-29): a hub message counts as answered
 * only when the mail conversation CONTAINS that very Gmail message and shows
 * a seller message after it, both timed by the same clock (Gmail's arrival
 * time). The hub's own `receivedAt` is the email's Date header — a different
 * clock — so comparing the two could let a reply sent at 10:00 (arriving
 * 10:05) close a follow-up written at 10:03. Ambiguous chronology stays open.
 *
 * This replaces the 2026-11-18 rule "only a fresh screen snapshot establishes
 * the queue", under which no card could be built or published while the
 * screen collector was down (it was, from 23.11). On 29.11 the mail view and
 * the owner's Seller Central screen listed the same five buyers.
 */
import { prisma } from "@/lib/prisma";
import { mailInbox } from "./mail-inbox";
import { screenInbox } from "./screen-inbox";
import { RESPONSE_WINDOW_H } from "./inbox-rules";
import type { MailItem } from "./mail-inbox-rules";

export const CASE_SOURCE_MAIL = "amazon_mail" as const;
/** Mail history is stale; the case rests on the hub's own Gmail ingest. */
export const CASE_SOURCE_HUB = "hub_ingest" as const;
/**
 * Rows without a Gmail message id (screen-review cases) can only be compared
 * by time across two clocks; a reply must be later by at least this much.
 */
export const CLOCK_SKEW_MS = 15 * 60_000;

export type MailVerdict = "awaiting" | "answered" | "closed" | "unknown";
export type ScreenVerdict = "listed" | "not_listed" | "unknown";

export interface CaseMessage {
  id: string;
  storeIndex: number;
  storeEmail: string | null;
  amazonOrderId: string | null;
  gmailThreadId: string | null;
  gmailMessageId: string | null;
  receivedAt: Date | null;
  createdAt: Date;
  status: string;
  responseSentAt: Date | null;
}

type MailProbe = Pick<CaseMessage, "gmailMessageId" | "receivedAt" | "createdAt">;

/**
 * What the mail history says about one buyer message, and when we replied.
 * Pure. `item` is the mail conversation of that message (findMailItem).
 */
export function mailEvidence(item: MailItem | null | undefined, m: MailProbe): { verdict: MailVerdict; replyAt: string | null } {
  if (!item) return { verdict: "unknown", replyAt: null };
  const messages = item.messages ?? [];
  const firstSellerAfter = (t: number) =>
    messages
      .filter((x) => x.sender === "seller" && Date.parse(x.date) > t)
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))[0] ?? null;

  if (m.gmailMessageId) {
    const mine = messages.find((x) => x.id === m.gmailMessageId);
    // The snapshot has not seen this message yet: it proves nothing about it.
    if (!mine) return { verdict: "unknown", replyAt: null };
    const reply = firstSellerAfter(Date.parse(mine.date));
    if (reply) return { verdict: "answered", replyAt: reply.date };
    // The ignore list is scoped to the messages the reviewer saw (cutoff in
    // cs_mail_unanswered.py), and this one is in the snapshot.
    return { verdict: item.status === "resolved" ? "closed" : "awaiting", replyAt: null };
  }

  // No Gmail id (screen-review row): two clocks, so demand a clear margin.
  const at = (m.receivedAt || m.createdAt).getTime() + CLOCK_SKEW_MS;
  const reply = firstSellerAfter(at);
  if (reply) return { verdict: "answered", replyAt: reply.date };
  if (!messages.length && item.status === "sent") {
    const last = Date.parse(item.lastMessageAt || "");
    if (Number.isFinite(last) && last > at) return { verdict: "answered", replyAt: item.lastMessageAt as string };
  }
  const buyerAfter = messages.some((x) => x.sender === "buyer" && Date.parse(x.date) > at);
  return { verdict: item.status === "resolved" && !buyerAfter ? "closed" : "awaiting", replyAt: null };
}

export const mailVerdict = (item: MailItem | null | undefined, m: MailProbe): MailVerdict => mailEvidence(item, m).verdict;

/** What the Seller Central screen snapshot says about one order. Pure. */
export function screenVerdict(
  view: { stale: boolean; readStatus?: string; lastScanAt: string | null; threads: { order: string }[] },
  orderId: string | null,
  receivedAt: Date
): ScreenVerdict {
  if (!orderId || view.stale || !view.lastScanAt) return "unknown";
  if (view.threads.some((t) => t.order === orderId)) return "listed";
  // Absence counts only when the whole list was read after the message came.
  return view.readStatus === "ok" && Date.parse(view.lastScanAt) > receivedAt.getTime() ? "not_listed" : "unknown";
}

/**
 * The mail conversation of a hub message: same mailbox, same order — or the
 * same Gmail thread when order ids do not contradict each other (Gmail can
 * put two orders into one thread; the classifier splits them by order).
 */
export function findMailItem(
  items: MailItem[],
  m: Pick<CaseMessage, "storeEmail" | "amazonOrderId" | "gmailThreadId">
): MailItem | null {
  const mine = items.filter((i) => !m.storeEmail || i.account === m.storeEmail);
  return (
    (m.amazonOrderId ? mine.find((i) => i.order === m.amazonOrderId) : undefined) ||
    (m.gmailThreadId
      ? mine.find(
          (i) =>
            (i.threadIds ?? [i.thread]).includes(m.gmailThreadId as string) &&
            (!i.order || !m.amazonOrderId || i.order === m.amazonOrderId)
        )
      : undefined) ||
    null
  );
}

export interface QueueSources {
  mail: Awaited<ReturnType<typeof mailInbox>>;
  screen: Awaited<ReturnType<typeof screenInbox>>;
}

export async function loadQueueSources(now = new Date()): Promise<QueueSources> {
  const [mail, screen] = await Promise.all([mailInbox(now), screenInbox(now)]);
  return { mail, screen };
}

export interface CaseEvidence {
  /** Stored on the card as provenance. */
  source: typeof CASE_SOURCE_MAIL | typeof CASE_SOURCE_HUB;
  lastScanAt: string | null;
  mail: MailVerdict;
  screen: ScreenVerdict;
  /** Amazon's deadline: 24 hours from the buyer's message. */
  deadline: string;
  /** When mail shows our reply: the time Amazon confirmed it (mail clock). */
  replyAt: string | null;
  /** Buyer name as Amazon mail shows it (the hub row may lack one). */
  buyer: string | null;
}

/** Seller mailbox per store, for rows saved without one (screen-review cases). */
export const STORE_MAILBOX: Record<number, string> = { 1: "amazon@salutem.solutions" };

export function caseEvidence(m: CaseMessage, src: QueueSources): CaseEvidence {
  const receivedAt = m.receivedAt || m.createdAt;
  const mailbox = m.storeEmail || STORE_MAILBOX[m.storeIndex] || null;
  const account = src.mail.accounts.find((a) => a.account === mailbox);
  const mailFresh = Boolean(account && !account.stale);
  const item = mailFresh ? findMailItem(src.mail.historyItems, { ...m, storeEmail: mailbox }) : null;
  const ev = mailFresh ? mailEvidence(item, m) : { verdict: "unknown" as const, replyAt: null };
  return {
    source: mailFresh ? CASE_SOURCE_MAIL : CASE_SOURCE_HUB,
    lastScanAt: mailFresh ? account!.lastSuccessfulCheckAt : null,
    mail: ev.verdict,
    screen: screenVerdict(src.screen, m.amazonOrderId, receivedAt),
    deadline: new Date(receivedAt.getTime() + RESPONSE_WINDOW_H * 3600_000).toISOString(),
    replyAt: ev.replyAt,
    buyer: item?.buyer ?? null,
  };
}

/**
 * The other still-unanswered messages of the same case (same store and
 * order), oldest first, `m` included. Amazon's 24-hour clock runs from the
 * oldest of them; a card and a reply always belong to the newest.
 */
export async function openSiblings(m: Pick<CaseMessage, "id" | "storeIndex" | "amazonOrderId" | "receivedAt" | "createdAt"> & { gmailThreadId?: string | null }) {
  const self = { id: m.id, at: m.receivedAt || m.createdAt };
  if (!m.amazonOrderId && !m.gmailThreadId) return [self];
  const rows = await prisma.buyerMessage.findMany({
    // A row read off the Seller Central screen is a cross-check of a message,
    // not a message: it neither starts Amazon's clock nor retires a card.
    where: { storeIndex: m.storeIndex, amazonOrderId: m.amazonOrderId, ...(!m.amazonOrderId ? { gmailThreadId: m.gmailThreadId, channel: "Amazon" } : {}), direction: "incoming", status: { in: ["NEW", "ANALYZED"] }, responseSentAt: null, NOT: { source: "screenshot" } },
    select: { id: true, receivedAt: true, createdAt: true },
  });
  const all = rows.map((r) => ({ id: r.id, at: r.receivedAt || r.createdAt, key: arrivalKey(r) }));
  if (!all.some((r) => r.id === m.id)) all.push({ ...self, key: arrivalKey({ id: m.id, receivedAt: m.receivedAt, createdAt: m.createdAt }) });
  return all.sort((a, b) => compareArrival(a.key, b.key)).map(({ id, at }) => ({ id, at }));
}

/**
 * Buyer messages of the same order that arrived AFTER `m` and are still
 * unanswered, oldest first. A card or an approved reply for `m` was written
 * before the buyer said these: it must not be approved or sent — the case is
 * rebuilt on the newest message (owner case, 2026-11-29: a reply was approved
 * 17 minutes after the buyer's second message, and the screen did not say so).
 * Rows read off the Seller Central screen are a cross-check, never a message.
 */
export async function newerBuyerMessages(
  m: Pick<CaseMessage, "id" | "storeIndex" | "amazonOrderId" | "receivedAt" | "createdAt"> & { gmailThreadId?: string | null },
  db: Pick<typeof prisma, "buyerMessage"> = prisma,
) {
  // The same order — or, for a follow-up Amazon relayed without an order
  // number, the same Gmail thread.
  const same = [
    ...(m.amazonOrderId ? [{ amazonOrderId: m.amazonOrderId }] : []),
    ...(m.gmailThreadId ? [{ gmailThreadId: m.gmailThreadId, amazonOrderId: null }] : []),
  ];
  if (!same.length) return [];
  const rows = await db.buyerMessage.findMany({
    where: { storeIndex: m.storeIndex, OR: same, direction: "incoming", status: { in: ["NEW", "ANALYZED"] }, responseSentAt: null, id: { not: m.id }, NOT: { source: "screenshot" } },
    select: { id: true, receivedAt: true, createdAt: true },
  });
  const mine = arrivalKey({ id: m.id, receivedAt: m.receivedAt, createdAt: m.createdAt });
  return rows
    .filter((r) => compareArrival(arrivalKey(r), mine) > 0)
    .sort((a, b) => compareArrival(arrivalKey(a), arrivalKey(b)))
    .map((r) => ({ id: r.id, at: r.receivedAt || r.createdAt }));
}

/**
 * One order of arrival for the messages of a case, used wherever "the newest"
 * is decided: Amazon's time, then the hub's own, then the id — so two messages
 * with the same minute never both count as the latest, and never neither.
 */
type ArrivalKey = [number, number, string];
export const arrivalKey = (r: { id: string; receivedAt: Date | null; createdAt: Date }): ArrivalKey => [(r.receivedAt || r.createdAt).getTime(), r.createdAt.getTime(), r.id];
export const compareArrival = (a: ArrivalKey, b: ArrivalKey) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);

/**
 * What mail knows that the hub may not have ingested yet: a buyer message in
 * the same conversation that arrived after `m` (Gmail's own clock and message
 * ids). Null when mail is stale or has not seen `m` — that proves nothing.
 */
export function newerBuyerMessageInMail(m: CaseMessage, src: QueueSources): { at: string } | null {
  if (!m.gmailMessageId) return null;
  const mailbox = m.storeEmail || STORE_MAILBOX[m.storeIndex] || null;
  const account = src.mail.accounts.find((a) => a.account === mailbox);
  if (!account || account.stale) return null;
  const messages = findMailItem(src.mail.historyItems, { ...m, storeEmail: mailbox })?.messages ?? [];
  const mine = messages.find((x) => x.id === m.gmailMessageId);
  if (!mine) return null;
  const at = Date.parse(mine.date);
  const index = messages.indexOf(mine);
  // Later by Gmail's clock; within the same second, later in the conversation.
  const later = messages
    .filter((x, i) => x.sender === "buyer" && x.id !== mine.id && (Date.parse(x.date) > at || (Date.parse(x.date) === at && i > index)))
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return later.length ? { at: later[later.length - 1].date } : null;
}

export class ReplyOutdated extends Error {}

/**
 * A reply may be approved or sent for `m` only while the case is open AND `m`
 * is the buyer's latest word — by the hub's own rows and by the mail history,
 * which can know of a follow-up minutes before the hub ingests it. (A
 * follow-up that lands after this check is caught at the screen: the sender
 * compares the last buyer message of the live thread with the one the reply
 * answers, and asks for the permit only after that.)
 */
export async function assertReplyCurrent(m: CaseMessage, src?: QueueSources): Promise<CaseEvidence> {
  const sources = src ?? (await loadQueueSources());
  const ev = await assertCaseOpen(m, sources);
  const newer = await newerBuyerMessages(m);
  if (newer.length) throw new ReplyOutdated(`Blocked: the buyer wrote again at ${newer[newer.length - 1].at.toISOString()}, after the message this reply answers — the card is rebuilt on the new message`);
  const inMail = newerBuyerMessageInMail(m, sources);
  if (inMail) throw new ReplyOutdated(`Blocked: Amazon mail shows a newer buyer message (${inMail.at}) that the hub has not taken in yet — wait for its card`);
  return ev;
}

/**
 * Throws when the case is already closed; otherwise returns what backs it.
 * Missing or stale evidence never blocks: only a positive "already answered"
 * does.
 */
export async function assertCaseOpen(m: CaseMessage, src?: QueueSources): Promise<CaseEvidence> {
  if (m.responseSentAt || ["SENT", "RESOLVED", "CLOSED"].includes(m.status))
    throw new ReplyOutdated("Publication blocked: the hub already records a reply or closure for this message");
  const ev = caseEvidence(m, src ?? (await loadQueueSources()));
  if (ev.mail === "answered") throw new ReplyOutdated("Publication blocked: Amazon mail shows our reply after this buyer message");
  if (ev.mail === "closed") throw new ReplyOutdated("Publication blocked: thread is on the no-reply-needed list");
  return ev;
}
