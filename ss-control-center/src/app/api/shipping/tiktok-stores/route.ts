import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-server";
import {
  readTikTokStoresHealth,
  TikTokSyncConfigError,
  TikTokSyncUpstreamError,
} from "@/lib/shipping/tiktok-sync";

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  try {
    const data = await readTikTokStoresHealth();
    return NextResponse.json({
      ...data,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof TikTokSyncConfigError || err instanceof TikTokSyncUpstreamError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: "TikTok stores health check failed" },
      { status: 500 },
    );
  }
}
