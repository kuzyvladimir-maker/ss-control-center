/**
 * POST /api/customer-hub/cards/[id]/action — the owner's decision on a card,
 * made in the command center (owner, 2026-11-29: no agent in between).
 *
 * Body: { action: "approve" | "wrong" | "rework" | "send_mode", text?, comment?, draftToRevise?, refundAuthorized?, sendMode? }
 *
 * `text` is required with "approve": the reply exactly as it stood on the
 * owner's screen. That text is what gets approved — never a text the server
 * happens to hold at that moment.
 *
 * `sendMode` ("auto" | "manual") says who sends the approved reply: the sender
 * on the VPS, or the owner himself. With "approve" it is his choice for this
 * reply; "send_mode" changes it on a reply that is already approved.
 *
 * Accepted only from a signed-in browser session of an admin. API tokens
 * (Jackie, scripts) are refused: an approval must be the owner's own click,
 * verified by the server, not a claim relayed by an agent.
 */
import { after, NextRequest, NextResponse } from "next/server";
import { CardOutdated, cardAction, cardSendMode, markHandledInSellerCentral } from "@/lib/customer-hub/cs-cards";
import { processCase } from "@/lib/customer-hub/cs-pipeline";
import { ownerSession } from "@/lib/customer-hub/owner-session";
import { beginApproval, finishApproval, rejectOrRecoverApproval, type ApprovalAttempt } from "@/lib/customer-hub/approval-history";
import { wakeSenderIfQueuedAutoSend } from "@/lib/customer-hub/send-wake";
import { prisma } from "@/lib/prisma";

export const maxDuration = 300;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const owner = await ownerSession(request);
  if (!owner.ok) return NextResponse.json({ error: owner.error }, { status: owner.status });
  const actor = `hub:${owner.user.username}`;

  const body = (await request.json().catch(() => ({}))) as { action?: string; comment?: string; text?: string; overrideText?: string; refundAuthorized?: boolean; sendMode?: string; draftToRevise?: string };
  if (!["approve", "wrong", "rework", "send_mode", "mark_handled"].includes(body.action || "")) return NextResponse.json({ error: "action must be approve | wrong | rework | send_mode | mark_handled" }, { status: 400 });
  if (body.action === "mark_handled") {
    try {
      const result = await markHandledInSellerCentral(id, actor);
      return NextResponse.json(result);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Could not close case" }, { status: 422 });
    }
  }
  const sendMode = body.sendMode === "auto" || body.sendMode === "manual" ? body.sendMode : undefined;
  let attempt: ApprovalAttempt | undefined;
  const outdated = "This page is out of date — reload it, then approve again";
  try {
    if (body.action === "approve" || body.action === "send_mode") attempt = await beginApproval(id, body.action, sendMode);
    if (body.sendMode !== undefined && !sendMode) {
      await finishApproval(prisma, attempt, "Invalid sending mode.");
      return NextResponse.json({ error: "sendMode must be auto | manual" }, { status: 400 });
    }
    if (body.action === "send_mode") {
      if (!sendMode) {
        await finishApproval(prisma, attempt, "Missing sending mode.");
        return NextResponse.json({ error: "sendMode is required" }, { status: 400 });
      }
      const result = await cardSendMode(id, sendMode, actor, attempt);
      return NextResponse.json(result);
    }
    const shownText = typeof body.text === "string" && body.text.trim() ? body.text : typeof body.overrideText === "string" && body.overrideText.trim() ? body.overrideText : null;
    if (body.action === "approve" && (!shownText || !sendMode)) {
      await finishApproval(prisma, attempt, "The page submitted an incomplete approval.");
      return NextResponse.json({ error: outdated }, { status: 400 });
    }
    const result = await cardAction(
      id,
      body.action as "approve" | "wrong" | "rework",
      typeof body.comment === "string" && body.comment.trim() ? body.comment.trim() : null,
      actor,
      body.action === "approve" ? null : typeof body.overrideText === "string" && body.overrideText.trim() ? body.overrideText : null,
      body.refundAuthorized === true,
      sendMode,
      body.action === "approve" ? shownText : null,
      body.action !== "approve" && typeof body.draftToRevise === "string" ? body.draftToRevise : null,
      attempt
    );
    if (result.reprocessMessageId) {
      const messageId = result.reprocessMessageId;
      // Read the latest saved feedback when the worker starts, including after a retry.
      after(async () => {
        try {
          await processCase(messageId, { forceCard: true });
        } catch (e) {
          console.error("[customer-hub] card rework failed:", e);
        }
      });
    }
    return NextResponse.json(result);
  } catch (e) {
    const committed = await rejectOrRecoverApproval(prisma, attempt, e).catch(() => {
      console.error("[customer-hub] approval attempt outcome could not be recorded");
      return false;
    });
    if (committed) {
      if (sendMode === "auto") await wakeSenderIfQueuedAutoSend(prisma).catch(() => undefined);
      return NextResponse.json({ ok: true, sendMode });
    }
    if (e instanceof CardOutdated) {
      // The tracking moved on since the card was written: build the new one now.
      const messageId = e.messageId;
      after(async () => {
        try {
          await processCase(messageId, { forceCard: true });
        } catch (err) {
          console.error("[customer-hub] rebuild of an outdated card failed:", err);
        }
      });
      return NextResponse.json({ error: e.message, rebuilding: true }, { status: 409 });
    }
    return NextResponse.json({ error: e instanceof Error ? e.message : "Action failed" }, { status: 422 });
  }
}
