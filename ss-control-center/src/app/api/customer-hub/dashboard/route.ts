/**
 * GET /api/customer-hub/dashboard?period=7|30|90&store=all|1
 * The Customer Hub dashboard for a period and the one before it: volume,
 * reply speed, complaint types, products, money. Read-only; the figures and
 * their rules live in hub-dashboard.ts.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-server";
import { loadHubDashboard } from "@/lib/customer-hub/hub-dashboard";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: NO_STORE });
  try {
    const sp = request.nextUrl.searchParams;
    return NextResponse.json(await loadHubDashboard({ period: sp.get("period"), store: sp.get("store") }), { headers: NO_STORE });
  } catch (err) {
    console.error("[customer-hub/dashboard] GET failed:", err);
    return NextResponse.json({ error: "Dashboard unavailable; try again" }, { status: 500, headers: NO_STORE });
  }
}
