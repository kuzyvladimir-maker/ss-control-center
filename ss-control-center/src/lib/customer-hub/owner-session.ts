/**
 * The owner's own click: a signed-in browser session of an admin.
 * API tokens (agents, scripts) are refused — a decision, or a change of the
 * auto-send switch, must be the owner's action verified by the server, not a
 * claim relayed by an agent (owner, 2026-11-29).
 */
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifySession } from "@/lib/auth";

export type OwnerSession = { ok: true; user: { id: string; username: string; role: string } } | { ok: false; status: 401 | 403; error: string };

export async function ownerSession(request: NextRequest): Promise<OwnerSession> {
  if (request.headers.get("authorization")) return { ok: false, status: 403, error: "This is decided in the command center by the signed-in owner; API tokens cannot do it" };
  const token = request.cookies.get("sscc-session")?.value;
  const session = token ? verifySession(token) : null;
  const user = session ? await prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, username: true, role: true } }) : null;
  if (!user) return { ok: false, status: 401, error: "Not authenticated" };
  if (user.role !== "admin") return { ok: false, status: 403, error: "Only the owner (admin) can do this" };
  return { ok: true, user };
}
