/**
 * POST /api/adjustments/jobs/:id/report — отчёт исполнителя.
 * Тело: { claimToken, outcome: DONE|BLOCKED|UNKNOWN_RESULT|STOPPED_BEFORE_SUBMIT, caseId?, evidenceRef?, note?, submittedBodySha256? }
 */
import { NextRequest, NextResponse } from "next/server";
import { reportJob, type JobReport } from "@/lib/adjustments/recovery/jobs";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as JobReport | null;
  if (!body?.claimToken || !body.outcome) return NextResponse.json({ ok: false, error: "нужны claimToken и outcome" }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await reportJob(id, body)) });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}
