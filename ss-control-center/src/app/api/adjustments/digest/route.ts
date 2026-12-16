/** GET /api/adjustments/digest — текст ежедневной сводки (18:00 ET, отправляет серверный скрипт). */
import { NextResponse } from "next/server";
import { buildDashboard } from "@/lib/adjustments/recovery/dashboard";
import { digestText } from "@/lib/adjustments/recovery/digest";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const d = await buildDashboard("store1");
    return NextResponse.json({ ok: true, text: digestText(d), money: d.money });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
