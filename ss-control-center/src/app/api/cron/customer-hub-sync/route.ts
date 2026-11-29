/**
 * GET /api/cron/customer-hub-sync
 *
 * Every 10 min: ingest new Amazon buyer messages from the Gmail mailboxes of
 * all five Amazon stores into the Customer Hub (same code path as the hub's
 * Sync button — src/lib/customer-hub/sync-messages.ts).
 *
 * Before 2026-10-18 there was no cron at all; ingest ran only when someone
 * pressed Sync, last on 2026-05-30, so the hub (and the Dashboard "Cases
 * open" tile) read 0 while 100+ buyer emails sat in amazon@salutem.solutions.
 *
 * ?window=14d — optional wider Gmail lookback for a one-off backfill
 * (1–30 days). CRON_SECRET via Bearer guards external callers.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { syncBuyerMessagesFromGmail } from "@/lib/customer-hub/sync-messages";
import { notifyPendingCards } from "@/lib/customer-hub/owner-notify";
import { WATCHED_STORES } from "@/lib/customer-hub/inbox-watch";

export const maxDuration = 800;

export async function GET(request: NextRequest) {
  const auth = request.headers.get("authorization");
  if (
    process.env.CRON_SECRET &&
    auth !== `Bearer ${process.env.CRON_SECRET}`
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const w = request.nextUrl.searchParams.get("window");
  const window =
    w && /^\d{1,2}d$/.test(w) && parseInt(w, 10) >= 1 && parseInt(w, 10) <= 30
      ? w
      : "2d";

  // All five Amazon accounts (owner, 2026-11-01). Until then only stores
  // marked active (store 1) were ingested, although buyers of the other
  // accounts write too and their mailboxes are connected.
  const stores = await prisma.store.findMany({
    where: { channel: "Amazon", storeIndex: { in: WATCHED_STORES } },
    select: { storeIndex: true },
  });
  const storeIndexes = stores.map((s) => s.storeIndex as number);

  const startedAt = new Date();
  // ~3.5 min of new-message work, leaving room for the confirmation sweep +
  // stale re-check before maxDuration (300s).
  const result = await syncBuyerMessagesFromGmail({ window, storeIndexes, budgetMs: 120_000 });

  await prisma.syncLog
    .create({
      data: {
        jobName: "customer-hub-sync",
        startedAt,
        completedAt: new Date(),
        // A mailbox that could not be read is not a completed ingest (inbox-watch
        // treats only "done" runs as fresh coverage).
        status: result.accounts === 0 || result.errors?.some((e) => e.startsWith("Account ")) ? "error" : "done",
        itemsSynced: result.synced,
        error: result.errors?.join(" | ").slice(0, 1000) ?? null,
      },
    })
    .catch(() => undefined);

  // New cards are announced right away, not at the next reconcile.
  const notify = await notifyPendingCards().catch((e) => ({ notified: [] as string[], errors: [String(e)] }));
  return NextResponse.json({ ok: true, window, storeIndexes, ...result, notified: notify.notified, notifyErrors: notify.errors });
}
