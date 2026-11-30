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
import { requireModuleAccess } from "@/lib/auth-server";
import { InvalidHistoryQuery, loadHubHistory, parseHistoryQuery } from "@/lib/customer-hub/hub-history";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  return readHistory(request, false);
}

/** Same read-only list, allowing an exact set of dashboard message IDs larger than a URL. */
export async function POST(request: NextRequest) {
  return readHistory(request, true);
}

async function readHistory(request: NextRequest, focused: boolean) {
  const access = await requireModuleAccess(request, "customer-hub");
  if (access instanceof NextResponse) return access;
  try {
    const now = new Date();
    const focus: unknown = focused ? await request.json().catch(() => null) : undefined;
    return NextResponse.json(await loadHubHistory(parseHistoryQuery(request.nextUrl.searchParams, now, focus), now), { headers: NO_STORE });
  } catch (err) {
    if (err instanceof InvalidHistoryQuery) return NextResponse.json({ error: err.message }, { status: 400, headers: NO_STORE });
    console.error("[customer-hub/history] GET failed:", err);
    return NextResponse.json({ error: "History unavailable; try again" }, { status: 500, headers: NO_STORE });
  }
}
