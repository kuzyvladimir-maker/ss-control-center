import { NextRequest, NextResponse } from "next/server";
import { requireModuleAccess } from "@/lib/auth-server";
import {
  StillFrozenSyncConfigError,
  StillFrozenSyncInputError,
  StillFrozenSyncUpstreamError,
  syncStillFrozenTracking,
} from "@/lib/shipping/still-frozen-sync";

function errorResponse(err: unknown) {
  if (
    err instanceof StillFrozenSyncInputError ||
    err instanceof StillFrozenSyncConfigError ||
    err instanceof StillFrozenSyncUpstreamError
  ) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  return NextResponse.json({ error: "Still Frozen tracking sync failed" }, { status: 500 });
}

export async function GET(request: NextRequest) {
  const auth = await requireModuleAccess(request, "shipping");
  if (auth instanceof NextResponse) return auth;

  const orderNumber = request.nextUrl.searchParams.get("orderNumber") ?? "";
  try {
    const status = await syncStillFrozenTracking(orderNumber, {
      push: false,
      ignoreGrace: false,
    });
    return NextResponse.json(status);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireModuleAccess(request, "shipping");
  if (auth instanceof NextResponse) return auth;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON object body required" }, { status: 400 });
  }

  const record = body as Record<string, unknown>;
  const orderNumber = typeof record.orderNumber === "string" ? record.orderNumber : "";
  const reconcileOnly = record.reconcileOnly === undefined ? false : record.reconcileOnly;
  const push =
    record.push === undefined
      ? reconcileOnly === true
        ? false
        : true
      : record.push;
  const ignoreGrace = record.ignoreGrace === undefined ? false : record.ignoreGrace;

  if (
    typeof push !== "boolean" ||
    typeof ignoreGrace !== "boolean" ||
    typeof reconcileOnly !== "boolean"
  ) {
    return NextResponse.json(
      { error: "push, ignoreGrace, and reconcileOnly must be booleans" },
      { status: 400 },
    );
  }

  try {
    const status = await syncStillFrozenTracking(orderNumber, {
      push,
      ignoreGrace,
      reconcileOnly,
    });
    return NextResponse.json(status);
  } catch (err) {
    return errorResponse(err);
  }
}
