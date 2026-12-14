import { NextRequest, NextResponse } from "next/server";
import { requireModuleAccess } from "@/lib/auth-server";
import {
  normalizeTikTokStore,
  syncTikTokTracking,
  TikTokSyncConfigError,
  TikTokSyncInputError,
  TikTokSyncUpstreamError,
  type TikTokStoreKey,
} from "@/lib/shipping/tiktok-sync";

function errorResponse(err: unknown) {
  if (
    err instanceof TikTokSyncInputError ||
    err instanceof TikTokSyncConfigError ||
    err instanceof TikTokSyncUpstreamError
  ) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  return NextResponse.json({ error: "TikTok tracking sync failed" }, { status: 500 });
}

function parseOptionalStore(raw: unknown): { ok: true; store?: TikTokStoreKey } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, store: undefined };
  }
  const normalized = normalizeTikTokStore(raw);
  if (!normalized) return { ok: false };
  return { ok: true, store: normalized };
}

function parseOptionalQueryBool(raw: string | null): { ok: true; value: boolean } | { ok: false } {
  if (raw === null || raw === "") return { ok: true, value: false };
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "1" || cleaned === "true") return { ok: true, value: true };
  if (cleaned === "0" || cleaned === "false") return { ok: true, value: false };
  return { ok: false };
}

export async function GET(request: NextRequest) {
  const auth = await requireModuleAccess(request, "shipping");
  if (auth instanceof NextResponse) return auth;

  const orderNumber = request.nextUrl.searchParams.get("orderNumber") ?? "";
  const storeParsed = parseOptionalStore(request.nextUrl.searchParams.get("store"));
  if (!storeParsed.ok) {
    return NextResponse.json(
      { error: "Invalid TikTok store (salutem|sirius)" },
      { status: 400 },
    );
  }
  const verifyLiveParsed = parseOptionalQueryBool(
    request.nextUrl.searchParams.get("verifyLive"),
  );
  if (!verifyLiveParsed.ok) {
    return NextResponse.json(
      { error: "Invalid verifyLive flag (expected 1|0|true|false)" },
      { status: 400 },
    );
  }
  try {
    const status = await syncTikTokTracking(orderNumber, {
      ...(storeParsed.store ? { store: storeParsed.store } : {}),
      push: false,
      ignoreGrace: false,
      verifyLive: verifyLiveParsed.value,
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
  const storeParsed = parseOptionalStore(record.store);
  if (!storeParsed.ok) {
    return NextResponse.json(
      { error: "Invalid TikTok store (salutem|sirius)" },
      { status: 400 },
    );
  }
  const reconcileOnly = record.reconcileOnly === undefined ? false : record.reconcileOnly;
  const verifyLive = record.verifyLive === undefined ? false : record.verifyLive;
  const push =
    record.push === undefined
      ? reconcileOnly === true || verifyLive === true
        ? false
        : true
      : record.push;
  const ignoreGrace = record.ignoreGrace === undefined ? false : record.ignoreGrace;

  if (
    typeof push !== "boolean" ||
    typeof ignoreGrace !== "boolean" ||
    typeof verifyLive !== "boolean" ||
    typeof reconcileOnly !== "boolean"
  ) {
    return NextResponse.json(
      { error: "push, ignoreGrace, verifyLive, and reconcileOnly must be booleans" },
      { status: 400 },
    );
  }

  try {
    const status = await syncTikTokTracking(orderNumber, {
      ...(storeParsed.store ? { store: storeParsed.store } : {}),
      push,
      ignoreGrace,
      verifyLive,
      reconcileOnly,
    });
    return NextResponse.json(status);
  } catch (err) {
    return errorResponse(err);
  }
}
