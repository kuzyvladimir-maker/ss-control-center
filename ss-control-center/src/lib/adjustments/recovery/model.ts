/**
 * Из реестра строк — в модель «кейс + строки + распределения кредитов».
 *
 * Всё чистое, без базы: на входе разобранный реестр, на выходе то, что
 * ledger-sync пишет в AdjustmentCase / AdjustmentCaseLine /
 * AdjustmentCreditAllocation. Повторный расчёт на тех же данных даёт тот же
 * результат, поэтому синхронизация идемпотентна.
 */
import { caseList, type CreditRow, type PenaltyRow, type QueueRow } from "./ledger";
import { caseStatusOfRowState, caseStatusOfToken, FILING_WORDS, parseStatus, REPLY_WORDS, type CaseStatus, type RowState } from "./status";
import { patternOf, type Pattern } from "./grounds";

export interface DerivedLine {
  caseId: string;
  transactionId: string;
  orderId: string | null;
  amountCents: number;
  isCurrent: boolean;
  status: CaseStatus; // статус кейса для этой строки
}

export interface DerivedCase {
  caseId: string;
  parentCaseId: string | null;
  attemptNo: number;
  status: CaseStatus;
  pattern: Pattern | null;
  filedAt: string | null; // YYYY-MM-DD
  filedAtEstimated?: boolean;
  lastAmazonReplyAt: string | null;
  /** наш последний ответ в кейсе (из выполненных заданий) — заполняет sync */
  lastOurReplyAt?: string | null;
  nextFollowUp: string | null;
  checkBy: string | null;
  claimedCents: number;
  lineCount: number;
  statusRaw: string | null;
  lines: DerivedLine[];
}

export interface DerivedRow {
  transactionId: string;
  pattern: Pattern;
  state: RowState;
  caseIds: string[];
  currentCaseId: string | null;
  refilePending: boolean;
}

const OPEN_RANK: Record<CaseStatus, number> = {
  AWAITING: 6,
  ESCALATED: 7,
  APPROVED: 5,
  DENIED: 4,
  AUTO_CLOSED: 4,
  PARTIAL: 3,
  CREDITED: 2,
  SUPERSEDED: 1,
};

export function deriveCases(penalties: PenaltyRow[]): { cases: DerivedCase[]; rows: DerivedRow[] } {
  const byCase = new Map<string, DerivedCase>();
  const rows: DerivedRow[] = [];
  for (const p of penalties) {
    const st = parseStatus(p.statusRaw);
    const ids = caseList(p.caseIds);
    // Номер кейса, упомянутый только в статусе, тоже часть истории строки.
    for (const t of st.tokens) if (t.caseId && !ids.includes(t.caseId) && t.state && t.state !== "SKIPPED") ids.push(t.caseId);
    rows.push({
      transactionId: p.transactionId,
      pattern: patternOf(p),
      state: st.state,
      caseIds: ids,
      currentCaseId: ids.at(-1) ?? null,
      refilePending: st.refilePending,
    });
    ids.forEach((cid, i) => {
      const isCurrent = i === ids.length - 1;
      const mine = st.tokens.filter((t) => t.caseId === cid);
      const last = mine.at(-1);
      let status: CaseStatus = last ? caseStatusOfToken(last) : isCurrent ? caseStatusOfRowState(st.state) : "SUPERSEDED";
      if (isCurrent && st.state === "CREDITED") status = "CREDITED";
      let c = byCase.get(cid);
      if (!c) {
        c = {
          caseId: cid,
          parentCaseId: i > 0 ? ids[i - 1] : null,
          attemptNo: i + 1,
          status,
          pattern: null,
          filedAt: null,
          lastAmazonReplyAt: null,
          nextFollowUp: null,
          checkBy: null,
          claimedCents: 0,
          lineCount: 0,
          statusRaw: p.statusRaw,
          lines: [],
        };
        byCase.set(cid, c);
      } else {
        if (OPEN_RANK[status] > OPEN_RANK[c.status]) c.status = status;
        if (i > 0 && !c.parentCaseId) c.parentCaseId = ids[i - 1];
        c.attemptNo = Math.max(c.attemptNo, i + 1);
      }
      for (const t of mine) {
        if (!t.date) continue;
        if (FILING_WORDS.has(t.word) && (!c.filedAt || t.date < c.filedAt)) c.filedAt = t.date;
        if (REPLY_WORDS.has(t.word) && (!c.lastAmazonReplyAt || t.date > c.lastAmazonReplyAt)) c.lastAmazonReplyAt = t.date;
      }
      if (isCurrent) {
        if (st.nextFollowUp && (!c.nextFollowUp || st.nextFollowUp > c.nextFollowUp)) c.nextFollowUp = st.nextFollowUp;
        if (st.checkBy && (!c.checkBy || st.checkBy > c.checkBy)) c.checkBy = st.checkBy;
      }
      if (!c.lines.some((l) => l.transactionId === p.transactionId)) {
        c.lines.push({ caseId: cid, transactionId: p.transactionId, orderId: p.orderId, amountCents: p.amountCents, isCurrent, status });
        c.claimedCents += p.amountCents;
        c.lineCount++;
      }
    });
  }
  // Класс кейса — самый частый класс его строк.
  const patternByTx = new Map(rows.map((r) => [r.transactionId, r.pattern]));
  for (const c of byCase.values()) {
    const counts = new Map<Pattern, number>();
    for (const l of c.lines) {
      const pt = patternByTx.get(l.transactionId)!;
      counts.set(pt, (counts.get(pt) ?? 0) + 1);
    }
    c.pattern = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }
  estimateFiledDates([...byCase.values()]);
  return { cases: [...byCase.values()], rows };
}

/**
 * Номера кейсов Amazon растут со временем, поэтому дату подачи кейса без
 * даты в статусе оцениваем линейной интерполяцией по кейсам с известной
 * датой. Оценка нужна только для сроков follow-up и помечается как оценка.
 */
export function estimateFiledDates(cases: DerivedCase[]) {
  const known = cases
    .filter((c) => c.filedAt)
    .map((c) => [Number(c.caseId), new Date(`${c.filedAt}T12:00:00Z`).getTime()] as const)
    .sort((a, b) => a[0] - b[0]);
  if (known.length < 2) return;
  for (const c of cases) {
    if (c.filedAt) continue;
    const n = Number(c.caseId);
    let lo = known[0];
    let hi = known[known.length - 1];
    for (let i = 0; i < known.length - 1; i++) {
      if (known[i][0] <= n && known[i + 1][0] >= n) {
        lo = known[i];
        hi = known[i + 1];
        break;
      }
    }
    if (n < known[0][0]) [lo, hi] = [known[0], known[1]];
    if (n > known[known.length - 1][0]) [lo, hi] = [known[known.length - 2], known[known.length - 1]];
    const t = hi[0] === lo[0] ? lo[1] : lo[1] + ((n - lo[0]) * (hi[1] - lo[1])) / (hi[0] - lo[0]);
    const iso = new Date(Math.min(t, Date.now())).toISOString().slice(0, 10);
    c.filedAt = iso;
    c.filedAtEstimated = true;
  }
}

// ---------------------------------------------------------------------------
// Распределение кредитов
// ---------------------------------------------------------------------------

export type AllocMethod = "CREDIT_TX" | "AMAZON_LETTER" | "CASE_REF" | "MATCHED_ORDER" | "QUEUE_ORDER" | "UNIQUE_AMOUNT" | "CASE_TOTAL" | "CLASS_MULTIPLE";
export type Confidence = "CONFIRMED" | "PROBABLE";

export interface Allocation {
  creditTx: string;
  penaltyTx: string | null; // null — кредит по заказу вне реестра штрафов (старые кейсы очереди)
  caseId: string | null;
  cents: number;
  method: AllocMethod;
  confidence: Confidence;
  evidence: string;
}

export interface AttributionResult {
  allocations: Allocation[];
  unlinkedCredits: CreditRow[]; // MiscAdjustment без единой привязки
  creditedByTx: Map<string, { confirmed: number; probable: number }>;
}

const ORDER_IN_TEXT = /\b\d{3}-\d{7}-\d{7}\b/g;

/**
 * Порядок методов (от сильного к слабому):
 *   1. CREDIT_TX — строка реестра прямо ссылается на транзакцию кредита;
 *   2. AMAZON_LETTER — в записи кредита есть список заказов из письма Amazon;
 *   3. MATCHED_ORDER — Джеки привязал кредит к единственному заказу;
 *   4. UNIQUE_AMOUNT — сумма кредита ±5¢ совпала ровно с одной открытой строкой в кейсе;
 *   5. CLASS_MULTIPLE — пакет одинаковых кредитов (136 × $6.41 от 24.11)
 *      распределяется по открытым строкам той же суммы: сначала одобренные,
 *      потом старшие кейсы. Это PROBABLE: деньги точно пришли, но список
 *      заказов Amazon не прислал — по таким строкам не переподаём, а просим
 *      список заказов.
 * Подтверждённым («выиграно») считается только CONFIRMED.
 */
export function attributeCredits(
  penalties: PenaltyRow[],
  credits: CreditRow[],
  derived: { rows: DerivedRow[]; cases: DerivedCase[] },
  queue: QueueRow[] = []
): AttributionResult {
  const misc = credits.filter((c) => !(c.kind ?? "").startsWith("PostageRefund_") && c.matchedIn !== "carrier_auto_refund");
  const pen = new Map(penalties.map((p) => [p.transactionId, p]));
  const rowInfo = new Map(derived.rows.map((r) => [r.transactionId, r]));
  const caseStatus = new Map(derived.cases.map((c) => [c.caseId, c]));
  const remainingPen = new Map(penalties.map((p) => [p.transactionId, p.amountCents]));
  const allocations: Allocation[] = [];
  const used = new Map<string, number>(); // сколько от кредита распределено

  const give = (c: CreditRow, p: PenaltyRow, method: AllocMethod, confidence: Confidence, evidence: string) => {
    const left = c.amountCents - (used.get(c.transactionId) ?? 0);
    const need = remainingPen.get(p.transactionId) ?? 0;
    const cents = Math.min(left, need);
    if (cents <= 0) return false;
    used.set(c.transactionId, (used.get(c.transactionId) ?? 0) + cents);
    remainingPen.set(p.transactionId, need - cents);
    allocations.push({ creditTx: c.transactionId, penaltyTx: p.transactionId, caseId: rowInfo.get(p.transactionId)?.currentCaseId ?? null, cents, method, confidence, evidence });
    return true;
  };

  // 1. Прямая ссылка строки на кредит.
  for (const c of misc) {
    for (const p of penalties.filter((x) => x.creditTx === c.transactionId)) give(c, p, "CREDIT_TX", "CONFIRMED", "penalties.csv credit_tx");
  }
  // 2. Список заказов из письма Amazon в записи кредита.
  for (const c of misc) {
    const orders = [...new Set((c.matchedIn ?? "").match(ORDER_IN_TEXT) ?? [])];
    if (orders.length < 2) continue;
    for (const o of orders) for (const p of penalties.filter((x) => x.orderId === o)) give(c, p, "AMAZON_LETTER", "CONFIRMED", "список заказов в письме Amazon");
  }
  // 3. Привязка Джеки к единственному заказу.
  for (const c of misc) {
    if (!c.matchedOrder || (c.matchedIn ?? "").toUpperCase() === "AMBIGUOUS") continue;
    const ps = penalties.filter((x) => x.orderId === c.matchedOrder);
    if (ps.length === 1) give(c, ps[0], "MATCHED_ORDER", "CONFIRMED", `matched_in: ${(c.matchedIn ?? "").slice(0, 80)}`);
  }

  // 3б. Ссылка на кейс в записи кредита («case_22853142011_6x6.41»): по строкам кейса.
  const linesOf = (cid: string) => derived.cases.find((c) => c.caseId === cid)?.lines ?? [];
  for (const c of misc) {
    if ((used.get(c.transactionId) ?? 0) > 0) continue;
    const cid = /case_?(2\d{10})/i.exec(c.matchedIn ?? "")?.[1];
    if (!cid) continue;
    for (const l of linesOf(cid)) {
      const p = pen.get(l.transactionId);
      if (p) give(c, p, "CASE_REF", "CONFIRMED", `кредит помечен кейсом ${cid}`);
    }
  }
  // 3в. Заказ кредита есть только в очереди (кейсы сентября до реестра штрафов).
  for (const c of misc) {
    if ((used.get(c.transactionId) ?? 0) > 0 || !c.matchedOrder) continue;
    if ((c.matchedIn ?? "").toUpperCase() === "AMBIGUOUS") continue;
    if (penalties.some((x) => x.orderId === c.matchedOrder)) continue;
    const q = queue.find((x) => x.orderId === c.matchedOrder);
    if (!q) continue;
    used.set(c.transactionId, c.amountCents);
    allocations.push({ creditTx: c.transactionId, penaltyTx: null, caseId: caseList(q.caseIds).at(-1) ?? null, cents: c.amountCents, method: "QUEUE_ORDER", confidence: "CONFIRMED", evidence: `заказ ${c.matchedOrder} из очереди кейсов` });
  }

  // Кандидаты для неоднозначных кредитов: строки в кейсе, не CREDITED, ещё не покрытые.
  const openCandidates = () =>
    penalties.filter((p) => {
      const r = rowInfo.get(p.transactionId);
      return r && r.caseIds.length && (remainingPen.get(p.transactionId) ?? 0) > 0 && r.state !== "CREDITED";
    });
  // Amazon отказал по кейсу строки уже после даты кредита — значит, этот кредит
  // не за неё (18.12: кейсы 23964111301, 23976311251, 24003400491 — отказ 03–04.12,
  // а пакет $6.41 пришёл 24.11).
  const deniedAfter = (p: PenaltyRow, day: string) => {
    if (!day) return false;
    const r = rowInfo.get(p.transactionId);
    const cs = r?.currentCaseId ? caseStatus.get(r.currentCaseId) : undefined;
    return r?.state === "DENIED" && cs?.status === "DENIED" && !!cs.lastAmazonReplyAt && cs.lastAmazonReplyAt >= day;
  };
  const rank = (p: PenaltyRow) => {
    const r = rowInfo.get(p.transactionId)!;
    const cs = r.currentCaseId ? caseStatus.get(r.currentCaseId) : undefined;
    const approved = r.state === "APPROVED" || cs?.status === "APPROVED" ? 0 : 1;
    // Старшие кейсы первыми: первый кейс в истории строки.
    const firstCase = r.caseIds[0] ?? "9";
    return [approved, firstCase, p.dateEt ?? ""] as const;
  };
  const cmp = (a: PenaltyRow, b: PenaltyRow) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] < rb[i] ? -1 : 1;
    return a.transactionId < b.transactionId ? -1 : 1;
  };

  // 4а. Сумма кредита = открытый остаток одобренного кейса (±5¢) — ровно один такой кейс.
  for (const c of misc) {
    if ((used.get(c.transactionId) ?? 0) > 0) continue;
    const day = (c.dateEt ?? c.postedUtc ?? "").slice(0, 10);
    const hits = derived.cases.filter((cs) => {
      if (cs.status !== "APPROVED") return false;
      const open = cs.lines.reduce((s, l) => s + (remainingPen.get(l.transactionId) ?? 0), 0);
      return open > 0 && Math.abs(open - c.amountCents) <= 5 && (!day || !cs.lastAmazonReplyAt || cs.lastAmazonReplyAt <= day);
    });
    if (hits.length !== 1) continue;
    for (const l of hits[0].lines) {
      const p = pen.get(l.transactionId);
      if (p) give(c, p, "CASE_TOTAL", "PROBABLE", `сумма = остаток одобренного кейса ${hits[0].caseId}`);
    }
  }

  const ambiguous = misc.filter((c) => (used.get(c.transactionId) ?? 0) === 0);
  // 4–5. По сумме: каждый кредит закрывает одну строку той же суммы (±5¢),
  // не раньше даты штрафа.
  const byAmount = new Map<number, CreditRow[]>();
  for (const c of ambiguous) {
    const list = byAmount.get(c.amountCents) ?? [];
    list.push(c);
    byAmount.set(c.amountCents, list);
  }
  for (const [amount, list] of [...byAmount.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => (a.postedUtc ?? a.dateEt ?? "").localeCompare(b.postedUtc ?? b.dateEt ?? "") || a.transactionId.localeCompare(b.transactionId));
    for (const c of list) {
      const day = (c.dateEt ?? c.postedUtc ?? "").slice(0, 10);
      const pool = openCandidates()
        .filter((p) => Math.abs(p.amountCents - amount) <= 5 && (!day || !p.dateEt || p.dateEt <= day) && !deniedAfter(p, day))
        .sort(cmp);
      if (!pool.length) continue;
      const method: AllocMethod = pool.length === 1 && list.length === 1 ? "UNIQUE_AMOUNT" : "CLASS_MULTIPLE";
      const ev = method === "UNIQUE_AMOUNT" ? "единственная открытая строка с этой суммой" : `пакет из ${list.length} кредитов по ${(amount / 100).toFixed(2)}, кандидатов ${pool.length}`;
      give(c, pool[0], method, "PROBABLE", ev);
    }
  }

  const creditedByTx = new Map<string, { confirmed: number; probable: number }>();
  for (const a of allocations) {
    if (!a.penaltyTx) continue;
    const e = creditedByTx.get(a.penaltyTx) ?? { confirmed: 0, probable: 0 };
    e[a.confidence === "CONFIRMED" ? "confirmed" : "probable"] += a.cents;
    creditedByTx.set(a.penaltyTx, e);
  }
  const unlinkedCredits = misc.filter((c) => (used.get(c.transactionId) ?? 0) === 0);
  return { allocations, unlinkedCredits, creditedByTx };
}

/** Итоговое состояние строки после распределения кредитов. */
export type EffectiveState = RowState | "PROBABLE";

export function effectiveState(row: DerivedRow, amountCents: number, credited?: { confirmed: number; probable: number }): EffectiveState {
  if (credited && credited.confirmed >= amountCents - 5) return "CREDITED";
  if (row.state === "CREDITED") return "CREDITED";
  if (credited && credited.confirmed + credited.probable >= amountCents - 5) return "PROBABLE";
  return row.state;
}
