/**
 * Данные вкладки «Возвраты» на /adjustments: деньги, конвейер, кейсы, сроки,
 * задания исполнителю и динамика по почасовым снимкам.
 */
import { prisma } from "@/lib/prisma";
import { buildRecoverySummary } from "./summary";
import { buildModel, captureSnapshot, currentMode } from "./sync";
import { effectiveState } from "./model";
import { PATTERN_LABEL, type Pattern } from "./grounds";
import { backlog } from "./engine";

export const PIPELINE = [
  { key: "CREDITED", label: "Вернули (подтверждено)", tone: "ok" },
  { key: "PROBABLE", label: "Вероятно вернули — ждём список заказов", tone: "ok-soft" },
  { key: "APPROVED", label: "Одобрено, ждём деньги", tone: "info" },
  { key: "IN_WORK", label: "В работе у Amazon", tone: "neutral" },
  { key: "DENIED", label: "Отказ → переподаём", tone: "danger" },
  { key: "NOT_FILED", label: "Ещё не подано", tone: "warn" },
  { key: "SKIPPED", label: "Отложено", tone: "muted" },
] as const;

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

function weekStart(day: string) {
  const d = new Date(`${day}T12:00:00Z`);
  const wd = (d.getUTCDay() + 6) % 7; // понедельник = 0
  d.setUTCDate(d.getUTCDate() - wd);
  return isoDay(d);
}

export async function buildDashboard(storeId = "store1", opts: { snapshot?: boolean } = {}) {
  const now = new Date();
  const today = isoDay(now);
  const m = await buildModel(storeId);
  const folder = storeId === "store1" ? "salutem" : storeId;
  const summary = buildRecoverySummary({ [folder]: { penalties: m.ledger.penalties, credits: m.ledger.credits, queue: m.ledger.queue, sources: m.ledger.sources } }, { now });
  const st = summary.stores[folder];
  const amount = new Map(m.penalties.map((p) => [p.transactionId, p]));

  // --- Конвейер по строкам ------------------------------------------------
  const pipe = new Map<string, { count: number; cents: number }>();
  const byPattern = new Map<Pattern, { count: number; cents: number; creditedCents: number; probableCents: number }>();
  for (const r of m.derived.rows) {
    const p = amount.get(r.transactionId)!;
    const cr = m.attribution.creditedByTx.get(r.transactionId);
    let s: string = effectiveState(r, p.amountCents, cr);
    if (s === "UNKNOWN") s = "IN_WORK";
    const e = pipe.get(s) ?? { count: 0, cents: 0 };
    e.count++;
    e.cents += p.amountCents;
    pipe.set(s, e);
    const b = byPattern.get(r.pattern) ?? { count: 0, cents: 0, creditedCents: 0, probableCents: 0 };
    b.count++;
    b.cents += p.amountCents;
    b.creditedCents += s === "CREDITED" ? (cr?.confirmed || p.amountCents) : 0;
    b.probableCents += cr?.probable ?? 0;
    byPattern.set(r.pattern, b);
  }
  const pipeline = PIPELINE.map((x) => ({ ...x, ...(pipe.get(x.key) ?? { count: 0, cents: 0 }) }));

  // --- Деньги --------------------------------------------------------------
  const confirmedAlloc = m.attribution.allocations.filter((a) => a.confidence === "CONFIRMED").reduce((s, a) => s + a.cents, 0);
  const probableAlloc = m.attribution.allocations.filter((a) => a.confidence === "PROBABLE").reduce((s, a) => s + a.cents, 0);
  const unlinked = m.attribution.unlinkedCredits.reduce((s, c) => s + c.amountCents, 0);
  const money = {
    accruedCents: st?.totals.accrued_cents ?? null,
    accruedCount: st?.totals.accrued_tx_count ?? null,
    receivedCents: st?.totals.confirmed_credited_cents ?? null, // все кредиты MiscAdjustment
    autoRefundCents: st?.totals.auto_refund_cents ?? null,
    autoRefundCount: st?.totals.auto_refund_count ?? null,
    linkedConfirmedCents: confirmedAlloc,
    linkedProbableCents: probableAlloc,
    unlinkedCents: unlinked,
    unlinkedCount: m.attribution.unlinkedCredits.length,
    recoveryPct: st?.totals.accrued_cents ? Math.round(((st.totals.confirmed_credited_cents ?? 0) / st.totals.accrued_cents) * 1000) / 10 : null,
    openCents: (pipe.get("IN_WORK")?.cents ?? 0) + (pipe.get("DENIED")?.cents ?? 0) + (pipe.get("NOT_FILED")?.cents ?? 0) + (pipe.get("APPROVED")?.cents ?? 0),
  };

  // --- Нарастающие линии: начислено и получено -----------------------------
  const daily = summary.chart;
  let acc = 0;
  let rec = 0;
  let auto = 0;
  const cumulative: Array<{ date: string; accruedCents: number; receivedCents: number; autoCents: number }> = [];
  if (daily.length) {
    const byDay = new Map(daily.map((d) => [d.date, d]));
    const d = new Date(`${daily[0].date}T12:00:00Z`);
    const last = today > daily[daily.length - 1].date ? today : daily[daily.length - 1].date;
    for (;;) {
      const iso = isoDay(d);
      const x = byDay.get(iso);
      if (x) {
        acc += x.accrued_cents;
        rec += x.confirmed_credited_cents;
        auto += x.auto_refund_cents;
      }
      cumulative.push({ date: iso, accruedCents: acc, receivedCents: rec, autoCents: auto });
      if (iso >= last) break;
      d.setUTCDate(d.getUTCDate() + 1);
    }
  }

  // --- По неделям: подано кейсов, пришло денег, начислено штрафов ----------
  const weeks = new Map<string, { filedCases: number; receivedCents: number; accruedCents: number }>();
  const wk = (day: string) => {
    const k = weekStart(day);
    let e = weeks.get(k);
    if (!e) weeks.set(k, (e = { filedCases: 0, receivedCents: 0, accruedCents: 0 }));
    return e;
  };
  for (const c of m.derived.cases) if (c.filedAt && !c.filedAtEstimated) wk(c.filedAt).filedCases++;
  for (const d of daily) {
    wk(d.date).receivedCents += d.confirmed_credited_cents;
    wk(d.date).accruedCents += d.accrued_cents;
  }
  const weekly = [...weeks.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([week, v]) => ({ week, ...v })).slice(-16);

  // --- Кейсы и сроки ---------------------------------------------------------
  const dbCases = await prisma.adjustmentCase.findMany({ where: { storeId }, orderBy: [{ nextActionAt: "asc" }] });
  const caseCounts: Record<string, number> = {};
  for (const c of dbCases) caseCounts[c.status] = (caseCounts[c.status] ?? 0) + 1;
  const actionable = dbCases.filter((c) => c.nextActionAt && c.status !== "SUPERSEDED");
  const overdue = actionable.filter((c) => isoDay(c.nextActionAt!) < today);
  const dueToday = actionable.filter((c) => isoDay(c.nextActionAt!) === today);
  const urgent = actionable.slice(0, 14).map((c) => ({
    caseId: c.caseId,
    status: c.status,
    pattern: c.pattern ? PATTERN_LABEL[c.pattern as Pattern] ?? c.pattern : null,
    nextActionType: c.nextActionType,
    nextActionAt: c.nextActionAt?.toISOString() ?? null,
    filedAt: c.filedAt?.toISOString() ?? null,
    lastAmazonReplyAt: c.lastAmazonReplyAt?.toISOString() ?? null,
    claimedCents: c.claimedCents,
    creditedCents: c.creditedCents,
    probableCents: c.probableCents,
    lineCount: c.lineCount,
    attemptNo: c.attemptNo,
    estimated: Boolean(c.notes?.includes("оценена")),
  }));

  // --- Задания исполнителю ------------------------------------------------
  const jobs = await prisma.adjustmentJob.findMany({ where: { storeId }, orderBy: [{ createdAt: "desc" }], take: 400 });
  const jobCounts: Record<string, number> = {};
  for (const j of jobs) jobCounts[j.status] = (jobCounts[j.status] ?? 0) + 1;
  const doneByDay = new Map<string, number>();
  for (const j of jobs) if (j.status === "DONE" && j.completedAt) doneByDay.set(isoDay(j.completedAt), (doneByDay.get(isoDay(j.completedAt)) ?? 0) + 1);
  const days14: Array<{ date: string; done: number; created: number }> = [];
  for (let i = 13; i >= 0; i--) {
    const d = isoDay(new Date(now.getTime() - i * 86400_000));
    days14.push({ date: d, done: doneByDay.get(d) ?? 0, created: jobs.filter((j) => isoDay(j.createdAt) === d).length });
  }
  const jobList = jobs
    .filter((j) => j.status !== "CANCELLED")
    .sort((a, b) => (a.status === b.status ? a.priority - b.priority : a.status === "READY" ? -1 : b.status === "READY" ? 1 : 0))
    .slice(0, 40)
    .map((j) => ({
      id: j.id,
      type: j.type,
      status: j.status,
      mode: j.mode,
      caseId: j.caseId,
      parentCaseId: j.parentCaseId,
      resultCaseId: j.resultCaseId,
      orders: (JSON.parse(j.orderIds) as string[]).length,
      amountCents: j.amountCents,
      priority: j.priority,
      ground: j.groundKey,
      reason: j.resultNote,
      createdAt: j.createdAt.toISOString(),
      completedAt: j.completedAt?.toISOString() ?? null,
    }));
  const mode = await currentMode(storeId);
  const work = backlog({ storeId, penalties: m.penalties, derived: m.derived, attribution: m.attribution, now, busyTransactions: new Set(), busyCases: new Set() });

  // --- Снимок и история ------------------------------------------------------
  const metrics = {
    accruedCents: money.accruedCents,
    receivedCents: money.receivedCents,
    autoRefundCents: money.autoRefundCents,
    unlinkedCents: money.unlinkedCents,
    probableCents: money.linkedProbableCents,
    pipeline: Object.fromEntries(pipeline.map((p) => [p.key, { count: p.count, cents: p.cents }])),
    cases: caseCounts,
    overdue: overdue.length,
    jobsDone: jobCounts.DONE ?? 0,
    jobsReady: jobCounts.READY ?? 0,
  };
  if (opts.snapshot) await captureSnapshot(storeId, metrics, now);
  const snaps = await prisma.adjustmentKpiSnapshot.findMany({ where: { storeId, capturedAt: { gte: new Date(now.getTime() - 45 * 86400_000) } }, orderBy: { capturedAt: "asc" } });
  const lastPerDay = new Map<string, (typeof metrics)>();
  for (const s of snaps) lastPerDay.set(isoDay(s.capturedAt), JSON.parse(s.metrics));
  const history = [...lastPerDay.entries()].map(([date, x]) => ({
    date,
    receivedCents: x.receivedCents ?? null,
    inWorkCents: x.pipeline?.IN_WORK?.cents ?? 0,
    deniedCents: x.pipeline?.DENIED?.cents ?? 0,
    notFiledCents: x.pipeline?.NOT_FILED?.cents ?? 0,
    creditedCount: (x.pipeline?.CREDITED?.count ?? 0) + (x.pipeline?.PROBABLE?.count ?? 0),
    jobsDone: x.jobsDone ?? 0,
  }));

  return {
    generatedAt: now.toISOString(),
    storeId,
    freshness: { receivedAt: m.ledger.receivedAt?.toISOString() ?? null, sources: m.ledger.sources },
    money,
    pipeline,
    byPattern: [...byPattern.entries()].map(([k, v]) => ({ pattern: k, label: PATTERN_LABEL[k], ...v })).sort((a, b) => b.cents - a.cents),
    cumulative,
    weekly,
    cases: { counts: caseCounts, total: dbCases.length, overdue: overdue.length, dueToday: dueToday.length, urgent },
    jobs: { counts: jobCounts, mode, last14: days14, list: jobList, backlog: work },
    history,
    warnings: summary.warnings.filter((w) => !["no_approvals_source", "shared_cases", "scope_mismatch"].includes(w.code)),
  };
}

export type RecoveryDashboard = Awaited<ReturnType<typeof buildDashboard>>;
