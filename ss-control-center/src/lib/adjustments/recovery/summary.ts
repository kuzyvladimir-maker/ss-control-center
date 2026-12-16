/**
 * Сводка «Возвраты Amazon» — перенос dashboard_data.build_summary (Python,
 * сервис Джеки на 127.0.0.1:8797) в модуль /adjustments.
 *
 * Логика перенесена один к одному, чтобы числа совпадали до цента: это
 * проверяет тест `__tests__/recovery-summary.test.ts`, который запускает
 * Python-версию на том же снимке и сравнивает результат.
 *
 * Главные правила SPEC.md:
 *   • «Реально возвращено» = кредиты MiscAdjustment; авто-возвраты
 *     перевозчика (PostageRefund_*) считаются отдельно и в график не входят;
 *   • кредит без доказанной связи остаётся на уровне аккаунта, фильтр по
 *     штрафам не превращает его в привязанный;
 *   • полей «долг» и «баланс» нет; null = неизвестно.
 */
import { caseList, type CreditRow, type PenaltyRow, type QueueRow, type SourceInfo } from "./ledger";

export const WORK = new Set(["FILED", "REFILED", "SUBMITTED", "PENDING", "SENT"]);
export const NOT_FILED = new Set(["NEW", "NEEDS"]);
export const DENIED = new Set(["DENIED", "REJECTED"]);
const KNOWN_STATUS = new Set([...WORK, ...NOT_FILED, ...DENIED, "SKIPPED", "CREDITED"]);
export const PAUSED_STORES = new Set(["amzcommerce"]); // приказ 08.10: AMZ Commerce на паузе

/** Семейство статуса по первому слову — ровно как _family в Python. */
export function statusFamily(status: string | null | undefined): string {
  const first = (status ?? "").trim().split(/[_\s;(]/, 1)[0].toUpperCase();
  return KNOWN_STATUS.has(first) ? first : "OTHER";
}

export interface ApprovalRow {
  store: string;
  caseId: string;
  amountCents: number;
  approvedOn: string;
  evidence: string;
}

export interface StoreLedger {
  penalties: PenaltyRow[];
  credits: CreditRow[];
  queue: QueueRow[];
  sources: SourceInfo[]; // [penalties, credits, queue]
}

export interface SummaryFilters {
  store?: string;
  carrier?: string;
  class?: string;
  status?: string;
  q?: string;
  case_id?: string;
}

export interface Warning {
  code: string;
  store: string | null;
  msg: string;
}

export interface CaseEntry {
  case_id: string;
  accrued_cents: number;
  exclusive_accrued_cents: number;
  shared: boolean;
  confirmed_credited_cents: number | null;
  evidence: string;
  transaction_count: number;
}

export interface TxEntry {
  store: string;
  transaction_id: string;
  posted_utc: string | null;
  date_et: string | null;
  order_id: string | null;
  amount_cents: number;
  carrier: string;
  class: string;
  status: string | null;
  status_family: string;
  case_ids: string[];
  credit_tx: string | null;
  evidence: string;
  confirmed_credited_cents: number | null;
}

export interface CreditEntry {
  store: string;
  transaction_id: string;
  posted_utc: string | null;
  date_et: string | null;
  amount_cents: number;
  kind: string | null;
  matched_order: string | null;
  matched_in: string | null;
  evidence: string;
}

export interface Totals {
  accrued_cents: number | null;
  accrued_tx_count: number | null;
  accrued_incomplete: boolean;
  credits_incomplete: boolean;
  in_work_cents: number | null;
  not_filed_cents: number | null;
  denied_cents: number | null;
  approved_cents: number | null;
  approved_not_credited_cents: number | null;
  approved_not_credited_max_cents: number | null;
  approved_not_credited_uncertain: boolean | null;
  confirmed_credited_cents: number | null;
  auto_refund_cents: number | null;
  auto_refund_count: number | null;
  unlinked_credit_cents: number | null;
}

export interface StoreSummary {
  totals: Totals;
  by_case: CaseEntry[];
  by_carrier: Array<{ name: string; accrued_cents: number }>;
  by_status: Array<{ name: string; accrued_cents: number }>;
  by_class: Array<{ name: string; accrued_cents: number }>;
  scope: { orders_in_both: number; orders_only_penalties: number; orders_only_queue: number; comparable: boolean };
  unassigned_case: { accrued_cents: number | null };
  transactions: TxEntry[];
  credits: CreditEntry[];
}

export interface CumulativePoint {
  date: string;
  received_cents: number;
  cumulative_cents: number;
}

export interface RecoverySummary {
  generated_at: string;
  sources: SourceInfo[];
  stores: Record<string, StoreSummary>;
  totals: Omit<Totals, "approved_not_credited_uncertain" | "accrued_incomplete" | "credits_incomplete"> & {
    approved_not_credited_uncertain: boolean | null;
    accrued_incomplete: boolean;
    credits_incomplete: boolean;
  };
  cumulative_chart: { points: CumulativePoint[]; undated_cents: number; complete: boolean };
  chart: Array<{ date: string; accrued_cents: number; confirmed_credited_cents: number; auto_refund_cents: number }>;
  warnings: Warning[];
  filters: SummaryFilters;
}

const dayOf = (r: { dateEt: string | null; postedUtc: string | null }) => (r.dateEt || r.postedUtc || "").slice(0, 10);

function dedup<T extends { transactionId: string }>(rows: T[], store: string, kind: string, warnings: Warning[]) {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    const tx = r.transactionId.trim();
    if (seen.has(tx)) {
      warnings.push({ code: "duplicate_tx", store, msg: `Повтор ${kind} transaction_id ${tx}` });
      continue;
    }
    seen.add(tx);
    out.push(r);
  }
  return out;
}

function sumOrNull(values: Array<number | null>): number | null {
  if (!values.length || values.some((v) => v == null)) return null;
  return (values as number[]).reduce((a, b) => a + b, 0);
}

const byName = (m: Map<string, number>) =>
  [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, accrued_cents]) => ({ name, accrued_cents }));

function isCanonicalDate(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

export function buildRecoverySummary(
  ledgers: Record<string, StoreLedger>,
  opts: {
    now?: Date;
    filters?: SummaryFilters;
    approvals?: { rows: ApprovalRow[]; source: SourceInfo } | null;
    pausedStores?: Set<string>;
  } = {}
): RecoverySummary {
  const now = opts.now ?? new Date();
  const paused = opts.pausedStores ?? PAUSED_STORES;
  const filters: SummaryFilters = {};
  for (const [k, v] of Object.entries(opts.filters ?? {})) if (v != null && String(v) !== "") (filters as Record<string, string>)[k] = String(v);
  const storesFound = Object.keys(ledgers).sort();
  if (filters.store && !storesFound.includes(filters.store)) throw new Error("unknown store");

  const warnings: Warning[] = [];
  const sources: SourceInfo[] = [];
  const stores: Record<string, StoreSummary> = {};
  const chart = new Map<string, { accrued_cents: number; confirmed_credited_cents: number; auto_refund_cents: number }>();
  const chartDay = (d: string) => {
    let e = chart.get(d);
    if (!e) chart.set(d, (e = { accrued_cents: 0, confirmed_credited_cents: 0, auto_refund_cents: 0 }));
    return e;
  };

  const approvalSrc: SourceInfo = opts.approvals?.source ?? {
    id: "approvals.csv",
    status: "missing",
    rows: 0,
    badRows: 0,
    mtimeUtc: null,
    ageHours: null,
    stale: null,
    error: "Источник отсутствует",
  };
  approvalSrc.optional = true;
  sources.push(approvalSrc);
  const approvalRows = opts.approvals?.rows ?? [];
  if (approvalSrc.status === "missing") {
    warnings.push({ code: "no_approvals_source", store: null, msg: "Нет структурированного источника одобрений" });
  }

  const selected = filters.store ? [filters.store] : storesFound;
  for (const store of selected) {
    const L = ledgers[store];
    const [ps, cs, qs] = L.sources.map((s) => ({ ...s }));
    sources.push(ps, cs, qs);
    for (const src of [ps, cs, qs]) {
      if (paused.has(store)) {
        src.paused = true;
        src.stale = false;
      }
      if (src.status === "missing" || src.status === "error") warnings.push({ code: "missing_source", store, msg: `${src.id}: ${src.error}` });
      if (src.badRows) warnings.push({ code: "bad_rows", store, msg: `${src.id}: ${src.badRows} некорректных строк` });
      if (src.stale) warnings.push({ code: "stale_source", store, msg: `${src.id}: источник устарел` });
    }
    let pens = dedup(L.penalties, store, "penalty", warnings);
    let creds = dedup(L.credits, store, "credit", warnings);
    const queue = L.queue;

    // Связи кредитов ищем по ПОЛНОМУ реестру до фильтров.
    const allPens = pens;
    const links = new Map<string, { pens: PenaltyRow[]; evidence: string }>();
    for (const c of creds) {
      const direct = allPens.filter((p) => p.creditTx === c.transactionId);
      const order = c.matchedOrder ? allPens.filter((p) => p.orderId === c.matchedOrder) : [];
      if (direct.length) links.set(c.transactionId, { pens: direct, evidence: "credit_tx" });
      else if (order.length === 1 && (c.matchedIn ?? "").toUpperCase() !== "AMBIGUOUS" && ps.status === "ok")
        links.set(c.transactionId, { pens: order, evidence: "matched_order" });
      else links.set(c.transactionId, { pens: [], evidence: "none" });
    }

    const penMatches = (p: PenaltyRow) => {
      if (filters.carrier && (p.carrier || "не указан") !== filters.carrier) return false;
      if (filters.class && (p.cls || "не указан") !== filters.class) return false;
      if (filters.status && statusFamily(p.statusRaw) !== filters.status.toUpperCase()) return false;
      if (filters.case_id && !caseList(p.caseIds).includes(filters.case_id)) return false;
      if (filters.q) {
        const hay = [p.caseIds ?? "", p.orderId ?? "", p.transactionId].join(" ").toLocaleLowerCase();
        if (!hay.includes(filters.q.toLocaleLowerCase())) return false;
      }
      return true;
    };
    pens = pens.filter(penMatches);
    const scoped = Object.keys(filters).some((k) => k !== "store");
    const selectedIds = new Set(pens.map((p) => p.transactionId));
    if (scoped) {
      creds = creds.filter((c) => {
        const l = links.get(c.transactionId)!;
        return l.pens.length > 0 && l.pens.every((p) => selectedIds.has(p.transactionId));
      });
    }
    const isAuto = (c: CreditRow) => (c.kind ?? "").startsWith("PostageRefund_") || c.matchedIn === "carrier_auto_refund";
    const confirmed = creds.filter((c) => !isAuto(c));
    const auto = creds.filter(isAuto);

    const caseMap = new Map<string, CaseEntry>();
    let unassigned = 0;
    const transactions: TxEntry[] = [];
    const carrierSums = new Map<string, number>();
    const statusSums = new Map<string, number>();
    const classSums = new Map<string, number>();
    const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
    for (const p of pens) {
      const amount = p.amountCents;
      const ids = caseList(p.caseIds);
      if (!ids.length) unassigned += amount;
      add(carrierSums, p.carrier || "не указан", amount);
      add(statusSums, statusFamily(p.statusRaw), amount);
      add(classSums, p.cls || "не указан", amount);
      transactions.push({
        store,
        transaction_id: p.transactionId,
        posted_utc: p.postedUtc,
        date_et: p.dateEt,
        order_id: p.orderId,
        amount_cents: amount,
        carrier: p.carrier || "не указан",
        class: p.cls || "не указан",
        status: p.statusRaw,
        status_family: statusFamily(p.statusRaw),
        case_ids: ids,
        credit_tx: p.creditTx,
        evidence: "none",
        confirmed_credited_cents: null,
      });
      const day = dayOf(p);
      if (day) chartDay(day).accrued_cents += amount;
      for (const cid of ids) {
        let e = caseMap.get(cid);
        if (!e) {
          e = { case_id: cid, accrued_cents: 0, exclusive_accrued_cents: 0, shared: false, confirmed_credited_cents: null, evidence: "none", transaction_count: 0 };
          caseMap.set(cid, e);
        }
        e.accrued_cents += amount;
        e.transaction_count += 1;
        if (ids.length === 1) e.exclusive_accrued_cents += amount;
        else e.shared = true;
      }
    }

    const creditRows: CreditEntry[] = [];
    const linkedConfirmed = new Set<string>();
    const autoIds = new Set(auto.map((c) => c.transactionId));
    for (const c of creds) {
      const auto_ = autoIds.has(c.transactionId);
      const { pens: linked, evidence } = links.get(c.transactionId)!;
      if (!auto_ && evidence !== "none") {
        linkedConfirmed.add(c.transactionId);
        const caseIds = new Set(linked.flatMap((p) => caseList(p.caseIds)));
        for (const cid of caseIds) {
          const e = caseMap.get(cid);
          if (!e) continue;
          e.confirmed_credited_cents = (e.confirmed_credited_cents ?? 0) + c.amountCents;
          e.evidence = evidence;
        }
        if (linked.length === 1) {
          for (const tx of transactions) {
            if (tx.transaction_id === linked[0].transactionId) {
              tx.evidence = evidence;
              tx.confirmed_credited_cents = (tx.confirmed_credited_cents ?? 0) + c.amountCents;
            }
          }
        }
      }
      creditRows.push({
        store,
        transaction_id: c.transactionId,
        posted_utc: c.postedUtc,
        date_et: c.dateEt,
        amount_cents: c.amountCents,
        kind: c.kind,
        matched_order: c.matchedOrder,
        matched_in: c.matchedIn,
        evidence,
      });
      const day = dayOf(c);
      if (day) chartDay(day)[auto_ ? "auto_refund_cents" : "confirmed_credited_cents"] += c.amountCents;
    }

    // Одобрения (sidecar approvals.csv) — как в Python; без источника = неизвестно.
    let storeApprovals = approvalRows.filter((a) => a.store === store);
    const approvalScopeSupported = !Object.keys(filters).some((k) => k !== "store" && k !== "case_id");
    if (filters.case_id) storeApprovals = storeApprovals.filter((a) => a.caseId === filters.case_id);
    let approved: number | null = null;
    let pending: number | null = null;
    let pendingMax: number | null = null;
    if (approvalSrc.status === "ok" && approvalScopeSupported) {
      approved = storeApprovals.reduce((s, a) => s + a.amountCents, 0);
      const budget = new Map<string, number>();
      for (const c of confirmed) {
        const { pens: linked } = links.get(c.transactionId)!;
        const ids = new Set(linked.flatMap((p) => caseList(p.caseIds)));
        if (ids.size === 1 && linked.every((p) => caseList(p.caseIds).length)) {
          const id = [...ids][0];
          budget.set(id, (budget.get(id) ?? 0) + c.amountCents);
        }
      }
      pending = cs.status === "ok" ? approved : null;
      for (const a of storeApprovals) {
        const settled = Math.min(a.amountCents, Math.max(0, budget.get(a.caseId) ?? 0));
        budget.set(a.caseId, (budget.get(a.caseId) ?? 0) - settled);
        if (pending != null) pending -= settled;
      }
      pendingMax = pending;
    }

    const penOk = ps.status === "ok" || ps.status === "partial";
    const crOk = (cs.status === "ok" || cs.status === "partial") && (!scoped || ps.status === "ok");
    const sumWhere = (pred: (fam: string) => boolean) =>
      penOk ? pens.filter((p) => pred(statusFamily(p.statusRaw))).reduce((s, p) => s + p.amountCents, 0) : null;
    const totals: Totals = {
      accrued_cents: penOk ? pens.reduce((s, p) => s + p.amountCents, 0) : null,
      accrued_tx_count: penOk ? pens.length : null,
      accrued_incomplete: ps.status !== "ok",
      credits_incomplete: cs.status !== "ok" || (scoped && ps.status !== "ok"),
      in_work_cents: sumWhere((f) => WORK.has(f)),
      not_filed_cents: sumWhere((f) => NOT_FILED.has(f)),
      denied_cents: sumWhere((f) => DENIED.has(f)),
      approved_cents: approved,
      approved_not_credited_cents: pending,
      approved_not_credited_max_cents: pendingMax,
      approved_not_credited_uncertain: pending != null ? pending !== pendingMax : null,
      confirmed_credited_cents: crOk ? confirmed.reduce((s, c) => s + c.amountCents, 0) : null,
      auto_refund_cents: crOk ? auto.reduce((s, c) => s + c.amountCents, 0) : null,
      auto_refund_count: crOk ? auto.length : null,
      unlinked_credit_cents: crOk
        ? confirmed.filter((c) => !linkedConfirmed.has(c.transactionId)).reduce((s, c) => s + c.amountCents, 0)
        : null,
    };

    const penOrders = new Set(pens.map((p) => p.orderId).filter(Boolean) as string[]);
    const queueOrders = new Set(queue.map((q) => q.orderId).filter(Boolean) as string[]);
    const both = [...penOrders].filter((o) => queueOrders.has(o)).length;
    const sameSets = penOrders.size === queueOrders.size && both === penOrders.size;
    const scope = {
      orders_in_both: both,
      orders_only_penalties: penOrders.size - both,
      orders_only_queue: queueOrders.size - both,
      comparable: ps.status === "ok" && qs.status === "ok" && sameSets,
    };
    if (!scope.comparable) warnings.push({ code: "scope_mismatch", store, msg: "Охват penalties и queue не сопоставим" });
    if ([...caseMap.values()].some((x) => x.shared))
      warnings.push({ code: "shared_cases", store, msg: "Некоторые транзакции присутствуют в нескольких кейсах" });

    stores[store] = {
      totals,
      by_case: [...caseMap.values()].sort((a, b) => b.accrued_cents - a.accrued_cents || (a.case_id < b.case_id ? -1 : a.case_id > b.case_id ? 1 : 0)),
      by_carrier: byName(carrierSums),
      by_status: byName(statusSums),
      by_class: byName(classSums),
      scope,
      unassigned_case: { accrued_cents: penOk ? unassigned : null },
      transactions,
      credits: creditRows,
    };
  }

  const sumKeys = [
    "accrued_cents",
    "accrued_tx_count",
    "in_work_cents",
    "not_filed_cents",
    "denied_cents",
    "approved_cents",
    "approved_not_credited_cents",
    "approved_not_credited_max_cents",
    "confirmed_credited_cents",
    "auto_refund_cents",
    "auto_refund_count",
    "unlinked_credit_cents",
  ] as const;
  const storeList = Object.values(stores);
  const total = {} as RecoverySummary["totals"];
  for (const k of sumKeys) (total as unknown as Record<string, number | null>)[k] = sumOrNull(storeList.map((s) => s.totals[k] as number | null));
  total.approved_not_credited_uncertain = storeList.length ? storeList.some((s) => s.totals.approved_not_credited_uncertain) : null;
  total.accrued_incomplete = storeList.some((s) => s.totals.accrued_incomplete) || !storeList.length;
  total.credits_incomplete = storeList.some((s) => s.totals.credits_incomplete) || !storeList.length;

  // Нарастающий итог подтверждённых кредитов по календарным дням.
  const daily = new Map<string, number>();
  let undated = 0;
  for (const [day, a] of chart) {
    const cents = a.confirmed_credited_cents;
    if (!cents) continue;
    if (!isCanonicalDate(day)) {
      undated += cents;
      continue;
    }
    daily.set(day, (daily.get(day) ?? 0) + cents);
  }
  const points: CumulativePoint[] = [];
  let running = 0;
  if (daily.size) {
    const days = [...daily.keys()].sort();
    const d = new Date(`${days[0]}T00:00:00Z`);
    const last = days[days.length - 1];
    for (;;) {
      const iso = d.toISOString().slice(0, 10);
      const received = daily.get(iso) ?? 0;
      running += received;
      points.push({ date: iso, received_cents: received, cumulative_cents: running });
      if (iso >= last) break;
      d.setUTCDate(d.getUTCDate() + 1);
    }
  }

  return {
    generated_at: now.toISOString(),
    sources,
    stores,
    totals: total,
    cumulative_chart: {
      points,
      undated_cents: undated,
      complete: total.confirmed_credited_cents != null && undated === 0 && running === total.confirmed_credited_cents,
    },
    chart: [...chart.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, p]) => ({ date, ...p })),
    warnings,
    filters,
  };
}
