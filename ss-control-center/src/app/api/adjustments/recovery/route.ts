/** GET /api/adjustments/recovery — данные вкладки «Возвраты» (только чтение). */
import { NextResponse } from "next/server";
import { buildDashboard } from "@/lib/adjustments/recovery/dashboard";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json(await buildDashboard("store1"));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
