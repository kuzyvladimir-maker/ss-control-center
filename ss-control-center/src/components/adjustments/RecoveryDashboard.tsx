"use client";

/**
 * «Возврат штрафов» — главная панель модуля /adjustments.
 *
 * Перенос дашборда «Возвраты Amazon» Джеки (127.0.0.1:8797) плюс прогресс
 * работы: конвейер строк, кейсы и сроки, задания исполнителю, динамика.
 * Данные: GET /api/adjustments/recovery; реестр приходит с сервера раз в час,
 * страница сама перечитывает данные каждые 5 минут.
 *
 * Цвета графика проверены валидатором палитры (dataviz): синий «начислено»
 * #2F6FB5 и зелёный «вернули» #168A5B различимы при всех типах цветового
 * зрения; у каждой линии есть подпись на конце, текст — токенами текста.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, Send } from "lucide-react";
import { HeroGreenCard, Panel, PanelBody, PanelHeader } from "@/components/kit";
import type { RecoveryDashboard as Data } from "@/lib/adjustments/recovery/dashboard";

const C_ACCRUED = "#2F6FB5";
const C_RECEIVED = "#168A5B";

const PIPE_COLOR: Record<string, string> = {
  CREDITED: "#168A5B",
  PROBABLE: "#7CC4A2",
  APPROVED: "#2F6FB5",
  IN_WORK: "#8A8F8A",
  NOT_FILED: "#C9A227",
  DENIED: "#B23A3A",
  SKIPPED: "#CFD2CE",
};
const PIPE_ORDER = ["CREDITED", "PROBABLE", "APPROVED", "IN_WORK", "NOT_FILED", "DENIED", "SKIPPED"];

const usd = (c: number | null | undefined, digits = 2) =>
  c == null ? "—" : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const usd0 = (c: number | null | undefined) => usd(c, 0);
const ruDate = (iso: string | null | undefined) => (iso ? new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso).toLocaleDateString("ru-RU", { day: "numeric", month: "short" }) : "—");
const ago = (iso: string | null | undefined) => {
  if (!iso) return "нет данных";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "только что";
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} ч назад` : `${Math.round(h / 24)} дн назад`;
};

const CASE_LABEL: Record<string, string> = {
  AWAITING: "Ждём ответа",
  ESCALATED: "Эскалирован",
  NEEDS_REPLY: "Нужен наш ответ",
  APPROVED: "Одобрен, ждём деньги",
  DENIED: "Отказ",
  AUTO_CLOSED: "Закрыт без ответа",
  CREDITED: "Деньги пришли",
  PARTIAL: "Частично оплачен",
  SUPERSEDED: "Переподан",
};
const ACTION_LABEL: Record<string, string> = {
  REFILE: "Переподать",
  FOLLOW_UP: "Напомнить",
  VERIFY_CREDIT: "Проверить кредит",
  REPLY: "Ответить",
  REVIEW: "Разобрать ответ",
};
const JOB_LABEL: Record<string, string> = {
  FILE_NEW: "Новый кейс",
  REFILE: "Переподача",
  FOLLOW_UP: "Напоминание",
  REPLY: "Ответ в кейсе",
  HARVEST_AUDIT: "Снять замер",
  VERIFY_PAYMENTS: "Сверить Payments",
  ASK_ORDER_LIST: "Запросить список заказов",
};
const JOB_STATUS: Record<string, string> = {
  READY: "ждёт",
  CLAIMED: "у исполнителя",
  DONE: "сделано",
  BLOCKED: "блок",
  UNKNOWN_RESULT: "проверить",
  REVIEW: "проверка формы",
  CANCELLED: "отменено",
};

function useRecovery() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch("/api/adjustments/recovery", { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setData(j);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 5 * 60_000);
    return () => clearInterval(t);
  }, [load]);
  return { data, error, loading, reload: load };
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(800);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver((e) => setW(Math.max(300, Math.round(e[0].contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

// ---------------------------------------------------------------------------
// Нарастающий итог: начислено vs вернули
// ---------------------------------------------------------------------------

function CumulativeChart({ points }: { points: Data["cumulative"] }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 260;
  const L = W < 560 ? 52 : 64;
  const R = W < 560 ? 70 : 96;
  const T = 16;
  const B = 30;
  const pw = W - L - R;
  const ph = H - T - B;
  const max = Math.max(1, ...points.map((p) => Math.max(p.accruedCents, p.receivedCents)));
  const nice = (() => {
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    return step;
  })();
  const top = Math.ceil(max / nice) * nice;
  const x = (i: number) => L + (points.length <= 1 ? pw / 2 : (i * pw) / (points.length - 1));
  const y = (v: number) => T + ph * (1 - v / top);
  const path = (k: "accruedCents" | "receivedCents") => points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join(" ");
  const gap =
    points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.accruedCents).toFixed(1)}`).join(" ") +
    " " +
    [...points].reverse().map((p, j) => `L${x(points.length - 1 - j).toFixed(1)},${y(p.receivedCents).toFixed(1)}`).join(" ") +
    " Z";
  // Подписи месяцев: первое число каждого месяца.
  const months = points.map((p, i) => ({ p, i })).filter(({ p }) => p.date.endsWith("-01"));
  const last = points.at(-1);
  const h = hover != null ? points[hover] : null;
  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
    const px = ((e.clientX - box.left) * W) / box.width;
    setHover(Math.max(0, Math.min(points.length - 1, Math.round(((px - L) * (points.length - 1)) / pw))));
  };
  if (!points.length) return <div className="py-10 text-center text-[12.5px] text-ink-3">Нет данных реестра</div>;
  const labelGap = Math.abs(y(last!.accruedCents) - y(last!.receivedCents)) < 16;
  return (
    <div ref={ref} className="relative w-full">
      <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label="Нарастающий итог: начислено штрафов и возвращено кредитами">
        {[0, 1, 2, 3, 4].map((k) => {
          const v = (top / 4) * k;
          return (
            <g key={k}>
              <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--rule)" />
              <text x={L - 8} y={y(v) + 3.5} textAnchor="end" className="fill-[var(--ink-3)] text-[10.5px] tabular">
                {usd0(v)}
              </text>
            </g>
          );
        })}
        {months.map(({ p, i }) => (
          <text key={p.date} x={x(i)} y={H - 10} textAnchor="middle" className="fill-[var(--ink-3)] text-[10.5px]">
            {new Date(`${p.date}T12:00:00Z`).toLocaleDateString("ru-RU", { month: "short" })}
          </text>
        ))}
        <path d={gap} fill={C_ACCRUED} opacity={0.07} />
        <path d={path("accruedCents")} fill="none" stroke={C_ACCRUED} strokeWidth={2} strokeLinejoin="round" />
        <path d={path("receivedCents")} fill="none" stroke={C_RECEIVED} strokeWidth={2} strokeLinejoin="round" />
        {last && (
          <>
            <circle cx={x(points.length - 1)} cy={y(last.accruedCents)} r={4} fill={C_ACCRUED} stroke="var(--surface)" strokeWidth={2} />
            <circle cx={x(points.length - 1)} cy={y(last.receivedCents)} r={4} fill={C_RECEIVED} stroke="var(--surface)" strokeWidth={2} />
            <text x={x(points.length - 1) + 8} y={y(last.accruedCents) + (labelGap ? -6 : 4)} className="fill-[var(--ink)] text-[11px] font-semibold tabular">
              {usd0(last.accruedCents)}
            </text>
            <text x={x(points.length - 1) + 8} y={y(last.accruedCents) + (labelGap ? 6 : 16)} className="fill-[var(--ink-3)] text-[10px]">
              начислено
            </text>
            <text x={x(points.length - 1) + 8} y={y(last.receivedCents) + (labelGap ? 22 : 4)} className="fill-[var(--ink)] text-[11px] font-semibold tabular">
              {usd0(last.receivedCents)}
            </text>
            <text x={x(points.length - 1) + 8} y={y(last.receivedCents) + (labelGap ? 34 : 16)} className="fill-[var(--ink-3)] text-[10px]">
              вернули
            </text>
          </>
        )}
        {h && hover != null && (
          <g pointerEvents="none">
            <line x1={x(hover)} x2={x(hover)} y1={T} y2={T + ph} stroke="var(--ink-4)" strokeDasharray="3 3" />
            <circle cx={x(hover)} cy={y(h.accruedCents)} r={4.5} fill={C_ACCRUED} stroke="var(--surface)" strokeWidth={2} />
            <circle cx={x(hover)} cy={y(h.receivedCents)} r={4.5} fill={C_RECEIVED} stroke="var(--surface)" strokeWidth={2} />
          </g>
        )}
        <rect x={L} y={T} width={pw} height={ph} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
      </svg>
      {h && hover != null && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-[190px] rounded-md border border-rule bg-surface px-3 py-2 text-[12px] shadow-sm"
          style={{ left: Math.min(Math.max(8, x(hover) - 95), W - 200) }}
        >
          <div className="mb-1 font-semibold text-ink">{ruDate(h.date)}</div>
          <Row color={C_ACCRUED} label="Начислено" value={usd(h.accruedCents)} />
          <Row color={C_RECEIVED} label="Вернули" value={usd(h.receivedCents)} />
          <div className="mt-1 border-t border-rule pt-1 text-ink-3">
            Возврат: <span className="tabular text-ink">{h.accruedCents ? ((h.receivedCents / h.accruedCents) * 100).toFixed(1) : "0"}%</span>
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="flex items-center gap-1.5 text-ink-2">
        <span className="inline-block h-2 w-2 rounded-full" style={{ background: color }} />
        {label}
      </span>
      <span className="tabular text-ink">{value}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Конвейер строк
// ---------------------------------------------------------------------------

function Pipeline({ pipeline }: { pipeline: Data["pipeline"] }) {
  const items = PIPE_ORDER.map((k) => pipeline.find((p) => p.key === k)!).filter((p) => p && p.count > 0);
  const total = items.reduce((s, p) => s + p.cents, 0) || 1;
  const [hover, setHover] = useState<string | null>(null);
  return (
    <div>
      <div className="flex h-4 w-full gap-[2px] overflow-hidden rounded-[4px]" role="img" aria-label="Распределение суммы штрафов по этапам">
        {items.map((p) => (
          <div
            key={p.key}
            title={`${p.label}: ${usd(p.cents)} · ${p.count} шт.`}
            onPointerEnter={() => setHover(p.key)}
            onPointerLeave={() => setHover(null)}
            className="h-full transition-opacity"
            style={{
              width: `${(p.cents / total) * 100}%`,
              minWidth: 3,
              background: PIPE_COLOR[p.key],
              opacity: hover && hover !== p.key ? 0.35 : 1,
              backgroundImage: p.key === "PROBABLE" ? "repeating-linear-gradient(45deg, rgba(255,255,255,.45) 0 2px, transparent 2px 6px)" : undefined,
            }}
          />
        ))}
      </div>
      <div className="mt-3 grid grid-cols-1 gap-y-1 sm:grid-cols-2 xl:grid-cols-1">
        {items.map((p) => (
          <div
            key={p.key}
            onPointerEnter={() => setHover(p.key)}
            onPointerLeave={() => setHover(null)}
            className={`flex items-center justify-between gap-3 rounded px-1.5 py-1 text-[12.5px] ${hover === p.key ? "bg-surface-tint" : ""}`}
          >
            <span className="flex min-w-0 items-center gap-2 text-ink-2">
              <span
                className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]"
                style={{ background: PIPE_COLOR[p.key], backgroundImage: p.key === "PROBABLE" ? "repeating-linear-gradient(45deg, rgba(255,255,255,.5) 0 1px, transparent 1px 3px)" : undefined }}
              />
              <span className="truncate">{p.label}</span>
            </span>
            <span className="shrink-0 tabular text-ink">
              {usd0(p.cents)} <span className="text-ink-3">· {p.count}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Столбики: работа по дням / по неделям
// ---------------------------------------------------------------------------

function Bars({ data, color, format, label }: { data: Array<{ key: string; label: string; value: number }>; color: string; format: (v: number) => string; label: string }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 120;
  const T = 14;
  const B = 20;
  const max = Math.max(1, ...data.map((d) => d.value));
  const bw = W / Math.max(1, data.length);
  const barW = Math.max(4, Math.min(22, bw - 4));
  const every = Math.ceil(data.length / (W < 500 ? 5 : 8));
  return (
    <div ref={ref} className="relative w-full">
      <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label={label}>
        <line x1={0} x2={W} y1={H - B} y2={H - B} stroke="var(--rule-strong)" />
        {data.map((d, i) => {
          const h = ((H - T - B) * d.value) / max;
          const cx = i * bw + bw / 2;
          return (
            <g key={d.key} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
              <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
              {d.value > 0 && <rect x={cx - barW / 2} y={H - B - h} width={barW} height={h} rx={3} fill={color} opacity={hover == null || hover === i ? 1 : 0.4} />}
              {i % every === 0 && (
                <text x={Math.min(Math.max(cx, 22), W - 22)} y={H - 5} textAnchor="middle" className="fill-[var(--ink-3)] text-[10px]">
                  {d.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {hover != null && (
        <div className="pointer-events-none absolute -top-1 z-10 rounded-md border border-rule bg-surface px-2.5 py-1.5 text-[11.5px] shadow-sm" style={{ left: Math.min(Math.max(0, hover * bw - 40), W - 140) }}>
          <span className="text-ink-3">{data[hover].label}: </span>
          <span className="tabular font-semibold text-ink">{format(data[hover].value)}</span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Панель целиком
// ---------------------------------------------------------------------------

function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "danger" | "warn" | "ok" }) {
  const color = tone === "danger" ? "var(--danger)" : tone === "warn" ? "var(--warn)" : tone === "ok" ? "var(--green)" : "var(--ink)";
  return (
    <div className="rounded-lg border border-rule bg-surface p-3.5">
      <div className="text-[10.5px] font-mono uppercase tracking-[0.12em] text-ink-3">{label}</div>
      <div className="mt-1.5 text-[22px] font-semibold leading-none tabular" style={{ color }}>
        {value}
      </div>
      {sub && <div className="mt-1.5 text-[11.5px] leading-snug text-ink-3">{sub}</div>}
    </div>
  );
}

export default function RecoveryDashboard() {
  const { data: d, error, loading, reload } = useRecovery();
  const [showJobs, setShowJobs] = useState(false);

  const week = useMemo(() => {
    if (!d?.cumulative.length) return null;
    const last = d.cumulative.at(-1)!;
    const prev = d.cumulative[Math.max(0, d.cumulative.length - 8)];
    return { received: last.receivedCents - prev.receivedCents, accrued: last.accruedCents - prev.accruedCents };
  }, [d]);

  if (!d) {
    return (
      <Panel>
        <PanelBody className="flex items-center gap-2 text-[12.5px] text-ink-3">
          {error ? <AlertTriangle size={14} className="text-danger" /> : <Loader2 size={14} className="animate-spin" />}
          {error ? `Возврат штрафов: ${error}` : "Загружаю возврат штрафов…"}
        </PanelBody>
      </Panel>
    );
  }

  const m = d.money;
  const pipe = Object.fromEntries(d.pipeline.map((p) => [p.key, p]));
  const stale = d.freshness.sources.filter((s) => s.stale || s.status === "missing" || s.status === "error");
  const pct = m.recoveryPct ?? 0;
  const today = d.generatedAt.slice(0, 10);
  const doneToday = d.jobs.last14.find((x) => x.date === today)?.done ?? 0;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[17px] font-semibold text-ink">Возврат штрафов Buy Shipping</h2>
          <div className="text-[12px] text-ink-3">
            Salutem · реестр обновлён {ago(d.freshness.receivedAt)} · деньги — только кредиты в Payments
          </div>
        </div>
        <button
          type="button"
          onClick={reload}
          className="inline-flex items-center gap-1.5 rounded-md border border-rule bg-surface px-2.5 py-1.5 text-[12px] text-ink-2 hover:bg-surface-tint"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          Обновить
        </button>
      </div>

      {stale.length > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-tint px-3.5 py-2.5 text-[12.5px] text-warn-strong">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          Источники устарели или недоступны: {stale.map((s) => s.id).join(", ")}. Суммы могут быть неполными.
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <HeroGreenCard className="lg:col-span-5">
          <div className="text-[11px] font-mono uppercase tracking-[0.14em] opacity-80">Вернули в Payments</div>
          <div className="mt-2 text-[40px] font-semibold leading-none tabular">{usd(m.receivedCents)}</div>
          <div className="mt-2 text-[13px] opacity-90">
            {pct}% от начисленных {usd(m.accruedCents)} · {m.accruedCount ?? "—"} штрафов
          </div>
          <div className="mt-4 h-2 w-full overflow-hidden rounded-full" style={{ background: "rgba(240,232,208,0.18)" }}>
            <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: "var(--green-cream)" }} />
          </div>
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[12px] opacity-85">
            {week && <span>за 7 дней: +{usd(week.received)} вернули, +{usd(week.accrued)} новых штрафов</span>}
            <span>авто-возвраты перевозчика отдельно: {usd(m.autoRefundCents)}</span>
          </div>
        </HeroGreenCard>
        <div className="grid grid-cols-2 gap-3 lg:col-span-7">
          <Stat label="Осталось отбить" value={usd0(m.openCents)} sub="в работе, отказы, не подано и одобрено без денег" />
          <Stat label="Отказ → переподаём" value={usd0(pipe.DENIED?.cents)} tone={pipe.DENIED?.count ? "danger" : undefined} sub={`${pipe.DENIED?.count ?? 0} строк, каждую подаём заново с новым доводом`} />
          <Stat
            label="Вероятно оплачено"
            value={usd0(m.linkedProbableCents)}
            tone="ok"
            sub={`пакеты кредитов без номера заказа; просим у Amazon список. Без привязки: ${usd(m.unlinkedCents)} (${m.unlinkedCount})`}
          />
          <Stat
            label="Работа сегодня"
            value={
              <span className="flex items-baseline gap-1.5">
                {doneToday}
                <span className="text-[13px] font-normal text-ink-3">сделано · {d.jobs.counts.READY ?? 0} ждут</span>
              </span>
            }
            sub={
              <span className="inline-flex items-center gap-1">
                {d.jobs.mode === "LIVE" ? <Send size={11} /> : <Clock size={11} />}
                {d.jobs.mode === "LIVE" ? "подача в боевом режиме" : "первые подачи — с остановкой перед отправкой"}
              </span>
            }
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel className="xl:col-span-8">
          <PanelHeader
            title="Начислено и возвращено, нарастающим итогом"
            right={
              <div className="hidden items-center gap-3 sm:flex text-[11.5px] text-ink-2">
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-[2px] w-4" style={{ background: C_ACCRUED }} /> Начислено штрафов
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-[2px] w-4" style={{ background: C_RECEIVED }} /> Вернули кредитами
                </span>
              </div>
            }
          />
          <PanelBody>
            <CumulativeChart points={d.cumulative} />
            <div className="mt-1 text-[11px] text-ink-3">Затенено — разница, которую ещё предстоит вернуть. Наведите на график, чтобы увидеть суммы на дату.</div>
          </PanelBody>
        </Panel>
        <Panel className="xl:col-span-4">
          <PanelHeader title="Где сейчас деньги" right={<span className="text-[11.5px] text-ink-3">по строкам штрафов</span>} />
          <PanelBody>
            <Pipeline pipeline={d.pipeline} />
          </PanelBody>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel className="xl:col-span-7">
          <PanelHeader
            title="Кейсы и сроки"
            count={`${d.cases.total - (d.cases.counts.SUPERSEDED ?? 0)} кейсов`}
            right={
              <div className="flex gap-1.5 text-[11.5px]">
                <span className={`rounded px-1.5 py-0.5 ${d.cases.overdue ? "bg-danger-tint text-danger" : "bg-surface-tint text-ink-3"}`}>просрочено {d.cases.overdue}</span>
                <span className="rounded bg-warn-tint px-1.5 py-0.5 text-warn-strong">сегодня {d.cases.dueToday}</span>
              </div>
            }
          />
          <PanelBody className="space-y-3">
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
              {(["AWAITING", "ESCALATED", "APPROVED", "DENIED", "AUTO_CLOSED", "CREDITED"] as const).map((k) => (
                <div key={k} className="rounded-md bg-surface-tint px-2.5 py-2">
                  <div className="text-[18px] font-semibold leading-none tabular text-ink">{(d.cases.counts[k] ?? 0) + (k === "CREDITED" ? d.cases.counts.PARTIAL ?? 0 : 0)}</div>
                  <div className="mt-1 text-[10.5px] leading-tight text-ink-3">{CASE_LABEL[k]}</div>
                </div>
              ))}
            </div>
            <table className="w-full table-fixed text-[12px]">
              <thead>
                <tr className="border-b border-rule text-left text-[10.5px] uppercase tracking-wider text-ink-3">
                  <th className="w-[34%] py-1.5 font-medium">Кейс</th>
                  <th className="w-[22%] font-medium">Что дальше</th>
                  <th className="w-[24%] font-medium">Когда</th>
                  <th className="w-[20%] text-right font-medium">Открыто</th>
                </tr>
              </thead>
              <tbody>
                {d.cases.urgent.map((c) => {
                  const late = c.nextActionAt && c.nextActionAt.slice(0, 10) < today;
                  const open = Math.max(0, c.claimedCents - c.creditedCents - c.probableCents);
                  return (
                    <tr key={c.caseId} className="border-b border-rule/60 align-top last:border-0">
                      <td className="py-1.5">
                        <div className="font-mono text-[11.5px] text-ink">
                          {c.caseId}
                          {c.attemptNo > 1 && <span className="ml-1 text-ink-3">·{c.attemptNo}</span>}
                        </div>
                        <div className="truncate text-[11px] text-ink-3">{CASE_LABEL[c.status] ?? c.status}</div>
                      </td>
                      <td className="py-1.5 text-ink">{ACTION_LABEL[c.nextActionType ?? ""] ?? c.nextActionType}</td>
                      <td className={`py-1.5 ${late ? "text-danger" : "text-ink-2"}`}>
                        {ruDate(c.nextActionAt)}
                        {late && <div className="text-[11px]">просрочено</div>}
                      </td>
                      <td className="py-1.5 text-right tabular text-ink">
                        {usd(open)}
                        <div className="text-[11px] text-ink-3">{c.lineCount} стр.</div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </PanelBody>
        </Panel>
        <Panel className="xl:col-span-5">
          <PanelHeader title="Динамика работы" />
          <PanelBody className="space-y-4">
            <div>
              <div className="mb-1 text-[12px] text-ink-2">Выполнено заданий за 14 дней</div>
              <div className="mb-2 text-[11.5px] text-ink-3">
                Решатель видит ещё {d.jobs.backlog.newCases} новых кейсов ({usd0(d.jobs.backlog.newCasesCents)}) и {d.jobs.backlog.followUps} напоминаний; выдаёт до 8 кейсов и 15 напоминаний в день.
              </div>
              {d.jobs.last14.every((x) => x.done === 0) ? (
                <div className="flex h-[120px] items-center justify-center rounded-md bg-surface-tint px-4 text-center text-[12px] text-ink-3">
                  Выполненных заданий пока нет: первые {d.jobs.counts.READY ?? 0} ждут исполнителя на VPS Salutem
                </div>
              ) : (
              <Bars
                label="Выполненные задания по дням"
                color={C_RECEIVED}
                format={(v) => `${v} шт.`}
                data={d.jobs.last14.map((x) => ({ key: x.date, label: ruDate(x.date), value: x.done }))}
              />
              )}
            </div>
            <div>
              <div className="mb-1 text-[12px] text-ink-2">Пришло кредитов по неделям</div>
              <Bars label="Кредиты по неделям" color={C_RECEIVED} format={(v) => usd(v)} data={d.weekly.map((w) => ({ key: w.week, label: ruDate(w.week), value: w.receivedCents }))} />
            </div>
            <div>
              <div className="mb-1 text-[12px] text-ink-2">Подано кейсов по неделям</div>
              <Bars label="Поданные кейсы по неделям" color={C_ACCRUED} format={(v) => `${v} кейсов`} data={d.weekly.map((w) => ({ key: w.week, label: ruDate(w.week), value: w.filedCases }))} />
            </div>
          </PanelBody>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <Panel className="xl:col-span-7">
          <PanelHeader title="По классам штрафов" />
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-[12px]">
              <thead>
                <tr className="border-b border-rule text-left text-[10.5px] uppercase tracking-wider text-ink-3">
                  <th className="px-4 py-2 font-medium">Класс</th>
                  <th className="text-right font-medium">Строк</th>
                  <th className="text-right font-medium">Начислено</th>
                  <th className="text-right font-medium">Вернули</th>
                  <th className="w-[28%] px-4 font-medium">Доля возврата</th>
                </tr>
              </thead>
              <tbody>
                {d.byPattern.map((p) => {
                  const share = p.cents ? ((p.creditedCents + p.probableCents) / p.cents) * 100 : 0;
                  return (
                    <tr key={p.pattern} className="border-b border-rule/60 last:border-0">
                      <td className="px-4 py-1.5 text-ink">{p.label}</td>
                      <td className="text-right tabular text-ink-2">{p.count}</td>
                      <td className="text-right tabular text-ink">{usd0(p.cents)}</td>
                      <td className="text-right tabular text-ink">{usd0(p.creditedCents + p.probableCents)}</td>
                      <td className="px-4">
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-bg-elev">
                            <div className="h-full rounded-full" style={{ width: `${Math.min(100, share)}%`, background: C_RECEIVED }} />
                          </div>
                          <span className="w-9 text-right tabular text-ink-3">{share.toFixed(0)}%</span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
        <Panel className="xl:col-span-5">
          <PanelHeader
            title="Задания исполнителю на VPS Salutem"
            right={
              <button type="button" onClick={() => setShowJobs((v) => !v)} className="text-[11.5px] text-green-mid hover:underline">
                {showJobs ? "свернуть" : `все (${d.jobs.list.length})`}
              </button>
            }
          />
          <div className="divide-y divide-rule/60">
            {(showJobs ? d.jobs.list : d.jobs.list.slice(0, 7)).map((j) => (
              <div key={j.id} className="flex items-start justify-between gap-3 px-4 py-2 text-[12px]">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-ink">
                    {j.status === "DONE" ? <CheckCircle2 size={12} className="text-green" /> : j.status === "BLOCKED" || j.status === "UNKNOWN_RESULT" ? <AlertTriangle size={12} className="text-warn" /> : <Clock size={12} className="text-ink-3" />}
                    <span className="font-medium">{JOB_LABEL[j.type] ?? j.type}</span>
                    <span className="text-ink-3">· {JOB_STATUS[j.status] ?? j.status}</span>
                  </div>
                  <div className="truncate text-[11.5px] text-ink-3" title={j.reason ?? ""}>
                    {j.resultCaseId ? `кейс ${j.resultCaseId} · ` : j.caseId ? `кейс ${j.caseId} · ` : ""}
                    {j.reason}
                  </div>
                </div>
                <div className="shrink-0 text-right tabular text-ink">
                  {usd(j.amountCents)}
                  <div className="text-[11px] text-ink-3">{j.orders ? `${j.orders} зак.` : ""}</div>
                </div>
              </div>
            ))}
            {!d.jobs.list.length && <div className="px-4 py-6 text-center text-[12px] text-ink-3">Заданий пока нет</div>}
          </div>
        </Panel>
      </div>
    </section>
  );
}
