/**
 * POST /api/customer-hub/cards/[id]/action — the owner's decision on a card,
 * made in the command center (owner, 2026-11-29: no agent in between).
 *
 * Body: { action: "approve" | "wrong" | "rework", comment?, overrideText?, refundAuthorized? }
 *
 * Accepted only from a signed-in browser session of an admin. API tokens
 * (Jackie, scripts) are refused: an approval must be the owner's own click,
 * verified by the server, not a claim relayed by an agent.
 */
import { after, NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifySession } from "@/lib/auth";
import { cardAction } from "@/lib/customer-hub/cs-cards";
import { processCase } from "@/lib/customer-hub/cs-pipeline";

export const maxDuration = 300;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (request.headers.get("authorization")) return NextResponse.json({ error: "Decisions are made in the command center by the signed-in owner; API tokens cannot decide" }, { status: 403 });
  const token = request.cookies.get("sscc-session")?.value;
  const session = token ? verifySession(token) : null;
  const user = session ? await prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, username: true, role: true } }) : null;
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "admin") return NextResponse.json({ error: "Only the owner (admin) can decide on a reply" }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as { action?: string; comment?: string; overrideText?: string; refundAuthorized?: boolean };
  if (!["approve", "wrong", "rework"].includes(body.action || "")) return NextResponse.json({ error: "action must be approve | wrong | rework" }, { status: 400 });
  try {
    const result = await cardAction(
      id,
      body.action as "approve" | "wrong" | "rework",
      typeof body.comment === "string" && body.comment.trim() ? body.comment.trim() : null,
      `hub:${user.username}`,
      typeof body.overrideText === "string" && body.overrideText.trim() ? body.overrideText : null,
      body.refundAuthorized === true
    );
    if (result.reprocessMessageId) {
      const messageId = result.reprocessMessageId;
      const ownerInstruction = result.ownerInstruction;
      // The owner is working on this case now: rebuild the card in the background.
      after(async () => {
        try {
          await processCase(messageId, { ownerInstruction, forceCard: true });
        } catch (e) {
          console.error("[customer-hub] card rework failed:", e);
        }
      });
    }
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Action failed" }, { status: 422 });
  }
}
