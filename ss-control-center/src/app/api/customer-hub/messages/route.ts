import { openThreads } from "@/lib/customer-hub/inbox-watch";
import { NextRequest, NextResponse } from "next/server";
import { mailHistory } from "@/lib/customer-hub/mail-inbox";
import { prisma } from "@/lib/prisma";
import { liveChannels } from "@/lib/customer-hub/live-counts";
import { syncBuyerMessagesFromGmail, syncConfirmationsQuick } from "@/lib/customer-hub/sync-messages";

export const maxDuration = 800;

// GET — mail history by default; explicit legacy/order queries retain local case history.
export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams;
    const store = sp.get("store");
    const status = (sp.get("status") || "active").toLowerCase();
    const orderId = sp.get("orderId");
    // The live queue: mail-driven open cases with Amazon's 24-hour clock (inbox-watch.ts).
    if (!orderId && ["active", "awaiting_reply"].includes(status)) {
      const q = await openThreads();
      return NextResponse.json({
        ...q,
        messages: q.threads.map((t) => ({ ...t, id: t.messageId, customerName: t.buyer, amazonOrderId: t.order, channel: "Amazon", createdAt: t.receivedAt })),
        total: q.metrics.responseNeeded,
      });
    }
    if (!orderId && sp.get("source") !== "legacy") {
      const inbox = await mailHistory();
      const threads = inbox.threads.filter(t => status === 'all' || (status === 'active' ? t.status === 'awaiting_reply' : t.status === status));
      return NextResponse.json({ messages: threads, threads, total: threads.length, historyAvailable: inbox.historyAvailable, stale: inbox.stale,
        source: "amazon_mail", lastSuccessfulCheckAt: inbox.lastSuccessfulCheckAt, errors: inbox.errors });
    }
    const limit = parseInt(sp.get("limit") || "50");
    const offset = parseInt(sp.get("offset") || "0");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: any = {};

    if (orderId) {
      // Conversation-history mode — return everything for this order,
      // ignoring direction/status filters
      where.amazonOrderId = orderId;
    } else {
      where.direction = "incoming";
      if (store && store !== "all") where.storeIndex = parseInt(store);
      // Live channels only (same rule as the hub's "Unread" card), unless
      // the caller explicitly asks for ?channels=all.
      if (sp.get("channels") !== "all") {
        where.channel = { in: await liveChannels() };
      }

      if (status === "active") {
        where.status = { in: ["NEW", "ANALYZED"] };
      } else if (status === "sent") {
        where.status = "SENT";
      } else if (status === "resolved") {
        where.status = "RESOLVED";
      } else if (status !== "all") {
        // treat unknown values as a literal status match
        where.status = status.toUpperCase();
      }
    }

    // Sort rules:
    //  - Conversation-history mode (?orderId=…): chronological ASC so the
    //    thread reads top-to-bottom like a chat transcript.
    //  - Active view (default): oldest first, because "oldest" == closest
    //    to the 24-hour Amazon response deadline. Urgent cases surface.
    //  - Any other filter (Sent / Resolved / All): newest first.
    const orderDirection: "asc" | "desc" =
      orderId || status === "active" ? "asc" : "desc";

    const [messages, total] = await Promise.all([
      prisma.buyerMessage.findMany({
        where,
        orderBy: { createdAt: orderDirection },
        take: limit,
        skip: offset,
      }),
      prisma.buyerMessage.count({ where }),
    ]);

    return NextResponse.json({ messages, total });
  } catch (error) {
    console.error("Messages GET error:", error);
    return NextResponse.json({ error: "Mail history unavailable; retry refresh", messages: [], total: null }, { status: 500 });
  }
}

// POST — sync messages from Gmail, or save a Walmart case from screenshots.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));

    // Save a Walmart case analysis as a BuyerMessage row so it shows up in
    // the Messages tab alongside Amazon messages. Called by WalmartCaseModal
    // after the Claude vision analysis completes.
    if (body.action === "save_walmart") {
      const d = body.data || {};
      if (!d.suggestedResponse && !d.customerMessage) {
        return NextResponse.json(
          { error: "Walmart save requires analysis data" },
          { status: 400 }
        );
      }
      const msg = await prisma.buyerMessage.create({
        data: {
          channel: "Walmart",
          source: "screenshot",
          storeIndex: 0, // 0 = Walmart (not one of the 5 Amazon store slots)
          storeName: "Walmart",
          customerName: d.customerName || null,
          amazonOrderId: d.orderId || null,
          product: d.product || null,
          customerMessage: d.customerMessage || null,
          direction: "incoming",
          problemType: d.problemType || null,
          problemTypeName: d.problemTypeName || null,
          riskLevel: d.riskLevel || null,
          action: d.action || null,
          whoShouldPay: d.whoShouldPay || null,
          suggestedResponse: d.suggestedResponse || null,
          status: "ANALYZED",
          imageData: typeof d.imageData === "string" ? d.imageData : null,
        },
      });
      return NextResponse.json({ message: msg });
    }

    if (body.action === "sync_quick") {
      const result = await syncConfirmationsQuick();
      return NextResponse.json(result);
    }

    if (body.action !== "sync") {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }

    const result = await syncBuyerMessagesFromGmail({ budgetMs: 120_000 });
    return NextResponse.json(result);
  } catch (error) {
    console.error("Messages sync error:", error);
    return NextResponse.json(
      {
        synced: 0,
        errors: [error instanceof Error ? error.message : "Sync failed"],
      },
      { status: 500 }
    );
  }
}
