/**
 * База модуля ↔ реестр возврата штрафов.
 *
 *   ingestLedger  — принять файлы реестра с сервера (мост раз в час);
 *   rebuildModel  — пересобрать кейсы, строки и распределения кредитов;
 *   runEngine     — поставить задания исполнителю в пределах дневных потолков;
 *   captureSnapshot — почасовой снимок показателей для графиков динамики.
 *
 * Всё идемпотентно: повтор с теми же данными ничего не меняет.
 */
import { prisma } from "@/lib/prisma";
import { originFor } from "@/lib/adjustments/submission-origin";
import { caseList, parseLedgerFiles, type CreditRow, type LedgerFiles, type PenaltyRow, type QueueRow, type SourceInfo } from "./ledger";
import { attributeCredits, deriveCases, effectiveState, type DerivedCase } from "./model";
import { caseNextAction, planJobs, backlog, etDay } from "./engine";
import { parseStatus } from "./status";

const DAY = 86400_000;
const toDate = (d: string | null | undefined) => (d ? new Date(`${d}T12:00:00Z`) : null);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

function assertStore(storeId: string) {
  const origin = originFor(storeId);
  if (!origin) throw new Error(`аккаунт ${storeId} не ведётся в модуле`);
  return origin;
}

// ---------------------------------------------------------------------------
// Приём реестра
// ---------------------------------------------------------------------------

export async function ingestLedger(storeId: string, files: LedgerFiles, now = new Date()) {
  assertStore(storeId);
  const folder = storeId === "store1" ? "salutem" : storeId;
  const parsed = parseLedgerFiles(folder, files, { now });
  const report = { penalties: { rows: parsed.penalties.length, inserted: 0, updated: 0, removed: 0 }, credits: { rows: parsed.credits.length, inserted: 0, updated: 0, removed: 0 }, queue: parsed.queue.length, sources: parsed.sources };

  // Источник «ошибка/нет файла» не должен стирать реестр: пропускаем таблицу.
  const ok = (s: SourceInfo) => s.status === "ok" || s.status === "partial";
  const [ps, cs, qs] = parsed.sources;

  if (ok(ps)) Object.assign(report.penalties, await upsertRows("penalty", storeId, dedupe(parsed.penalties), now));
  if (ok(cs)) Object.assign(report.credits, await upsertRows("credit", storeId, dedupe(parsed.credits), now));
  if (ok(qs)) {
    await prisma.adjustmentLedgerQueueRow.deleteMany({ where: { storeId } });
    for (let i = 0; i < parsed.queue.length; i += 200) {
      await prisma.adjustmentLedgerQueueRow.createMany({ data: parsed.queue.slice(i, i + 200).map((q) => ({ ...q, storeId })) });
    }
  }
  for (const s of parsed.sources) {
    const sourceId = s.id.split("/").pop()!;
    const data = { mtimeUtc: s.mtimeUtc ? new Date(s.mtimeUtc) : null, rows: s.rows, badRows: s.badRows, status: s.status, error: s.error, receivedAt: now };
    await prisma.adjustmentLedgerSource.upsert({ where: { storeId_sourceId: { storeId, sourceId } }, create: { storeId, sourceId, ...data }, update: data });
  }
  return report;
}

function dedupe<T extends { transactionId: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.transactionId) ? false : (seen.add(r.transactionId), true)));
}

const PEN_FIELDS = ["postedUtc", "dateEt", "orderId", "amountCents", "labelPaidCents", "carrierChargeCents", "carrier", "tracking", "declared", "audited", "cls", "disputable", "reason", "precedent", "caseIds", "statusRaw", "creditTx", "creditDate", "firstSeenEt", "source"] as const;
const CREDIT_FIELDS = ["postedUtc", "dateEt", "amountCents", "kind", "matchedOrder", "matchedIn", "firstSeenEt"] as const;

async function upsertRows(kind: "penalty" | "credit", storeId: string, rows: Array<PenaltyRow | CreditRow>, now: Date) {
  const fields = (kind === "penalty" ? PEN_FIELDS : CREDIT_FIELDS) as readonly string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model: any = kind === "penalty" ? prisma.adjustmentLedgerPenalty : prisma.adjustmentLedgerCredit;
  const existing: Array<Record<string, unknown>> = await model.findMany({ where: { storeId } });
  const byTx = new Map(existing.map((e) => [e.transactionId as string, e]));
  const incoming = new Set(rows.map((r) => r.transactionId));
  const toCreate: Record<string, unknown>[] = [];
  let updated = 0;
  for (const r of rows) {
    const rec = r as unknown as Record<string, unknown>;
    const data: Record<string, unknown> = {};
    for (const f of fields) data[f] = rec[f] ?? null;
    if (kind === "penalty") data.state = parseStatus((r as PenaltyRow).statusRaw).state;
    const cur = byTx.get(r.transactionId);
    if (!cur) {
      toCreate.push({ storeId, transactionId: r.transactionId, ...data, syncedAt: now });
      continue;
    }
    const changed = Object.keys(data).some((f) => (cur[f] ?? null) !== data[f]) || cur.removedAt != null;
    if (changed) {
      await model.update({ where: { id: cur.id }, data: { ...data, removedAt: null, syncedAt: now } });
      updated++;
    }
  }
  for (let i = 0; i < toCreate.length; i += 200) await model.createMany({ data: toCreate.slice(i, i + 200) });
  const gone = existing.filter((e) => !incoming.has(e.transactionId as string) && e.removedAt == null).map((e) => e.id as string);
  if (gone.length) await model.updateMany({ where: { id: { in: gone } }, data: { removedAt: now } });
  return { inserted: toCreate.length, updated, removed: gone.length };
}

// ---------------------------------------------------------------------------
// Загрузка реестра из базы
// ---------------------------------------------------------------------------

export async function loadLedger(storeId: string) {
  const [pens, creds, queue, sources] = await Promise.all([
    prisma.adjustmentLedgerPenalty.findMany({ where: { storeId, removedAt: null }, orderBy: [{ postedUtc: "asc" }, { transactionId: "asc" }] }),
    prisma.adjustmentLedgerCredit.findMany({ where: { storeId, removedAt: null }, orderBy: [{ postedUtc: "asc" }, { transactionId: "asc" }] }),
    prisma.adjustmentLedgerQueueRow.findMany({ where: { storeId }, orderBy: { rowNo: "asc" } }),
    prisma.adjustmentLedgerSource.findMany({ where: { storeId } }),
  ]);
  const penalties: PenaltyRow[] = pens.map((p) => {
    const o: Record<string, unknown> = { transactionId: p.transactionId };
    for (const f of PEN_FIELDS) o[f] = (p as unknown as Record<string, unknown>)[f] ?? null;
    return o as unknown as PenaltyRow;
  });
  const credits: CreditRow[] = creds.map((c) => {
    const o: Record<string, unknown> = { transactionId: c.transactionId };
    for (const f of CREDIT_FIELDS) o[f] = (c as unknown as Record<string, unknown>)[f] ?? null;
    return o as unknown as CreditRow;
  });
  const queueRows: QueueRow[] = queue.map((q) => ({ rowNo: q.rowNo, orderId: q.orderId, date: q.date, carrier: q.carrier, cls: q.cls, amountCents: q.amountCents, tracking: q.tracking, declared: q.declared, audited: q.audited, storeName: q.storeName, vps: q.vps, caseIds: q.caseIds, statusRaw: q.statusRaw }));
  const now = Date.now();
  const folder = storeId === "store1" ? "salutem" : storeId;
  const order = ["penalties.csv", "credits.csv", "queue.csv"];
  const sourceInfo: SourceInfo[] = order.map((sid) => {
    const s = sources.find((x) => x.sourceId === sid);
    if (!s) return { id: `${folder}/${sid}`, status: "missing", rows: 0, badRows: 0, mtimeUtc: null, ageHours: null, stale: null, error: "Источник ещё не присылался" };
    const age = s.mtimeUtc ? Math.round(((now - s.mtimeUtc.getTime()) / 3600_000) * 100) / 100 : null;
    return { id: `${folder}/${sid}`, status: s.status as SourceInfo["status"], rows: s.rows, badRows: s.badRows, mtimeUtc: s.mtimeUtc?.toISOString() ?? null, ageHours: age, stale: age == null ? null : age > 48, error: s.error };
  });
  return { penalties, credits, queue: queueRows, sources: sourceInfo, receivedAt: sources.map((s) => s.receivedAt).sort((a, b) => b.getTime() - a.getTime())[0] ?? null };
}

// ---------------------------------------------------------------------------
// Пересборка модели
// ---------------------------------------------------------------------------

/**
 * Подмешивает к статусам реестра то, что модуль знает раньше Джеки: кейсы,
 * поданные по нашим заданиям, и ответы Amazon из почты. Иначе до обновления
 * CSV решатель снова предложил бы переподать уже переподанное.
 */
async function overlayModuleEvents(storeId: string, penalties: PenaltyRow[]) {
  const engineCases = await prisma.adjustmentCase.findMany({
    where: { storeId, statusSource: { in: ["ENGINE", "INBOUND"] } },
    include: { lines: true, events: { orderBy: { at: "asc" } } },
  });
  if (!engineCases.length) return { penalties, ourReplies: new Map<string, string>() };
  const extra = new Map<string, string[]>();
  const ourReplies = new Map<string, string>();
  for (const c of engineCases) {
    // «Reply недоступен» (кейс Answered > 5 дней) — не решение Amazon. Если решение
    // записано (отказ/одобрение), оно главнее пометки о закрытии (18.12).
    const decided = c.events.some((e) => e.type === "DENIED" || e.type === "APPROVED");
    for (const e of c.events) {
      if (decided && e.type === "AUTO_CLOSED") continue;
      const day = isoDay(e.at);
      const word = { FILED: "FILED", DENIED: "DENIED", APPROVED: "APPROVAL", AUTO_CLOSED: "CLOSED_NO_RESPONSE", CREDIT: "CREDITED" }[e.type as string];
      if (e.type === "OUR_REPLY") ourReplies.set(c.caseId, day);
      if (!word) continue;
      for (const l of c.lines) {
        const list = extra.get(l.transactionId) ?? [];
        list.push(`${word}_${day}_${c.caseId}`);
        extra.set(l.transactionId, list);
      }
    }
  }
  const out = penalties.map((p) => {
    const add = extra.get(p.transactionId);
    if (!add) return p;
    const ids = caseList(p.caseIds);
    const newIds = add.map((t) => /(2\d{10})$/.exec(t)?.[1]).filter((x): x is string => Boolean(x) && !ids.includes(x!));
    const known = p.statusRaw ?? "";
    const jackie = parseStatus(known).tokens;
    // Токен модуля добавляем, только если реестр ещё не знает этот кейс
    // или знает о нём более старое событие.
    const tokens = add.filter((t) => {
      const cid = /(2\d{10})$/.exec(t)?.[1];
      const day = /(20\d{2}-\d{2}-\d{2})/.exec(t)?.[1] ?? "";
      const mine = jackie.filter((x) => x.caseId === cid);
      // В тот же день, что подача Джеки, решение Amazon тоже добавляем.
      return !mine.length || mine.every((x) => (x.date ?? "") <= day);
    });
    return { ...p, caseIds: [...ids, ...new Set(newIds)].join("|") || null, statusRaw: [known, ...tokens].filter(Boolean).join("; ") };
  });
  return { penalties: out, ourReplies };
}

export async function buildModel(storeId: string) {
  const ledger = await loadLedger(storeId);
  const { penalties, ourReplies } = await overlayModuleEvents(storeId, ledger.penalties);
  const derived = deriveCases(penalties);
  for (const c of derived.cases) c.lastOurReplyAt = ourReplies.get(c.caseId) ?? null;
  // Наш ответ, записанный в базе по выполненному заданию, тоже учитываем.
  const dbCases = await prisma.adjustmentCase.findMany({ where: { storeId }, select: { caseId: true, lastOurReplyAt: true } });
  const dbReply = new Map(dbCases.map((c) => [c.caseId, c.lastOurReplyAt]));
  for (const c of derived.cases) {
    const r = dbReply.get(c.caseId);
    if (r && (!c.lastOurReplyAt || isoDay(r) > c.lastOurReplyAt)) c.lastOurReplyAt = isoDay(r);
  }
  const attribution = attributeCredits(penalties, ledger.credits, derived, ledger.queue);
  return { ledger, penalties, derived, attribution };
}

export async function rebuildModel(storeId: string, now = new Date()) {
  const m = await buildModel(storeId);
  const today = etDay(now);
  const amount = new Map(m.penalties.map((p) => [p.transactionId, p.amountCents]));
  const credited = m.attribution.creditedByTx;

  const rowStateEarly = new Map(m.derived.rows.map((r) => [r.transactionId, effectiveState(r, amount.get(r.transactionId)!, credited.get(r.transactionId))]));
  const existing = await prisma.adjustmentCase.findMany({ where: { storeId } });
  const byCase = new Map(existing.map((c) => [c.caseId, c]));
  let created = 0;
  let updated = 0;
  for (const c of m.derived.cases) {
    const confirmed = c.lines.reduce((s, l) => s + (credited.get(l.transactionId)?.confirmed ?? 0), 0);
    const probable = c.lines.reduce((s, l) => s + (credited.get(l.transactionId)?.probable ?? 0), 0);
    let status: string = c.status;
    if (status !== "AWAITING" && status !== "ESCALATED" && c.claimedCents > 0) {
      if (confirmed >= c.claimedCents - 5) status = "CREDITED";
      else if (confirmed > 0 && status !== "APPROVED") status = "PARTIAL";
    }
    // Открыто = текущие строки кейса, по которым денег нет (ни подтверждённых, ни вероятных).
    const current = c.lines.filter((l) => l.isCurrent);
    const openCents = current.filter((l) => !["CREDITED", "PROBABLE", "SKIPPED"].includes(String(rowStateEarly.get(l.transactionId)))).reduce((s, l) => s + l.amountCents, 0);
    if (!current.length) status = "SUPERSEDED";
    const next = openCents > 0 ? caseNextAction({ ...c, status: status as DerivedCase["status"] }, today) : { type: "WAIT", at: "" };
    const denialDay = c.status === "DENIED" || c.status === "AUTO_CLOSED" ? c.lastAmazonReplyAt : null;
    const data = {
      parentCaseId: c.parentCaseId,
      attemptNo: c.attemptNo,
      status,
      pattern: c.pattern,
      filedAt: toDate(c.filedAt),
      lastAmazonReplyAt: toDate(c.lastAmazonReplyAt),
      nextActionAt: next.type === "WAIT" ? null : toDate(next.at),
      nextActionType: next.type === "WAIT" ? null : next.type,
      reopenDeadlineAt: denialDay ? new Date(toDate(denialDay)!.getTime() + 5 * DAY) : null,
      creditDueAt: status === "APPROVED" ? toDate(next.at) : null,
      claimedCents: c.claimedCents,
      creditedCents: confirmed,
      probableCents: probable,
      lineCount: c.lineCount,
      statusRaw: c.statusRaw,
      notes: c.filedAtEstimated ? "дата подачи оценена по номеру кейса" : null,
    };
    const cur = byCase.get(c.caseId);
    if (!cur) {
      await prisma.adjustmentCase.create({ data: { storeId, caseId: c.caseId, statusSource: "IMPORT", ...data } });
      created++;
    } else {
      // Кейсы, поданные модулем, ведёт модуль, пока реестр не узнает о них сам.
      const keepStatus = cur.statusSource !== "IMPORT" && c.status === "AWAITING" && cur.status !== "AWAITING";
      const changed = Object.entries(data).some(([k, v]) => {
        const old = (cur as unknown as Record<string, unknown>)[k];
        return (old instanceof Date ? old.getTime() : old ?? null) !== (v instanceof Date ? v.getTime() : v ?? null);
      });
      if (changed) {
        await prisma.adjustmentCase.update({ where: { id: cur.id }, data: keepStatus ? { ...data, status: cur.status } : data });
        updated++;
      }
    }
  }

  // Строки кейсов и распределения — производные, пересобираем целиком.
  const ids = new Map((await prisma.adjustmentCase.findMany({ where: { storeId }, select: { id: true, caseId: true } })).map((c) => [c.caseId, c.id]));
  const rowState = new Map(m.derived.rows.map((r) => [r.transactionId, effectiveState(r, amount.get(r.transactionId)!, credited.get(r.transactionId))]));
  const lines = m.derived.cases.flatMap((c) =>
    c.lines.map((l) => {
      const st = rowState.get(l.transactionId);
      const outcome = !l.isCurrent ? (l.status === "SUPERSEDED" ? "DENIED" : l.status === "APPROVED" ? "APPROVED" : "OPEN") : st === "CREDITED" ? "CREDITED" : st === "PROBABLE" ? "PROBABLE" : st === "DENIED" ? "DENIED" : st === "APPROVED" ? "APPROVED" : "OPEN";
      return { caseRowId: ids.get(c.caseId)!, storeId, transactionId: l.transactionId, orderId: l.orderId, amountCents: l.amountCents, isCurrent: l.isCurrent, outcome };
    })
  );
  // Строки кейсов, поданных модулем (ENGINE), ведёт отчёт исполнителя — их не трогаем.
  await prisma.adjustmentCaseLine.deleteMany({ where: { storeId, case: { statusSource: { not: "ENGINE" } } } });
  const engineCaseIds = new Set((await prisma.adjustmentCase.findMany({ where: { storeId, statusSource: "ENGINE" }, select: { id: true } })).map((c) => c.id));
  const importLines = lines.filter((l) => !engineCaseIds.has(l.caseRowId));
  for (let i = 0; i < importLines.length; i += 200) await prisma.adjustmentCaseLine.createMany({ data: importLines.slice(i, i + 200) });

  await prisma.adjustmentCreditAllocation.deleteMany({ where: { storeId, method: { not: "MANUAL" } } });
  const allocs = m.attribution.allocations.map((a) => ({
    storeId,
    allocKey: `${storeId}:${a.creditTx}:${a.penaltyTx ?? a.caseId ?? "-"}`,
    creditTx: a.creditTx,
    penaltyTx: a.penaltyTx,
    caseId: a.caseId,
    cents: a.cents,
    method: a.method,
    confidence: a.confidence,
    evidence: a.evidence,
  }));
  for (let i = 0; i < allocs.length; i += 200) await prisma.adjustmentCreditAllocation.createMany({ data: allocs.slice(i, i + 200) });

  return { model: m, cases: { total: m.derived.cases.length, created, updated }, lines: importLines.length, allocations: allocs.length };
}

// ---------------------------------------------------------------------------
// Решатель → задания
// ---------------------------------------------------------------------------

const OPEN_JOB = ["READY", "CLAIMED", "REVIEW", "UNKNOWN_RESULT", "BLOCKED"];
const SUBMIT_TYPES = ["FILE_NEW", "REFILE"];

/** Первые 3 подачи — stop-before-submit; потом live (после 3 подтверждённых номеров кейсов). */
export async function currentMode(storeId: string) {
  const verified = await prisma.adjustmentJob.count({ where: { storeId, type: { in: SUBMIT_TYPES }, status: "DONE", resultCaseId: { not: null }, evidenceRef: { not: null } } });
  return verified >= 3 ? "LIVE" : "STOP_BEFORE_SUBMIT";
}

export async function runEngine(storeId: string, now = new Date(), model?: Awaited<ReturnType<typeof buildModel>>) {
  const origin = assertStore(storeId);
  if (origin.blocked) return { storeId, skipped: `подача запрещена: ${origin.blockedReason ?? "аккаунт заблокирован"}`, created: 0 };
  const m = model ?? (await buildModel(storeId));
  const open = await prisma.adjustmentJob.findMany({ where: { storeId, status: { in: OPEN_JOB } }, select: { transactions: true, caseId: true, parentCaseId: true, type: true } });
  const busyTransactions = new Set<string>();
  const busyCases = new Set<string>();
  for (const j of open) {
    if (!["HARVEST_AUDIT", "VERIFY_PAYMENTS", "ASK_ORDER_LIST"].includes(j.type)) for (const t of JSON.parse(j.transactions) as string[]) busyTransactions.add(t);
    if (j.caseId) busyCases.add(j.caseId);
  }
  // Начало суток ET: потолки дня считаются по времени владельца, не по UTC.
  const etToday = etDay(now);
  // Полночь ET = 04:00Z летом (EDT) или 05:00Z зимой (EST).
  const edt = new Date(`${etToday}T04:00:00Z`);
  const dayStart = etDay(edt) === etToday ? edt : new Date(`${etToday}T05:00:00Z`);
  const [newCases, followUps] = await Promise.all([
    prisma.adjustmentJob.count({ where: { storeId, type: { in: SUBMIT_TYPES }, createdAt: { gte: dayStart } } }),
    prisma.adjustmentJob.count({ where: { storeId, type: { in: ["FOLLOW_UP", "ASK_ORDER_LIST"] }, createdAt: { gte: dayStart } } }),
  ]);
  const input = { storeId, penalties: m.penalties, derived: m.derived, attribution: m.attribution, now, busyTransactions, busyCases };
  const jobs = planJobs({ ...input, createdToday: { newCases, followUps } });
  const mode = await currentMode(storeId);
  let created = 0;
  for (const j of jobs) {
    const exists = await prisma.adjustmentJob.findUnique({ where: { dedupeKey: j.dedupeKey }, select: { id: true } });
    if (exists) continue;
    await prisma.adjustmentJob.create({
      data: {
        storeId,
        type: j.type,
        dedupeKey: j.dedupeKey,
        caseId: j.caseId,
        parentCaseId: j.parentCaseId,
        pattern: j.pattern,
        groundKey: j.groundKey,
        attemptNo: j.attemptNo,
        orderIds: JSON.stringify(j.orderIds),
        transactions: JSON.stringify(j.transactions),
        amountCents: j.amountCents,
        subject: j.subject,
        body: j.body,
        bodySha256: j.bodySha256,
        stepsTaken: j.stepsTaken ?? null,
        dueAt: new Date(j.dueAt),
        priority: j.priority,
        mode: SUBMIT_TYPES.includes(j.type) || ["FOLLOW_UP", "ASK_ORDER_LIST", "REPLY"].includes(j.type) ? mode : "LIVE",
        resultNote: j.reason,
      },
    });
    created++;
  }
  return { storeId, created, planned: jobs.length, mode, backlog: backlog(input) };
}

// ---------------------------------------------------------------------------
// Почасовой снимок
// ---------------------------------------------------------------------------

export async function captureSnapshot(storeId: string, metrics: Record<string, unknown>, now = new Date()) {
  const hourKey = now.toISOString().slice(0, 13);
  const data = { capturedAt: now, metrics: JSON.stringify(metrics) };
  await prisma.adjustmentKpiSnapshot.upsert({ where: { storeId_hourKey: { storeId, hourKey } }, create: { storeId, hourKey, ...data }, update: data });
}
