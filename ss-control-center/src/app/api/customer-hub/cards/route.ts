/**
 * GET /api/customer-hub/cards?messageId=… — the decision card of one case for
 * the command center screen: facts, Russian translation, the proposed reply,
 * its state and the state of sending.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth-server";
import { sendTransportEnabled } from "@/lib/customer-hub/send-verification";
import { openSiblings } from "@/lib/customer-hub/case-queue";

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const messageId = request.nextUrl.searchParams.get("messageId");
  if (!messageId) return NextResponse.json({ error: "messageId is required" }, { status: 400 });
  const message = await prisma.buyerMessage.findUnique({
    where: { id: messageId },
    select: { id: true, storeIndex: true, amazonOrderId: true, receivedAt: true, createdAt: true, status: true, responseSentAt: true, responseSentVia: true, caseStage: true, customerName: true, editedResponse: true, suggestedResponse: true },
  });
  if (!message) return NextResponse.json({ error: "Message not found" }, { status: 404 });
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
  const actionable = Boolean(latest && ["PENDING", "PUBLISHED", "WRONG", "REWORK"].includes(latest.status) && payload && payload.kind !== "info" && payload.kind !== "alert");
  return NextResponse.json(
    {
      message: { id: message.id, amazonOrderId: message.amazonOrderId, customerName: message.customerName, status: message.status, responseSentAt: message.responseSentAt, responseSentVia: message.responseSentVia, caseStage: message.caseStage, deadline: new Date(siblings[0].at.getTime() + 24 * 3600_000).toISOString() },
      // The exact text an approval would send: the owner's own edit wins over the draft.
      finalReply: (message.editedResponse || message.suggestedResponse || "").trim() || null,
      card: latest
        ? { id: latest.id, version: latest.version, status: latest.status, createdAt: latest.createdAt, publishedAt: latest.publishedAt, decision: latest.decision, decidedAt: latest.decidedAt, ownerComment: latest.ownerComment, payload }
        : null,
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
