/**
 * Решатель: что делать сегодня по каждой строке и каждому кейсу.
 *
 * Правила (приказы владельца — HANDOFF.md, раздел 1):
 *   • 07.11 — после каждого отказа переподаём новым Email-кейсом с изменённым
 *     доводом: не больше 3 заказов и меньше $100 в одном кейсе;
 *   • 30.10 — кейс на каждый штраф, маленькие пачки меньше $100 (до 15 строк
 *     $6.41), пересечение с крупными кейсами допустимо;
 *   • 27.10 — давим, пока не заплатят: тишина 3 рабочих дня → follow-up,
 *     одобрено без кредита → напоминание о кредите;
 *   • «выиграно» = кредит в Payments; строки с PROBABLE-кредитом не
 *     переподаём, а просим у Amazon список заказов;
 *   • дневной потолок новых кейсов — 8, follow-up — 15 (защита от того,
 *     чтобы Amazon не счёл поток злоупотреблением).
 *
 * Чистая функция: на входе модель, на выходе список заданий. Запись в базу и
 * дедупликация с уже созданными заданиями — в ledger-sync.ts.
 */
import { createHash } from "node:crypto";
import type { PenaltyRow } from "./ledger";
import type { AttributionResult, DerivedCase, DerivedRow } from "./model";
import { effectiveState } from "./model";
import { composeDisputeText, composeFollowUp, composeStepsTaken, groundFor, type GroundLine, type Pattern } from "./grounds";

export type JobType = "FILE_NEW" | "REFILE" | "FOLLOW_UP" | "REPLY" | "HARVEST_AUDIT" | "VERIFY_PAYMENTS" | "ASK_ORDER_LIST";

export interface ProposedJob {
  type: JobType;
  dedupeKey: string;
  caseId: string | null;
  parentCaseId: string | null;
  pattern: Pattern | null;
  groundKey: string | null;
  attemptNo: number | null;
  orderIds: string[];
  transactions: string[];
  amountCents: number;
  subject: string | null;
  body: string | null;
  bodySha256: string | null;
  stepsTaken?: string | null;
  dueAt: string; // ISO
  priority: number;
  reason: string; // по-русски, для панели
}

export const LIMITS = {
  newCasesPerDay: 8,
  followUpsPerDay: 15,
  maxOrdersPerRefile: 3,
  maxLinesPerNewCase: 15,
  maxCentsPerCase: 9999, // строго меньше $100
  followUpBusinessDays: 3,
  creditGraceDays: 14,
  auditWaitDays: 7,
};

const DAY = 86400_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
/** Календарный день по времени ET — сутки владельца и Amazon US, а не UTC. */
export const etDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

export function addBusinessDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return isoDay(d);
}

export interface EngineInput {
  storeId: string;
  penalties: PenaltyRow[];
  derived: { cases: DerivedCase[]; rows: DerivedRow[] };
  attribution: AttributionResult;
  now: Date;
  /** transactionId, уже занятые открытыми заданиями (READY / CLAIMED / UNKNOWN_RESULT). */
  busyTransactions: Set<string>;
  /** кейсы, по которым уже есть открытое задание. */
  busyCases: Set<string>;
  /** сколько новых кейсов и follow-up уже создано сегодня. */
  createdToday: { newCases: number; followUps: number };
}

/** Режем строки на пачки по правилам: ≤ maxOrders заказов, ≤ maxLines строк, < $100. */
export function chunkLines<T extends { orderId: string | null; amountCents: number }>(lines: T[], maxOrders: number, maxLines: number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let cents = 0;
  const orders = new Set<string>();
  // Крупные строки первыми: так пачки ближе к потолку и их меньше.
  for (const l of [...lines].sort((a, b) => b.amountCents - a.amountCents)) {
    const o = l.orderId ?? "?";
    const newOrder = !orders.has(o);
    const overflow =
      cur.length >= maxLines || cents + l.amountCents > LIMITS.maxCentsPerCase || (newOrder && orders.size >= maxOrders);
    if (cur.length && overflow) {
      out.push(cur);
      cur = [];
      cents = 0;
      orders.clear();
    }
    cur.push(l);
    cents += l.amountCents;
    orders.add(o);
  }
  if (cur.length) out.push(cur);
  // Строка больше $100 сама по себе — отдельный кейс (иначе её не подать никогда).
  return out;
}

export function planJobs(input: EngineInput): ProposedJob[] {
  const { penalties, derived, attribution, now } = input;
  const today = etDay(now);
  const pen = new Map(penalties.map((p) => [p.transactionId, p]));
  const rowInfo = new Map(derived.rows.map((r) => [r.transactionId, r]));
  const eff = new Map(
    derived.rows.map((r) => [r.transactionId, effectiveState(r, pen.get(r.transactionId)!.amountCents, attribution.creditedByTx.get(r.transactionId))])
  );
  const jobs: ProposedJob[] = [];
  const line = (p: PenaltyRow): GroundLine => ({
    orderId: p.orderId ?? "(no order id)",
    tracking: p.tracking,
    amountCents: p.amountCents,
    labelPaidCents: p.labelPaidCents,
    carrierChargeCents: p.carrierChargeCents,
    declared: p.declared,
    audited: p.audited,
    date: p.dateEt,
  });
  const free = (tx: string) => !input.busyTransactions.has(tx);

  // --- 1. Отказ / авто-закрытие → переподача следующим доводом -------------
  // Без номера заказа кейс не подать — такие строки ждут, пока детектор найдёт заказ.
  const fileable = (r: DerivedRow) => free(r.transactionId) && Boolean(pen.get(r.transactionId)?.orderId);
  const denied = derived.rows.filter((r) => eff.get(r.transactionId) === "DENIED" && fileable(r));
  // Группируем по классу (не по номеру попытки), чтобы строки меньше $1 ехали
  // вместе со своим классом, а не отдельными кейсами.
  const deniedGroups = new Map<Pattern, PenaltyRow[]>();
  for (const r of denied) {
    const list = deniedGroups.get(r.pattern) ?? [];
    list.push(pen.get(r.transactionId)!);
    deniedGroups.set(r.pattern, list);
  }
  for (const [pattern, rows] of deniedGroups) {
    for (const chunk of chunkLines(rows, LIMITS.maxOrdersPerRefile, LIMITS.maxLinesPerNewCase)) {
      const attemptNo = Math.max(...chunk.map((p) => rowInfo.get(p.transactionId)!.caseIds.length)) + 1;
      const ground = groundFor(pattern, attemptNo, chunk);
      const prev = [...new Set(chunk.flatMap((p) => rowInfo.get(p.transactionId)!.caseIds))];
      const text = composeDisputeText(pattern, ground, { lines: chunk.map(line), previousCases: prev, attemptNo });
      const tx = chunk.map((p) => p.transactionId).sort();
      const parent = rowInfo.get(chunk[0].transactionId)!.currentCaseId;
      const autoClosed = chunk.some((p) => {
        const cid = rowInfo.get(p.transactionId)!.currentCaseId;
        return derived.cases.find((c) => c.caseId === cid)?.status === "AUTO_CLOSED";
      });
      jobs.push({
        type: "REFILE",
        dedupeKey: `REFILE:${input.storeId}:${attemptNo}:${sha(tx.join(",")).slice(0, 16)}`,
        caseId: null,
        parentCaseId: parent,
        pattern,
        groundKey: ground.key,
        attemptNo,
        orderIds: [...new Set(chunk.map((p) => p.orderId ?? "?"))],
        transactions: tx,
        amountCents: text.totalCents,
        subject: text.subject,
        body: text.body,
        bodySha256: sha(text.body),
        stepsTaken: composeStepsTaken({ lines: chunk.map(line), previousCases: prev, attemptNo }),
        dueAt: now.toISOString(),
        priority: autoClosed ? 10 : 20,
        reason: `${autoClosed ? "кейс закрыт без ответа" : "отказ"} по ${prev.at(-1) ?? "?"} → попытка ${attemptNo}, довод «${ground.title}»`,
      });
    }
  }

  // --- 2. Не подано → первая подача (NEEDS_AUDIT сначала снимаем замер) -----
  const notFiled = derived.rows.filter((r) => eff.get(r.transactionId) === "NOT_FILED" && !r.caseIds.length && fileable(r));
  const harvest: PenaltyRow[] = [];
  const fileGroups = new Map<Pattern, PenaltyRow[]>();
  for (const r of notFiled) {
    const p = pen.get(r.transactionId)!;
    const seen = (p.firstSeenEt ?? p.dateEt ?? today).slice(0, 10);
    const ageDays = (now.getTime() - new Date(`${seen}T12:00:00Z`).getTime()) / DAY;
    if (r.pattern === "NEEDS_AUDIT" && ageDays < LIMITS.auditWaitDays) {
      harvest.push(p);
      continue;
    }
    const list = fileGroups.get(r.pattern) ?? [];
    list.push(p);
    fileGroups.set(r.pattern, list);
  }
  for (const [pattern, rows] of fileGroups) {
    const maxOrders = pattern === "ONE_RATE_TIER_MISMATCH" ? LIMITS.maxLinesPerNewCase : LIMITS.maxOrdersPerRefile;
    for (const chunk of chunkLines(rows, maxOrders, LIMITS.maxLinesPerNewCase)) {
      const ground = groundFor(pattern, 1, chunk);
      const text = composeDisputeText(pattern, ground, { lines: chunk.map(line), previousCases: [], attemptNo: 1 });
      const tx = chunk.map((p) => p.transactionId).sort();
      jobs.push({
        type: "FILE_NEW",
        dedupeKey: `FILE_NEW:${input.storeId}:${sha(tx.join(",")).slice(0, 16)}`,
        caseId: null,
        parentCaseId: null,
        pattern,
        groundKey: ground.key,
        attemptNo: 1,
        orderIds: [...new Set(chunk.map((p) => p.orderId ?? "?"))],
        transactions: tx,
        amountCents: text.totalCents,
        subject: text.subject,
        body: text.body,
        bodySha256: sha(text.body),
        stepsTaken: composeStepsTaken({ lines: chunk.map(line), previousCases: [], attemptNo: 1 }),
        dueAt: now.toISOString(),
        priority: 30,
        reason: `не подано: ${chunk.length} строк, довод «${ground.title}»`,
      });
    }
  }
  if (harvest.length) {
    const tx = harvest.map((p) => p.transactionId).sort();
    jobs.push({
      type: "HARVEST_AUDIT",
      dedupeKey: `HARVEST_AUDIT:${input.storeId}:${today}`,
      caseId: null,
      parentCaseId: null,
      pattern: "NEEDS_AUDIT",
      groundKey: null,
      attemptNo: null,
      orderIds: [...new Set(harvest.map((p) => p.orderId ?? "?"))],
      transactions: tx,
      amountCents: harvest.reduce((s, p) => s + p.amountCents, 0),
      subject: null,
      body: "Снять Transaction Details (entered / audited dims and weight) для перечисленных заказов сборщиком и прогнать ingest-audit.",
      bodySha256: null,
      dueAt: now.toISOString(),
      priority: 40,
      reason: `нет замера у ${harvest.length} строк — сначала снимаем Transaction Details`,
    });
  }

  // --- 3. Кейсы в ожидании: follow-up, одобрено без кредита, список заказов --
  for (const c of derived.cases) {
    if (input.busyCases.has(c.caseId)) continue;
    const current = c.lines.filter((l) => l.isCurrent);
    if (!current.length) continue;
    const states = current.map((l) => eff.get(l.transactionId));
    const openLines = current.filter((l) => ["IN_WORK", "APPROVED"].includes(String(eff.get(l.transactionId))));
    const probableLines = current.filter((l) => eff.get(l.transactionId) === "PROBABLE");
    const openCents = openLines.reduce((s, l) => s + l.amountCents, 0);

    // Amazon уже одобрил кейс, и кредит по сумме сходится — спрашивать список
    // заказов незачем (18.12: исполнитель видел одобрения в закрытых кейсах).
    if (probableLines.length && c.status === "APPROVED") continue;
    if (probableLines.length) {
      const askOrders = [...new Set(probableLines.map((l) => l.orderId).filter((o): o is string => Boolean(o) && o !== "?"))];
      const body = composeFollowUp(c.caseId, "ORDER_LIST", { totalCents: 0, orders: askOrders.slice(0, 60) });
      // Закрытый кейс: Reply недоступен — спрашиваем новым Email-кейсом со ссылкой на него.
      const closed = c.status === "AUTO_CLOSED" || c.status === "DENIED";
      jobs.push({
        type: "ASK_ORDER_LIST",
        dedupeKey: `ASK_ORDER_LIST:${input.storeId}:${c.caseId}${closed ? ":new" : ""}`,
        caseId: closed ? null : c.caseId,
        parentCaseId: closed ? c.caseId : null,
        pattern: c.pattern,
        groundKey: null,
        attemptNo: null,
        orderIds: askOrders,
        transactions: probableLines.map((l) => l.transactionId).sort(),
        amountCents: probableLines.reduce((s, l) => s + l.amountCents, 0),
        subject: body.subject,
        body: body.body,
        bodySha256: sha(body.body),
        dueAt: now.toISOString(),
        priority: 14,
        reason: `${probableLines.length} строк вероятно оплачены пакетом кредитов — просим список заказов (и статус остальных)`,
      });
      // Письмо со списком заказов заодно спрашивает статус — отдельный follow-up не шлём.
      continue;
    }
    if (!openLines.length) continue;
    void states;

    const lastActivity = [c.lastAmazonReplyAt, c.filedAt, c.lastOurReplyAt].filter(Boolean).sort().at(-1) ?? null;
    if (c.status === "APPROVED") {
      const due = c.checkBy ?? (c.lastAmazonReplyAt ? isoDay(new Date(new Date(`${c.lastAmazonReplyAt}T12:00:00Z`).getTime() + LIMITS.creditGraceDays * DAY)) : today);
      if (due > today) continue;
      const fu = composeFollowUp(c.caseId, "APPROVED_NO_CREDIT", { totalCents: openCents, since: c.lastAmazonReplyAt });
      jobs.push({
        type: "FOLLOW_UP",
        dedupeKey: `FOLLOW_UP:${input.storeId}:${c.caseId}:${today}`,
        caseId: c.caseId,
        parentCaseId: null,
        pattern: c.pattern,
        groundKey: null,
        attemptNo: null,
        orderIds: [...new Set(openLines.map((l) => l.orderId ?? "?"))],
        transactions: openLines.map((l) => l.transactionId).sort(),
        amountCents: openCents,
        subject: fu.subject,
        body: fu.body,
        bodySha256: sha(fu.body),
        dueAt: now.toISOString(),
        priority: 15,
        reason: `одобрено ${c.lastAmazonReplyAt ?? "?"}, кредита нет к ${due}`,
      });
      continue;
    }
    if (c.status === "AWAITING" || c.status === "ESCALATED") {
      const due = caseNextAction(c, today).at;
      if (due > today) continue;
      const fu = composeFollowUp(c.caseId, "STATUS", { totalCents: openCents, since: lastActivity });
      jobs.push({
        type: "FOLLOW_UP",
        dedupeKey: `FOLLOW_UP:${input.storeId}:${c.caseId}:${today}`,
        caseId: c.caseId,
        parentCaseId: null,
        pattern: c.pattern,
        groundKey: null,
        attemptNo: null,
        orderIds: [...new Set(openLines.map((l) => l.orderId ?? "?"))],
        transactions: openLines.map((l) => l.transactionId).sort(),
        amountCents: openCents,
        subject: fu.subject,
        body: fu.body,
        bodySha256: sha(fu.body),
        dueAt: now.toISOString(),
        // Чем дольше молчит кейс — тем срочнее.
        priority: 25 - Math.min(10, Math.floor((now.getTime() - new Date(`${lastActivity ?? today}T12:00:00Z`).getTime()) / (7 * DAY))),
        reason: `тишина с ${lastActivity ?? "?"}${c.filedAtEstimated ? " (дата подачи оценена по номеру кейса)" : ""}`,
      });
    }
  }

  // --- 4. Кредиты без привязки → проверить Payments в интерфейсе -------------
  if (attribution.unlinkedCredits.length) {
    const ids = attribution.unlinkedCredits.map((c) => c.transactionId).sort();
    jobs.push({
      type: "VERIFY_PAYMENTS",
      dedupeKey: `VERIFY_PAYMENTS:${input.storeId}:${sha(ids.join(",")).slice(0, 16)}`,
      caseId: null,
      parentCaseId: null,
      pattern: null,
      groundKey: null,
      attemptNo: null,
      orderIds: [],
      transactions: ids,
      amountCents: attribution.unlinkedCredits.reduce((s, c) => s + c.amountCents, 0),
      subject: null,
      body:
        "Открыть Payments → Transaction View на VPS Salutem за даты кредитов и записать для каждого Shipping Charge Adjustment: дату, сумму, описание и номер кейса/заказа, если показан. Только чтение.\n" +
        attribution.unlinkedCredits.map((c) => `- ${c.dateEt ?? c.postedUtc}: $${(c.amountCents / 100).toFixed(2)} (${c.transactionId})`).join("\n"),
      bodySha256: null,
      dueAt: now.toISOString(),
      priority: 45,
      reason: `${attribution.unlinkedCredits.length} кредитов без привязки к кейсу`,
    });
  }

  // --- Потолки дня ---------------------------------------------------------
  jobs.sort((a, b) => a.priority - b.priority || a.dedupeKey.localeCompare(b.dedupeKey));
  let newCases = input.createdToday.newCases;
  let followUps = input.createdToday.followUps;
  return jobs.filter((j) => {
    if (j.type === "FILE_NEW" || j.type === "REFILE") {
      if (newCases >= LIMITS.newCasesPerDay) return false;
      newCases++;
    }
    if (j.type === "FOLLOW_UP" || j.type === "ASK_ORDER_LIST") {
      if (followUps >= LIMITS.followUpsPerDay) return false;
      followUps++;
    }
    return true;
  });
}

/**
 * Следующее действие по кейсу и его дата — для полей nextActionAt / сроков
 * на панели. Те же правила, что в planJobs.
 */
export function caseNextAction(c: DerivedCase, today: string): { type: string; at: string } {
  const lastActivity = [c.lastAmazonReplyAt, c.filedAt, c.lastOurReplyAt ?? null].filter(Boolean).sort().at(-1) ?? null;
  switch (c.status) {
    case "DENIED":
    case "AUTO_CLOSED":
      return { type: "REFILE", at: today };
    case "APPROVED": {
      const due = c.checkBy ?? (c.lastAmazonReplyAt ? isoDay(new Date(new Date(`${c.lastAmazonReplyAt}T12:00:00Z`).getTime() + LIMITS.creditGraceDays * DAY)) : today);
      return { type: "VERIFY_CREDIT", at: due };
    }
    case "AWAITING":
    case "ESCALATED": {
      const byRule = lastActivity ? addBusinessDays(lastActivity, LIMITS.followUpBusinessDays) : today;
      // Подсказка Джеки «NEXT_FU_дата» сильнее правила, но не позже него после нашего ответа.
      const at = c.nextFollowUp && (!c.lastOurReplyAt || c.nextFollowUp > c.lastOurReplyAt) ? c.nextFollowUp : byRule;
      return { type: "FOLLOW_UP", at };
    }
    default:
      return { type: "WAIT", at: "9999-12-31" };
  }
}

/** Сколько работы ждёт за пределами дневного потолка — для панели. */
export function backlog(input: Omit<EngineInput, "createdToday">) {
  const all = planJobs({ ...input, createdToday: { newCases: -1e9, followUps: -1e9 } });
  const by = (t: JobType[]) => all.filter((j) => t.includes(j.type));
  return {
    newCases: by(["FILE_NEW", "REFILE"]).length,
    newCasesCents: by(["FILE_NEW", "REFILE"]).reduce((s, j) => s + j.amountCents, 0),
    followUps: by(["FOLLOW_UP", "ASK_ORDER_LIST"]).length,
    other: by(["HARVEST_AUDIT", "VERIFY_PAYMENTS", "REPLY"]).length,
  };
}
