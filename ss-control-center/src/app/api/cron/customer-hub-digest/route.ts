/**
 * Hourly. Sends the "who is waiting" reminder at 9, 13, 17 and 21 Eastern
 * (owner-notify.ts) — the command center's own message, no agent in between.
 * ?probe=1 reports whether the bot can post into the Customer Hub topic.
 * ?force=1 sends now regardless of the hour.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { DIGEST_HOURS_ET, etHour, probeBot, sendDigest } from "@/lib/customer-hub/owner-notify";

export const maxDuration = 120;

export async function GET(request: NextRequest) {
  const auth = request.headers.get("authorization");
  if (process.env.CRON_SECRET && auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const sp = request.nextUrl.searchParams;
  if (sp.get("probe") === "1") return NextResponse.json(await probeBot());
  const hour = etHour();
  const force = sp.get("force") === "1";
  if (!force && !DIGEST_HOURS_ET.includes(hour)) return NextResponse.json({ ok: true, sent: false, reason: `not a reminder hour (${hour} ET)` });
  const startedAt = new Date();
  // If the hub's own bot cannot post, the reminder stays owed and the relay
  // on the agent server delivers it (GET /api/customer-hub/owner-notes).
  const result = await sendDigest(force);
  await prisma.syncLog
    .create({ data: { jobName: "customer-hub-digest", startedAt, completedAt: new Date(), status: "done", itemsSynced: result.sent ? 1 : 0, error: result.sent ? null : result.reason ?? null } })
    .catch(() => undefined);
  return NextResponse.json({ ok: true, hour, ...result });
}
