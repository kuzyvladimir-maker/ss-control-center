/**
 * Очередь заданий исполнителю на VPS Salutem и входящие письма Amazon.
 *
 * Поток: решатель ставит READY → мост на сервере Джеки забирает (claim) и
 * кладёт в vps_queue → исполнитель делает шаги preflight → open → fill →
 * verify-hash → submit → capture-case-id → report → отчёт сюда.
 *
 * 🔴 «Один POST, ноль повторов»: если исполнитель не знает, ушла ли форма,
 * задание становится UNKNOWN_RESULT и дальше только проверяется чтением
 * Case Lobby. Повторно оно не выдаётся никогда.
 * 🔴 Подача засчитывается, только когда номер кейса виден в Case Lobby и
 * есть скриншот (evidenceRef). Без этого DONE для подачи не принимается.
 */
import { randomUUID, createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";

const SUBMIT_TYPES = new Set(["FILE_NEW", "REFILE"]);
const WRITE_TYPES = new Set(["FILE_NEW", "REFILE", "FOLLOW_UP", "REPLY", "ASK_ORDER_LIST"]);
// Задание может ждать свободный экран VPS дольше часа — даём сутки.
const CLAIM_TTL_MS = 24 * 3600_000;

/** Просроченный захват: задание с записью в Amazon → UNKNOWN_RESULT, только чтение → снова READY. */
export async function expireClaims(now = new Date()) {
  const stale = await prisma.adjustmentJob.findMany({ where: { status: "CLAIMED", claimedAt: { lt: new Date(now.getTime() - CLAIM_TTL_MS) } } });
  for (const j of stale) {
    await prisma.adjustmentJob.update({
      where: { id: j.id },
      data: WRITE_TYPES.has(j.type)
        ? { status: "UNKNOWN_RESULT", resultNote: `${j.resultNote ?? ""}\nзахват истёк без отчёта — проверить Case Lobby чтением`.trim() }
        : { status: "READY", claimToken: null, claimedAt: null, claimedBy: null },
    });
  }
  return stale.length;
}

export async function claimJobs(opts: { worker: string; storeId?: string; limit?: number; types?: string[] }) {
  await expireClaims();
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 20);
  const ready = await prisma.adjustmentJob.findMany({
    where: { status: "READY", storeId: opts.storeId ?? "store1", ...(opts.types?.length ? { type: { in: opts.types } } : {}) },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    take: limit,
  });
  const out = [];
  for (const j of ready) {
    const token = randomUUID();
    // Захват — условным обновлением: два моста не возьмут одно задание.
    const res = await prisma.adjustmentJob.updateMany({ where: { id: j.id, status: "READY" }, data: { status: "CLAIMED", claimToken: token, claimedAt: new Date(), claimedBy: opts.worker.slice(0, 80) } });
    if (res.count !== 1) continue;
    out.push({ ...j, status: "CLAIMED", claimToken: token, orderIds: JSON.parse(j.orderIds), transactions: JSON.parse(j.transactions) });
  }
  return out;
}

export interface JobReport {
  claimToken: string;
  outcome: "DONE" | "BLOCKED" | "UNKNOWN_RESULT" | "STOPPED_BEFORE_SUBMIT";
  caseId?: string | null; // номер нового кейса (подача) — из Case Lobby
  evidenceRef?: string | null; // путь к скриншоту
  note?: string | null;
  submittedBodySha256?: string | null; // хеш текста, который реально ушёл
  amazonAgent?: string | null;
}

export async function reportJob(id: string, r: JobReport) {
  const j = await prisma.adjustmentJob.findUnique({ where: { id } });
  if (!j) throw new Error("задание не найдено");
  if (j.status !== "CLAIMED" && j.status !== "UNKNOWN_RESULT") throw new Error(`задание в статусе ${j.status}, отчёт не принимается`);
  if (j.claimToken !== r.claimToken) throw new Error("чужой или устаревший claimToken");
  const now = new Date();
  const note = [j.resultNote, r.note].filter(Boolean).join("\n").slice(0, 4000);

  if (r.outcome === "STOPPED_BEFORE_SUBMIT") {
    // Режим stop-before-submit: форма заполнена, отправки не было. Задание ждёт
    // проверки скриншота (T3) — approveJob переводит его в LIVE и READY.
    await prisma.adjustmentJob.update({ where: { id }, data: { status: "REVIEW", claimToken: null, claimedAt: null, claimedBy: null, evidenceRef: r.evidenceRef ?? j.evidenceRef, resultNote: `${note}\nstop-before-submit: форма заполнена, не отправлена — ждёт проверки`.trim() } });
    return { status: "REVIEW" };
  }
  if (r.outcome === "BLOCKED" || r.outcome === "UNKNOWN_RESULT") {
    await prisma.adjustmentJob.update({ where: { id }, data: { status: r.outcome, resultNote: note, evidenceRef: r.evidenceRef ?? j.evidenceRef } });
    // Кейс закрыт и Reply недоступен: отмечаем кейс закрытым и освобождаем
    // строки — решатель переподаст их новым кейсом (приказ 07.11).
    if (r.outcome === "BLOCKED" && j.caseId && WRITE_TYPES.has(j.type) && !SUBMIT_TYPES.has(j.type) && isClosedNote(r.note ?? "")) {
      await markCaseClosed(j.storeId, j.caseId, `job:${j.id}`, r.note ?? "");
      await cancelJob(id, "кейс закрыт — строки вернутся решателю");
      return { status: "CANCELLED", caseClosed: true };
    }
    return { status: r.outcome };
  }

  // DONE
  if (j.bodySha256 && r.submittedBodySha256 && r.submittedBodySha256 !== j.bodySha256) throw new Error("ушёл не тот текст: хеш не совпал — отчёт как UNKNOWN_RESULT/BLOCKED");
  if (SUBMIT_TYPES.has(j.type)) {
    if (!r.caseId || !/^\d{8,14}$/.test(r.caseId)) throw new Error("для подачи нужен номер кейса из Case Lobby");
    if (!r.evidenceRef) throw new Error("для подачи нужен скриншот Case Lobby (evidenceRef)");
  }
  await prisma.adjustmentJob.update({ where: { id }, data: { status: "DONE", completedAt: now, resultCaseId: r.caseId ?? null, evidenceRef: r.evidenceRef ?? null, resultNote: note } });

  const txs = JSON.parse(j.transactions) as string[];
  if (SUBMIT_TYPES.has(j.type) && r.caseId) {
    const pens = await prisma.adjustmentLedgerPenalty.findMany({ where: { storeId: j.storeId, transactionId: { in: txs } } });
    const c = await prisma.adjustmentCase.upsert({
      where: { storeId_caseId: { storeId: j.storeId, caseId: r.caseId } },
      create: {
        storeId: j.storeId,
        caseId: r.caseId,
        parentCaseId: j.parentCaseId,
        attemptNo: j.attemptNo ?? 1,
        status: "AWAITING",
        channel: "EMAIL",
        pattern: j.pattern,
        groundKey: j.groundKey,
        groundVersion: 1,
        filedAt: now,
        claimedCents: j.amountCents,
        lineCount: pens.length,
        statusSource: "ENGINE",
      },
      update: { status: "AWAITING", filedAt: now, statusSource: "ENGINE", groundKey: j.groundKey },
    });
    await prisma.adjustmentCaseLine.deleteMany({ where: { caseRowId: c.id } });
    await prisma.adjustmentCaseLine.createMany({ data: pens.map((p) => ({ caseRowId: c.id, storeId: j.storeId, transactionId: p.transactionId, orderId: p.orderId, amountCents: p.amountCents, isCurrent: true, outcome: "OPEN" })) });
    await addCaseEvent(c.id, { type: "FILED", messageRef: `job:${j.id}`, summary: `подан по заданию ${j.type}, довод ${j.groundKey ?? "?"}`, sourceType: "JOB" });
  } else if (j.caseId && WRITE_TYPES.has(j.type)) {
    const c = await prisma.adjustmentCase.findUnique({ where: { storeId_caseId: { storeId: j.storeId, caseId: j.caseId } } });
    if (c) {
      await prisma.adjustmentCase.update({ where: { id: c.id }, data: { lastOurReplyAt: now } });
      await addCaseEvent(c.id, { type: "OUR_REPLY", messageRef: `job:${j.id}`, summary: `${j.type}: ${j.subject ?? ""}`.slice(0, 300), sourceType: "JOB" });
    }
  }
  return { status: "DONE" };
}

export function isClosedNote(note: string) {
  return /закрыт|closed|reply (нет|недоступ)|no reply|answered/i.test(note);
}

async function markCaseClosed(storeId: string, caseId: string, ref: string, note: string) {
  const c = await prisma.adjustmentCase.findUnique({ where: { storeId_caseId: { storeId, caseId } } });
  if (!c) return;
  await prisma.adjustmentCase.update({ where: { id: c.id }, data: { status: "AUTO_CLOSED", statusSource: c.statusSource === "IMPORT" ? "INBOUND" : c.statusSource, nextActionType: "REFILE", nextActionAt: new Date() } });
  await addCaseEvent(c.id, { type: "AUTO_CLOSED", messageRef: ref, summary: `исполнитель: ${note}`.slice(0, 300), sourceType: "JOB" });
}

/**
 * Отмена задания. dedupeKey освобождается, чтобы решатель мог поставить те же
 * строки заново (например, после исправления текста или формы).
 */
export async function cancelJob(id: string, reason: string) {
  const j = await prisma.adjustmentJob.findUnique({ where: { id } });
  if (!j) throw new Error("задание не найдено");
  if (j.status === "DONE") throw new Error("выполненное задание не отменяется");
  await prisma.adjustmentJob.update({
    where: { id },
    data: { status: "CANCELLED", dedupeKey: `${j.dedupeKey}:cancelled:${Date.now()}`, claimToken: null, resultNote: `${j.resultNote ?? ""}\nотменено: ${reason}`.trim() },
  });
  return { status: "CANCELLED" };
}

/** Проверка stop-before-submit пройдена: следующая выдача — боевая отправка. */
export async function approveJob(id: string, reviewer: string, note?: string) {
  const j = await prisma.adjustmentJob.findUnique({ where: { id } });
  if (!j) throw new Error("задание не найдено");
  if (j.status !== "REVIEW") throw new Error(`задание в статусе ${j.status}, одобрять нечего`);
  await prisma.adjustmentJob.update({ where: { id }, data: { status: "READY", mode: "LIVE", resultNote: `${j.resultNote ?? ""}\nпроверено (${reviewer}): ${note ?? "форма верна"} — отправлять`.trim() } });
  return { status: "READY", mode: "LIVE" };
}

async function addCaseEvent(caseRowId: string, e: { type: string; messageRef: string; summary?: string; sourceType: string; amazonAgent?: string | null; at?: Date }) {
  const exists = await prisma.adjustmentCaseEvent.findFirst({ where: { caseRowId, messageRef: e.messageRef }, select: { id: true } });
  if (exists) return false;
  await prisma.adjustmentCaseEvent.create({ data: { caseRowId, type: e.type, messageRef: e.messageRef, summary: e.summary ?? null, sourceType: e.sourceType, amazonAgent: e.amazonAgent ?? null, at: e.at ?? new Date() } });
  return true;
}

// ---------------------------------------------------------------------------
// Входящие письма Amazon по кейсам
// ---------------------------------------------------------------------------

export type ReplyKind = "DENIED" | "APPROVED" | "INFO_REQUESTED" | "AUTO_CLOSED" | "AMAZON_REPLY";

/** Тип ответа Amazon по тексту письма — правилами, без модели. Непонятное → AMAZON_REPLY (в исключения). */
export function classifyReply(text: string): ReplyKind {
  const t = text.toLowerCase().replace(/\s+/g, " ");
  if (/(case|this case) (has been|was|will be) (resolved|closed)[^.]*(no response|did not hear|haven't heard|inactivity)|closed due to (no response|inactivity)/.test(t)) return "AUTO_CLOSED";
  if (/(issued|processed|initiated|applied|approved) (a |the )?(credit|reimbursement|refund|adjustment)|has been credited|will be credited|credit of \$|we have reimbursed|dispute (is|was) valid|approved your (request|dispute)/.test(t)) return "APPROVED";
  if (/(unable to|cannot|can't|could not|won't be able to) (approve|reimburse|refund|reverse|issue|honor|process)|not eligible|is valid and (was|has been) applied|adjustment (is|was) (valid|correct)|deny|denied|decline/.test(t)) return "DENIED";
  if (/(please|kindly) (provide|send|share|attach|reply with)|we need (additional|more) information|could you (please )?(provide|send|share)/.test(t)) return "INFO_REQUESTED";
  return "AMAZON_REPLY";
}

export function agentName(text: string): string | null {
  const m = /(?:[Tt]hanks?(?: [Yy]ou)?|[Rr]egards|[Ss]incerely|[Bb]est(?: [Rr]egards)?|[Ww]arm [Rr]egards),?\s*\n+\s*([A-Z][a-zA-Z.'-]+(?: [A-Z][a-zA-Z.'-]*)?)\s*(?:\n|$)/.exec(text);
  return m ? m[1].trim() : null;
}

export interface InboundMail {
  store?: string;
  messageId: string;
  caseId?: string | null;
  subject?: string | null;
  body: string;
  receivedAt?: string | null;
}

export async function ingestInbound(mail: InboundMail) {
  const storeId = mail.store ?? "store1";
  const caseId = mail.caseId ?? /\b(2\d{10})\b/.exec(`${mail.subject ?? ""} ${mail.body}`)?.[1] ?? null;
  if (!caseId) return { matched: false, reason: "в письме нет номера кейса" };
  const kind = classifyReply(mail.body);
  const at = mail.receivedAt ? new Date(mail.receivedAt) : new Date();
  const agent = agentName(mail.body);
  let c = await prisma.adjustmentCase.findUnique({ where: { storeId_caseId: { storeId, caseId } } });
  if (!c) {
    c = await prisma.adjustmentCase.create({ data: { storeId, caseId, status: "AWAITING", statusSource: "INBOUND", channel: "EMAIL" } });
  }
  const type = kind === "AMAZON_REPLY" ? "AMAZON_REPLY" : kind === "INFO_REQUESTED" ? "INFO_REQUESTED" : kind;
  const fresh = await addCaseEvent(c.id, { type, messageRef: `mail:${mail.messageId}`, summary: `${mail.subject ?? ""}`.slice(0, 300), sourceType: "INBOUND_MAIL", amazonAgent: agent, at });
  if (!fresh) return { matched: true, caseId, kind, duplicate: true };
  const status = kind === "DENIED" ? "DENIED" : kind === "APPROVED" ? "APPROVED" : kind === "AUTO_CLOSED" ? "AUTO_CLOSED" : kind === "INFO_REQUESTED" ? "NEEDS_REPLY" : c.status;
  await prisma.adjustmentCase.update({
    where: { id: c.id },
    data: {
      status,
      statusSource: c.statusSource === "IMPORT" ? "INBOUND" : c.statusSource,
      lastAmazonReplyAt: at,
      amazonAgent: agent ?? c.amazonAgent,
      reopenDeadlineAt: kind === "DENIED" || kind === "AUTO_CLOSED" ? new Date(at.getTime() + 5 * 86400_000) : c.reopenDeadlineAt,
      nextActionAt: at,
      nextActionType: kind === "DENIED" || kind === "AUTO_CLOSED" ? "REFILE" : kind === "INFO_REQUESTED" ? "REPLY" : kind === "APPROVED" ? "VERIFY_CREDIT" : "REVIEW",
    },
  });
  // Запрос информации и непонятные ответы — исключения для T3: текст ответа пишет человек/модель.
  if (kind === "INFO_REQUESTED" || kind === "AMAZON_REPLY") {
    const dedupeKey = `REPLY:${storeId}:${caseId}:${createHash("sha256").update(mail.messageId).digest("hex").slice(0, 12)}`;
    const exists = await prisma.adjustmentJob.findUnique({ where: { dedupeKey } });
    if (!exists) {
      await prisma.adjustmentJob.create({
        data: { storeId, type: "REPLY", status: "BLOCKED", dedupeKey, caseId, orderIds: "[]", transactions: "[]", priority: 5, mode: "STOP_BEFORE_SUBMIT", subject: `Re: ${mail.subject ?? caseId}`, body: null, resultNote: `ответ Amazon требует нешаблонного ответа (${kind}) — текст готовит T3`, dueAt: new Date(at.getTime() + 24 * 3600_000) },
      });
    }
  }
  return { matched: true, caseId, kind, agent };
}
