/**
 * GET /api/customer-hub/cards?messageId=… — the decision card of one case for
 * the command center screen: facts, Russian translation, the proposed reply,
 * its state and the state of sending. `summary` is the same case as structured
 * data (card-summary.ts) so the screen does not have to parse prose.
 */
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth-server";
import { sendTransportEnabled } from "@/lib/customer-hub/send-verification";
import { caseEvidence, loadQueueSources, openSiblings } from "@/lib/customer-hub/case-queue";
import { buildCardSummary } from "@/lib/customer-hub/card-summary";

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const messageId = request.nextUrl.searchParams.get("messageId");
  if (!messageId) return NextResponse.json({ error: "messageId is required" }, { status: 400 });
  const message = await prisma.buyerMessage.findUnique({ where: { id: messageId } });
  if (!message) return NextResponse.json({ error: "Message not found" }, { status: 404 });
  // The relay email often hides the buyer's name; the mail history has it.
  const buyerName = message.customerName || caseEvidence(message, await loadQueueSources()).buyer;
  const [cards, task, transportEnabled, siblings] = await Promise.all([
    prisma.csCard.findMany({ where: { buyerMessageId: messageId }, orderBy: { version: "desc" }, take: 5 }),
    prisma.csTask.findFirst({ where: { buyerMessageId: messageId, kind: "SEND" }, orderBy: { createdAt: "desc" } }),
    sendTransportEnabled(prisma),
    openSiblings(message),
  ]);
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
  const actionable = Boolean(latest && ["PENDING", "PUBLISHED", "WRONG", "REWORK"].includes(latest.status) && payload && payload.kind !== "info" && payload.kind !== "alert");
  return NextResponse.json(
    {
      message: { id: message.id, amazonOrderId: message.amazonOrderId, customerName: buyerName, status: message.status, responseSentAt: message.responseSentAt, responseSentVia: message.responseSentVia, caseStage: message.caseStage, deadline: new Date(siblings[0].at.getTime() + 24 * 3600_000).toISOString() },
      // The exact text an approval would send: the owner's own edit wins over the draft.
      finalReply: (message.editedResponse || message.suggestedResponse || "").trim() || null,
      card: latest
        ? { id: latest.id, version: latest.version, status: latest.status, createdAt: latest.createdAt, publishedAt: latest.publishedAt, decision: latest.decision, decidedAt: latest.decidedAt, ownerComment: latest.ownerComment, payload }
        : null,
      summary: buildCardSummary(message, { buyerName, payload }),
      factsMatchCard,
      // Only the signed-in owner (admin) decides; token clients never do.
      canDecide: user.role === "admin" && !request.headers.get("authorization"),
      actionable,
      versions: cards.map((c) => ({ id: c.id, version: c.version, status: c.status, createdAt: c.createdAt })),
      send: task ? { id: task.id, status: task.status, approvedAt: task.approvedAt, approvedBy: task.approvedBy, error: task.error } : null,
      transportEnabled,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
