/**
 * When is a buyer message answered? Only by a reply sent AFTER it.
 *
 * Owner, topic 42, 2026-11-01: brenda's 31.10 follow-up (114-2471869-1927461)
 * was closed as "answered in Seller Central" 3 s after its card was built —
 * the confirmation sweep took our 26.10 reply confirmation for the same order
 * (7-day window) without comparing times. Kept free of cs-pipeline imports so
 * the task queue (cs-tasks.ts) can use it without an import cycle.
 */
import { prisma } from "@/lib/prisma";
import { replyAnswers } from "./inbox-rules";
import { isCaseKey, type parseOrderlessReceipt } from "./gmail-parser";
import { createHash } from "node:crypto";

type OrderlessReceipt = NonNullable<ReturnType<typeof parseOrderlessReceipt>>;

export function matchesOrderlessReceipt(
  receipt: OrderlessReceipt,
  task: {payloadJson: string; resultJson: string | null; approvedAt: Date | null},
  message: {gmailThreadId: string | null; customerName: string | null; receivedAt: Date | null; createdAt: Date},
) {
  if (!task.approvedAt || task.approvedAt > receipt.sentAt || (message.receivedAt || message.createdAt) >= receipt.sentAt ||
      message.customerName !== receipt.buyer) return false;
  try {
    const payload = JSON.parse(task.payloadJson);
    const normal = (value: string) => value.replace(/\s+/g, " ").trim();
    if (typeof payload.body !== "string" || !normal(payload.body) || normal(payload.body) !== normal(receipt.body)) return false;
    if (message.gmailThreadId && message.gmailThreadId === receipt.gmailThreadId) return true;
    // Amazon can put the receipt in a new mail thread. Bind it to the single
    // permitted click on this specific Seller Central conversation and exact text.
    const report = JSON.parse(task.resultJson || "{}");
    const permit = report.permitIssued;
    return isCaseKey(payload.caseKey) && permit?.caseKey === payload.caseKey &&
      permit.bodySha256 === createHash("sha256").update(payload.body).digest("hex") &&
      agentClickedThis(task.resultJson, receipt.sentAt);
  } catch { return false; }
}

export async function closeOrderlessReceipt(storeIndex: number, mailbox: string, receipt: OrderlessReceipt) {
  const messages = await prisma.buyerMessage.findMany({where: {storeIndex, storeEmail: mailbox, amazonOrderId: null,
    customerName: receipt.buyer, direction: "incoming", status: {in: OPEN_STATUS}, responseSentAt: null}});
  if (!messages.length) return false;
  const tasks = await prisma.csTask.findMany({where: {kind: "SEND", storeIndex, amazonOrderId: null,
    buyerMessageId: {in: messages.map(m => m.id)}, approvedAt: {lte: receipt.sentAt}, status: {in: ["CLAIMED", "MANUAL", "QUEUED", "UNKNOWN", "FAILED", "BLOCKED"]}}});
  const matches = messages.filter(m => tasks.some(t => t.buyerMessageId === m.id && matchesOrderlessReceipt(receipt, t, m)));
  return matches.length === 1 && closeMessageAnswered(matches[0].id, receipt.sentAt, "SELLER_CENTRAL");
}

const OPEN_STATUS = ["NEW", "ANALYZED"];
const LIVE_CARD = ["PENDING", "PUBLISHED", "WRONG", "REWORK", "APPROVED", "SEND_FAILED"];
type Via = "SELLER_CENTRAL" | "VPS_AGENT";

/**
 * Amazon's confirmation email that follows the sender's own Send click is the
 * agent's reply, not one typed by hand. Two things must hold:
 * - the sender got PAST the click: its last recorded phase is "verify" (the
 *   phase "send" is written before the click, so an attempt that died there
 *   proves nothing — a manual reply minutes later would otherwise be credited
 *   to the agent);
 * - the email follows the click closely. The click is on the hub clock, the
 *   email on the mail clock: two minutes of slack before, five after (the
 *   confirmations of 29.11 came 12–40 seconds after the click).
 * Anything else stays "sent in Seller Central" — by whom is not known.
 */
const AGENT_CLICK_BEFORE_MS = 2 * 60_000;
const AGENT_CLICK_AFTER_MS = 5 * 60_000;
export function agentClickedThis(resultJson: string | null | undefined, sentAt: Date): boolean {
  try {
    const result = JSON.parse(resultJson || "{}") as { sendClickedAt?: unknown; phase?: unknown };
    if (result.phase !== "verify" || typeof result.sendClickedAt !== "string") return false;
    const gap = sentAt.getTime() - Date.parse(result.sendClickedAt);
    return Number.isFinite(gap) && gap >= -AGENT_CLICK_BEFORE_MS && gap <= AGENT_CLICK_AFTER_MS;
  } catch {
    return false;
  }
}

/**
 * Record that ONE buyer message was answered at `sentAt` (reply seen in mail
 * or reported by the VPS agent). Retires its cards and every pending or
 * unresolved SEND for it: a queued reply must not go out after a manual one,
 * and an UNKNOWN attempt that mail now confirms must not block the order's
 * next reply. A SEND that an executor holds right now (CLAIMED) is left to
 * report first. Returns false when nothing was closed.
 */
export async function closeMessageAnswered(messageId: string, sentAt: Date, via: Via): Promise<boolean> {
  const note = `Ответ продавца; source=${via}; sentAt=${sentAt.toISOString()}`;
  return prisma.$transaction(async (tx) => {
    if (await tx.csTask.findFirst({ where: { buyerMessageId: messageId, kind: "SEND", status: "CLAIMED" } })) return false;
    // Who sent it: a reply seen in mail right after the sender pressed Send for this order
    // is the agent's (one reply answers the whole thread, so the order is what is matched).
    let sentBy: Via = via;
    if (via === "SELLER_CENTRAL") {
      const msg = await tx.buyerMessage.findUnique({ where: { id: messageId }, select: { amazonOrderId: true, storeIndex: true } });
      const sends = await tx.csTask.findMany({
        where: { kind: "SEND", OR: [{ buyerMessageId: messageId }, ...(msg?.amazonOrderId && msg.storeIndex != null ? [{ amazonOrderId: msg.amazonOrderId, storeIndex: msg.storeIndex }] : [])] },
        select: { resultJson: true },
      });
      if (sends.some((t) => agentClickedThis(t.resultJson, sentAt))) sentBy = "VPS_AGENT";
    }
    const changed = await tx.buyerMessage.updateMany({
      where: { id: messageId, status: { in: OPEN_STATUS }, responseSentAt: null },
      data: { status: "SENT", responseSentVia: sentBy, responseSentAt: sentAt, caseStage: "SENT", resolution: sentBy === via ? note : `${note}; sentBy=${sentBy}` },
    });
    if (changed.count !== 1) return false;
    await tx.csCard.updateMany({ where: { buyerMessageId: messageId, status: { in: LIVE_CARD } }, data: { status: "SENT", ownerComment: note } });
    await tx.csTask.updateMany({
      where: { buyerMessageId: messageId, status: { in: ["QUEUED", "MANUAL", "UNKNOWN", "FAILED", "BLOCKED"] } },
      // The label must say who sent it: the sender's own reply confirmed by
      // Amazon read "answered in Seller Central" and looked like a reply that
      // never went out (owner, 2026-12-16).
      data: { status: "CANCELLED", error: sentBy === "VPS_AGENT"
        ? `Sent by the VPS sender; Amazon confirmed it at ${sentAt.toISOString()}`
        : `Already answered via ${via} at ${sentAt.toISOString()}` },
    });
    return true;
  });
}

/**
 * Close every still-open incoming message of the order that a reply sent at
 * `sentAt` answers (one Seller Central reply answers the whole thread), and
 * supersede their open cards. Messages that arrived after the reply stay open.
 *
 * Owner, 2026-11-29: Amazon's "Your e-mail to …" confirmation is the signal
 * that a case is handled — a reply typed by hand in Seller Central closes it
 * here. (Between 18.11 and 29.11 only a verified VPS send could.)
 *
 * `sentAt` must be on the same clock as the hub's `receivedAt` (the email
 * Date header). The mail-history path uses exact message evidence instead
 * (case-queue.ts) and closes one message at a time.
 */
export async function closeAnsweredByReply(
  storeIndex: number,
  orderId: string,
  sentAt: Date,
  via: Via,
  opts: { exceptId?: string; skip?: (messageId: string) => Promise<boolean> } = {}
): Promise<string[]> {
  const open = await prisma.buyerMessage.findMany({
    where: {
      storeIndex,
      amazonOrderId: orderId,
      direction: "incoming",
      status: { in: OPEN_STATUS },
      responseSentAt: null,
      ...(opts.exceptId ? { id: { not: opts.exceptId } } : {}),
    },
    select: { id: true, receivedAt: true, createdAt: true },
  });
  const closed: string[] = [];
  for (const m of open) {
    if (!replyAnswers(m.receivedAt || m.createdAt, sentAt)) continue;
    if (opts.skip && (await opts.skip(m.id))) continue;
    if (await closeMessageAnswered(m.id, sentAt, via)) closed.push(m.id);
  }
  return closed;
}
