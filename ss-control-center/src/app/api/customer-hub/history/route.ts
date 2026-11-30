/**
 * GET /api/customer-hub/history?from=&to=&q=&type=&status=&cursor=
 * One page of buyer messages on record, newest first. `from` / `to` are
 * Eastern calendar days (YYYY-MM-DD, default: the last 30 days); `q` matches
 * a buyer name, an order ID, an ASIN or a word of the product title; `type`
 * is a T-code; `status` is waiting | answered | closed. The Dashboard's
 * drill-downs add `decision`, `productType` and `service`. Pages hold 60 rows
 * (100 at most); `nextCursor` goes back as `cursor`. Read-only.
 */
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-server";
import { loadHubHistory, parseHistoryQuery } from "@/lib/customer-hub/hub-history";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: NO_STORE });
  try {
    const now = new Date();
    return NextResponse.json(await loadHubHistory(parseHistoryQuery(request.nextUrl.searchParams, now), now), { headers: NO_STORE });
  } catch (err) {
    console.error("[customer-hub/history] GET failed:", err);
    return NextResponse.json({ error: "History unavailable; try again" }, { status: 500, headers: NO_STORE });
  }
}
