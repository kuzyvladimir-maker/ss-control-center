/**
 * POST /api/adjustments/ledger-sync
 *
 * Ежечасный мост с сервера OpenClaw (ops/adjustments/adjustments_ledger_push.py)
 * присылает реестр целиком: тексты penalties/credits/queue.csv и время
 * изменения файлов. Модуль разбирает их, пересобирает кейсы и распределения
 * кредитов, ставит задания решателя и пишет почасовой снимок для графиков.
 *
 * Тело: { store: "store1", files: { penalties: {text, mtimeUtc}, credits: {...}, queue: {...} }, runEngine?: boolean }
 */
import { NextRequest, NextResponse } from "next/server";
import { ingestLedger, rebuildModel, runEngine } from "@/lib/adjustments/recovery/sync";
import { buildDashboard } from "@/lib/adjustments/recovery/dashboard";
import type { LedgerFiles } from "@/lib/adjustments/recovery/ledger";

export const maxDuration = 300;

export async function POST(request: NextRequest) {
  let body: { store?: string; files?: Partial<LedgerFiles>; runEngine?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "нужен JSON в теле" }, { status: 400 });
  }
  const store = body.store ?? "store1";
  if (store !== "store1") return NextResponse.json({ ok: false, error: "в модуле возврата ведётся только Salutem (store1); AMZ Commerce на паузе" }, { status: 400 });
  const f = body.files ?? {};
  const files: LedgerFiles = {
    penalties: { text: f.penalties?.text ?? null, mtimeUtc: f.penalties?.mtimeUtc ?? null },
    credits: { text: f.credits?.text ?? null, mtimeUtc: f.credits?.mtimeUtc ?? null },
    queue: { text: f.queue?.text ?? null, mtimeUtc: f.queue?.mtimeUtc ?? null },
  };
  try {
    const now = new Date();
    const ingest = await ingestLedger(store, files, now);
    const rebuild = await rebuildModel(store, now);
    const engine = body.runEngine === false ? null : await runEngine(store, now, rebuild.model);
    const dash = await buildDashboard(store, { snapshot: true });
    return NextResponse.json({
      ok: true,
      ingest: { penalties: ingest.penalties, credits: ingest.credits, queue: ingest.queue, sources: ingest.sources.map((s) => ({ id: s.id, status: s.status, rows: s.rows, badRows: s.badRows })) },
      model: { cases: rebuild.cases, lines: rebuild.lines, allocations: rebuild.allocations },
      engine,
      money: dash.money,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
