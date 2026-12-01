/**
 * /api/customer-hub/auto-send — the owner's auto-send switch.
 *
 * GET  → { enabled, executorLive, executorSeenAt, executorMode, changedAt, changedBy, canChange }
 * POST { enabled: boolean } → the same state after the change.
 *
 * On: an approved reply marked "send automatically" is typed and sent in
 * Seller Central by the sender on the account's VPS. Off: nothing is sent by
 * anything but the owner — the sender is refused its permit to press Send, so
 * the switch is also the emergency stop. Changed only from the signed-in
 * owner's browser session.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth-server";
import { autoSendState, setSendTransport } from "@/lib/customer-hub/send-verification";
import { ownerSession } from "@/lib/customer-hub/owner-session";
import { wakeSenderIfQueuedAutoSend } from "@/lib/customer-hub/send-wake";

const noStore = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  // The switch is the owner's: shown to everyone signed in, changed only from his browser session.
  return NextResponse.json({ ...(await autoSendState(prisma)), canChange: user.role === "admin" && !request.headers.get("authorization") }, noStore);
}

export async function POST(request: NextRequest) {
  const owner = await ownerSession(request);
  if (!owner.ok) return NextResponse.json({ error: owner.error }, { status: owner.status });
  const body = (await request.json().catch(() => ({}))) as { enabled?: unknown };
  if (typeof body.enabled !== "boolean") return NextResponse.json({ error: "enabled must be true or false" }, { status: 400 });
  await setSendTransport(prisma, body.enabled, `hub:${owner.user.username}`);
  if (body.enabled) await wakeSenderIfQueuedAutoSend(prisma);
  return NextResponse.json({ ...(await autoSendState(prisma)), canChange: true }, noStore);
}
