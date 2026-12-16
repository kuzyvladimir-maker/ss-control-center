/**
 * POST /api/adjustments/jobs/claim — мост забирает задания для vps_queue.
 * Тело: { worker: "vps-salutem-bridge", limit?: 5, types?: ["REFILE", ...] }
 */
import { NextRequest, NextResponse } from "next/server";
import { claimJobs } from "@/lib/adjustments/recovery/jobs";

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as { worker?: string; limit?: number; types?: string[] };
  if (!body.worker) return NextResponse.json({ ok: false, error: "нужен worker" }, { status: 400 });
  const jobs = await claimJobs({ worker: body.worker, limit: body.limit, types: body.types });
  return NextResponse.json({ ok: true, jobs });
}
