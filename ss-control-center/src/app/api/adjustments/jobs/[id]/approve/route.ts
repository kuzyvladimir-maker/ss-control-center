/** POST /api/adjustments/jobs/:id/approve — скриншот stop-before-submit проверен, можно отправлять. Тело: { reviewer, note? } */
import { NextRequest, NextResponse } from "next/server";
import { approveJob } from "@/lib/adjustments/recovery/jobs";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { reviewer?: string; note?: string };
  if (!body.reviewer) return NextResponse.json({ ok: false, error: "нужен reviewer" }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await approveJob(id, body.reviewer, body.note)) });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}
