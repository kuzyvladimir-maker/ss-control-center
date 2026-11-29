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
 * This replaces the 2026-11-18 rule "only a fresh screen snapshot establishes
 * the queue", under which no card could be built or published while the
 * screen collector was down (it was, from 23.11). On 29.11 the mail view and
 * the owner's Seller Central screen listed the same five buyers.
 */
import { mailInbox } from "./mail-inbox";
import { screenInbox } from "./screen-inbox";
import { RESPONSE_WINDOW_H } from "./inbox-rules";
import type { MailItem } from "./mail-inbox-rules";

export const CASE_SOURCE_MAIL = "amazon_mail" as const;
/** Mail history is stale; the case rests on the hub's own Gmail ingest. */
export const CASE_SOURCE_HUB = "hub_ingest" as const;

export type MailVerdict = "awaiting" | "answered" | "closed" | "unknown";
export type ScreenVerdict = "listed" | "not_listed" | "unknown";

/** What the mail history says about one buyer message. Pure. */
export function mailVerdict(
  item: Pick<MailItem, "status" | "lastMessageAt"> | null | undefined,
  receivedAt: Date
): MailVerdict {
  if (!item) return "unknown";
  if (item.status === "resolved") return "closed";
  if (item.status === "sent") {
    const last = Date.parse(item.lastMessageAt || "");
    // A reply answers only a message that arrived before it (brenda, 01.11).
    return Number.isFinite(last) && last > receivedAt.getTime() ? "answered" : "awaiting";
  }
  return "awaiting";
}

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

export interface CaseMessage {
  id: string;
  storeIndex: number;
  storeEmail: string | null;
  amazonOrderId: string | null;
  gmailThreadId: string | null;
  receivedAt: Date | null;
  createdAt: Date;
  status: string;
  responseSentAt: Date | null;
}

/** The mail conversation of a hub message: same mailbox, same order or Gmail thread. */
export function findMailItem(
  items: MailItem[],
  m: Pick<CaseMessage, "storeEmail" | "amazonOrderId" | "gmailThreadId">
): MailItem | null {
  const mine = items.filter((i) => !m.storeEmail || i.account === m.storeEmail);
  return (
    (m.amazonOrderId ? mine.find((i) => i.order === m.amazonOrderId) : undefined) ||
    (m.gmailThreadId ? mine.find((i) => (i.threadIds ?? [i.thread]).includes(m.gmailThreadId as string)) : undefined) ||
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
  /** When mail shows our reply: the time Amazon confirmed it. */
  replyAt: string | null;
  /** Buyer name as Amazon mail shows it (the hub row may lack one). */
  buyer: string | null;
}

/** Seller mailbox per store, for rows saved without one (screen-review cases). */
const STORE_MAILBOX: Record<number, string> = { 1: "amazon@salutem.solutions" };

export function caseEvidence(m: CaseMessage, src: QueueSources): CaseEvidence {
  const receivedAt = m.receivedAt || m.createdAt;
  const mailbox = m.storeEmail || STORE_MAILBOX[m.storeIndex] || null;
  const account = src.mail.accounts.find((a) => a.account === mailbox);
  const mailFresh = Boolean(account && !account.stale);
  const item = mailFresh ? findMailItem(src.mail.historyItems, { ...m, storeEmail: mailbox }) : null;
  const mail = mailFresh ? mailVerdict(item, receivedAt) : "unknown";
  return {
    source: mailFresh ? CASE_SOURCE_MAIL : CASE_SOURCE_HUB,
    lastScanAt: mailFresh ? account!.lastSuccessfulCheckAt : null,
    mail,
    screen: screenVerdict(src.screen, m.amazonOrderId, receivedAt),
    deadline: new Date(receivedAt.getTime() + RESPONSE_WINDOW_H * 3600_000).toISOString(),
    replyAt: mail === "answered" ? item!.lastMessageAt ?? null : null,
    buyer: item?.buyer ?? null,
  };
}

/**
 * Throws when the case is already closed; otherwise returns what backs it.
 * Missing or stale evidence never blocks: only a positive "already answered"
 * does.
 */
export async function assertCaseOpen(m: CaseMessage, src?: QueueSources): Promise<CaseEvidence> {
  if (m.responseSentAt || ["SENT", "RESOLVED", "CLOSED"].includes(m.status))
    throw new Error("Publication blocked: the hub already records a reply or closure for this message");
  const ev = caseEvidence(m, src ?? (await loadQueueSources()));
  if (ev.mail === "answered") throw new Error("Publication blocked: Amazon mail shows our reply after this buyer message");
  if (ev.mail === "closed") throw new Error("Publication blocked: thread is on the no-reply-needed list");
  return ev;
}
