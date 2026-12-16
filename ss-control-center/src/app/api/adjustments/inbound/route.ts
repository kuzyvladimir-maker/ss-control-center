/**
 * POST /api/adjustments/inbound — письма Amazon по кейсам (пересылает почтовый
 * скрипт сервера раз в час). Тело: { messages: [{ messageId, caseId?, subject, body, receivedAt }] }
 */
import { NextRequest, NextResponse } from "next/server";
import { ingestInbound, type InboundMail } from "@/lib/adjustments/recovery/jobs";

export const maxDuration = 120;

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { messages?: InboundMail[] } | null;
  if (!body?.messages?.length) return NextResponse.json({ ok: false, error: "нужен messages[]" }, { status: 400 });
  const results = [];
  for (const m of body.messages.slice(0, 100)) {
    if (!m.messageId || !m.body) {
      results.push({ messageId: m.messageId ?? null, matched: false, reason: "нет messageId или body" });
      continue;
    }
    results.push({ messageId: m.messageId, ...(await ingestInbound(m)) });
  }
  return NextResponse.json({ ok: true, results });
}
