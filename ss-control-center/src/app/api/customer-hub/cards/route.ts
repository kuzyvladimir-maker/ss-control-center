/**
 * GET /api/customer-hub/cards?messageId=… — the decision card of one case for
 * the command center screen: facts, Russian translation, the proposed reply,
 * its state and the state of sending. `summary` is the same case as structured
 * data (card-summary.ts) so the screen does not have to parse prose.
 * `autoSend` is the owner's switch and whether the VPS sender is on duty.
 */
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth-server";
import { SEND_APPROVAL_TTL_H, autoSendState } from "@/lib/customer-hub/send-verification";
import { approvalExpired, nothingSent, sendModeOf } from "@/lib/customer-hub/cs-tasks";
import { caseEvidence, loadQueueSources, newerBuyerMessages, openSiblings } from "@/lib/customer-hub/case-queue";
import { buildCardSummary } from "@/lib/customer-hub/card-summary";
import { productPhoto } from "@/lib/customer-hub/product-photo";
import { approvalHistory, type ApprovalEvent } from "@/lib/customer-hub/approval-history";

/** What the sender reported about the Send click itself. */
function sendReport(resultJson: string | null) {
  try {
    const r = resultJson ? (JSON.parse(resultJson) as { phase?: string; leftResponseNeeded?: boolean; sendClickedAt?: string; retryAt?: string; abandoned?: boolean; recoverableClaim?: unknown }) : {};
    const sendClickedAt = typeof r.sendClickedAt === "string" ? r.sendClickedAt : null;
    return {
      leftResponseNeeded: r.leftResponseNeeded === true,
      sendClickedAt,
      checkingReceipt: r.phase === "verify" && Boolean(sendClickedAt),
      waitingForSenderReport: r.abandoned === true && typeof r.recoverableClaim === "string",
      retryAt: typeof r.retryAt === "string" ? r.retryAt : null,
    };
  } catch {
    return { leftResponseNeeded: false, sendClickedAt: null, checkingReceipt: false, waitingForSenderReport: false, retryAt: null };
  }
}

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const messageId = request.nextUrl.searchParams.get("messageId");
  if (!messageId) return NextResponse.json({ error: "messageId is required" }, { status: 400 });
  const message = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  if (!message) return NextResponse.json({ error: "Message not found" }, { status: 404 });
  // The relay email often hides the buyer's name; the mail history has it.
  const buyerName = message.customerName || caseEvidence(message, await loadQueueSources()).buyer;
  const [cards, task, autoSend, siblings, newer, productImage, approvals] = await Promise.all([
    prisma.csCard.findMany({ where: { buyerMessageId: messageId }, orderBy: { version: "desc" }, take: 5 }),
    prisma.csTask.findFirst({ where: { buyerMessageId: messageId, kind: "SEND" }, orderBy: { createdAt: "desc" } }),
    autoSendState(prisma),
    openSiblings(message),
    newerBuyerMessages(message),
    // The listing's main photo, so the owner sees at a glance what was bought.
    productPhoto(message.asin, message.storeIndex).catch(() => null),
    approvalHistory(messageId).catch(() => null),
  ]);
  // Older approvals are backed by the SEND task. A bare card status could still
  // be reverted while enqueueing, so it is insufficient to reconstruct an approval.
  const approvedCard = task?.approvedAt && cards.find(c => c.id === task.cardId);
  if (approvals && approvedCard && task?.approvedAt && !approvals.some(a => a.cardId === approvedCard.id && a.action === "approve" && a.outcome === "accepted")) {
    // Changing sending mode renews task.approvedAt. The card keeps the time
    // of the original decision, whose original mode may no longer be known.
    const legacy: ApprovalEvent = { cardId: approvedCard.id, version: approvedCard.version, at: (approvedCard.decidedAt ?? task.approvedAt).toISOString(), action: "approve", mode: null, outcome: "accepted" };
    approvals.push(legacy);
    approvals.sort((a, b) => b.at.localeCompare(a.at));
  }
  // The buyer wrote again after this message: its card and reply are out of date.
  const newerMessage = newer.length ? { id: newer[newer.length - 1].id, receivedAt: newer[newer.length - 1].at.toISOString(), count: newer.length } : null;
  const latest = cards[0] ?? null;
  let payload: Record<string, unknown> | null = null;
  try {
    payload = latest ? JSON.parse(latest.cardJson) : null;
  } catch {
    payload = null;
  }
  // The card was written from one snapshot of the facts; a later collection
  // replaces the snapshot on the message before a new card exists.
  const factsMatchCard =
    typeof payload?.evidenceHash === "string" && message.caseDataJson
      ? createHash("sha256").update(message.caseDataJson).digest("hex") === payload.evidenceHash
      : null;
  const actionable = Boolean(!newerMessage && latest && (["PENDING", "PUBLISHED"].includes(latest.status) || (["WRONG", "REWORK"].includes(latest.status) && !latest.ownerComment)) && payload?.cardId === latest.id && payload.kind !== "info" && payload.kind !== "alert");
  return NextResponse.json(
    {
      message: { id: message.id, amazonOrderId: message.amazonOrderId, customerName: buyerName, status: message.status, responseSentAt: message.responseSentAt, responseSentVia: message.responseSentVia, caseStage: message.caseStage, deadline: new Date(siblings[0].at.getTime() + 24 * 3600_000).toISOString() },
      // The exact text an approval would send: the owner's own edit wins over the draft.
      finalReply: (message.editedResponse || message.suggestedResponse || "").trim() || null,
      finalReplyRu: (message.editedResponse ? message.editedResponseRu : message.suggestedResponseRu) || null,
      card: latest
        ? { id: latest.id, version: latest.version, status: latest.status, createdAt: latest.createdAt, publishedAt: latest.publishedAt, decision: latest.decision, decidedAt: latest.decidedAt, ownerComment: latest.ownerComment, payload }
        : null,
      summary: buildCardSummary(message, { buyerName, payload }),
      productImage,
      factsMatchCard,
      newerMessage,
      // Only the signed-in owner (admin) decides; token clients never do.
      canDecide: user.role === "admin" && !request.headers.get("authorization"),
      actionable,
      approvals,
      versions: cards.map((c) => ({ id: c.id, version: c.version, status: c.status, createdAt: c.createdAt })),
      // Who sends the approved reply and where that stands. `nothingSent` =
      // the last automatic attempt provably typed or sent nothing.
      send: task
        ? {
            id: task.id,
            status: task.status,
            mode: sendModeOf(task),
            approvedAt: task.approvedAt,
            approvedBy: task.approvedBy,
            approvalExpiresAt: task.approvedAt ? new Date(task.approvedAt.getTime() + SEND_APPROVAL_TTL_H * 3600_000).toISOString() : null,
            // Older than 24 h: nothing takes it until the owner approves again.
            approvalExpired: approvalExpired(task),
            claimedAt: task.claimedAt,
            completedAt: task.completedAt,
            nothingSent: nothingSent(task),
            ...sendReport(task.resultJson),
            error: task.error,
          }
        : null,
      autoSend,
      transportEnabled: autoSend.enabled,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
