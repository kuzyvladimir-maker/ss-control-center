/** POST /api/adjustments/jobs/:id/cancel — отменить задание; строки вернутся решателю. Тело: { reason } */
import { NextRequest, NextResponse } from "next/server";
import { cancelJob } from "@/lib/adjustments/recovery/jobs";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { reason?: string };
  if (!body.reason) return NextResponse.json({ ok: false, error: "нужен reason" }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await cancelJob(id, body.reason)) });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}
