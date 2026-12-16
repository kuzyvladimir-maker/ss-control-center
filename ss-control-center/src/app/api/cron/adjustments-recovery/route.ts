/**
 * GET /api/cron/adjustments-recovery — решатель раз в день (14:00 UTC = 09:00 ET).
 *
 * Пересобирает модель из последнего присланного реестра, ставит задания
 * (переподачи, follow-up, первые подачи) в пределах дневных потолков и
 * снимает просроченные захваты. Реестр сам приходит раз в час через
 * /api/adjustments/ledger-sync; этот крон — страховка, если моста не было.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { rebuildModel, runEngine } from "@/lib/adjustments/recovery/sync";
import { buildDashboard } from "@/lib/adjustments/recovery/dashboard";
import { expireClaims } from "@/lib/adjustments/recovery/jobs";

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const startedAt = new Date();
  try {
    const expired = await expireClaims(startedAt);
    const rebuild = await rebuildModel("store1", startedAt);
    const engine = await runEngine("store1", startedAt, rebuild.model);
    await buildDashboard("store1", { snapshot: true });
    await prisma.syncLog.create({ data: { jobName: "adjustments-recovery", startedAt, completedAt: new Date(), status: "done", itemsSynced: engine.created } });
    return NextResponse.json({ ok: true, expired, cases: rebuild.cases, engine });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await prisma.syncLog.create({ data: { jobName: "adjustments-recovery", startedAt, completedAt: new Date(), status: "error", itemsSynced: 0, error: msg.slice(0, 1000) } }).catch(() => {});
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
