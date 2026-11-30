"use client";

/**
 * History of cases — every buyer message on record, newest first.
 *
 * Pick a period (7 / 30 / 90 days or your own dates), search by buyer, order
 * or product, narrow by complaint type and by state. The list lives in a
 * block of fixed height and scrolls inside it under a sticky header; on a
 * phone each row is a compact card. A row opens its case: `onOpenCase(id)`.
 *
 * Mount: <HubHistory initialFilter={filter} onOpenCase={…} />
 * `initialFilter` is what the Dashboard hands over on a click; a new one
 * resets the screen to it. Reads GET /api/customer-hub/history one page at a
 * time — on a change of filter and on "Show more", never on a timer.
 */
import { useEffect, useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { COMPLAINT_CODES, COMPLAINT_TYPES, MONEY_DECISION_LABEL, PAYOUT_DECISIONS } from "@/lib/customer-hub/complaint-types";
import { daySpan, etDay, isDay, shiftDay } from "@/lib/customer-hub/hub-days";
import type { HubHistoryFilter, HubHistoryPage, HubHistoryRow } from "@/lib/customer-hub/hub-history";
import { dollarsExact, etDate, etTime, hoursLabel, rangeLabel } from "../dashboard/format";

export type { HubHistoryFilter } from "@/lib/customer-hub/hub-history";

export interface HubHistoryProps {
  /** Where the screen starts; a new object resets it. Default: the last 30 days, everything. */
  initialFilter?: HubHistoryFilter;
  onOpenCase: (messageId: string) => void;
  /** "all" or a store index. */
  store?: string;
}

const PRESETS = [7, 30, 90] as const;
const STATE_LABEL: Record<NonNullable<HubHistoryFilter["state"]>, string> = { waiting: "Waiting for a reply", answered: "Answered", closed: "Closed without a reply" };
const DECISION_FILTER_LABEL: Record<string, string> = { ...MONEY_DECISION_LABEL, offer: "Offer awaiting choice", payout: "Refund or replacement" };
const CONTROL = "h-8 rounded-lg border border-rule bg-surface px-2.5 text-[13px] text-ink outline-none transition-colors hover:border-rule-strong focus-visible:border-green-mid focus-visible:ring-2 focus-visible:ring-green-soft2";
/** One template for the header and every row, so the columns line up. */
const COLUMNS = "lg:grid-cols-[minmax(0,1.25fr)_minmax(0,2fr)_minmax(0,1.3fr)_84px_minmax(0,1.25fr)_104px]";

type Range = { preset: (typeof PRESETS)[number] } | { from: string; to: string };

function startRange(filter: HubHistoryFilter | undefined, today: string): Range {
  if (!filter || !isDay(filter.from) || !isDay(filter.to)) return { preset: 30 };
  const span = daySpan(filter.from, filter.to);
  const preset = PRESETS.find((p) => p === span);
  return filter.to === today && preset ? { preset } : { from: filter.from, to: filter.to };
}

function Answered({ row }: { row: HubHistoryRow }) {
  if (row.state === "answered") {
    if (!row.answeredAt) return <span className="text-[13px] text-ink-3">Answered · time not recorded</span>;
    const late = row.replyHours !== null && row.replyHours > 24;
    return (
      <>
        <span className="block text-[13px]">
          <span className={cn("font-semibold tabular", late ? "text-warn-strong" : "text-ink")}>
            {row.replyHours === null ? "Answered · wait unknown" : `in ${hoursLabel(row.replyHours)}`}
          </span>
          {row.answeredBy && <span className="text-ink-3"> · {row.answeredBy === "agent" ? "VPS agent" : "Seller Central"}</span>}
        </span>
        <span className="block text-[11.5px] tabular text-ink-3 max-lg:hidden">
          {etDate(row.answeredAt)}, {etTime(row.answeredAt)}
        </span>
      </>
    );
  }
  if (row.state === "waiting") {
    return <span className={cn("inline-flex h-[22px] items-center rounded px-2 text-[12px] font-semibold", row.overdue ? "bg-danger-tint text-destructive" : "bg-warn-tint text-warn-strong")}>{row.overdue ? "Not answered · past 24 h" : "Not answered yet"}</span>;
  }
  return <span className="text-[13px] text-ink-3">Closed without a reply</span>;
}

function Row({ row, onOpen }: { row: HubHistoryRow; onOpen: () => void }) {
  const typeLabel = row.types.map((t) => t.label).join(" + ");
  const payout = row.decision && row.decision !== "offer" && PAYOUT_DECISIONS.includes(row.decision);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          "grid w-full gap-x-4 gap-y-1 border-b border-rule px-4 py-2 text-left transition-colors hover:bg-surface-tint focus:outline-none focus-visible:bg-surface-tint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-green-soft2",
          "grid-cols-[minmax(0,1fr)_auto] [grid-template-areas:'buyer_received'_'product_product'_'type_money'_'answered_answered']",
          "lg:items-center lg:[grid-template-areas:'buyer_product_type_received_answered_money']",
          COLUMNS
        )}
      >
        <span className="min-w-0 [grid-area:buyer]">
          <span className={cn("block truncate text-[14px] font-semibold", row.buyer ? "text-ink" : "text-ink-3")}>{row.buyer || "Unknown buyer"}</span>
          <span className="block truncate font-mono text-[11.5px] text-ink-3">{row.order || "no order ID"}</span>
        </span>
        <span className="min-w-0 [grid-area:product]">
          <span className={cn("block truncate text-[13px]", row.product ? "text-ink-2" : "text-ink-4")} title={row.product || undefined}>
            {row.product || "Product not on record"}
          </span>
          {row.productType && <span className={cn("block text-[11.5px] font-medium max-lg:hidden", row.productType === "Frozen" ? "text-frozen" : "text-dry")}>{row.productType}</span>}
        </span>
        <span className={cn("min-w-0 truncate text-[13px] [grid-area:type]", typeLabel ? "text-ink" : "text-ink-4")} title={typeLabel || undefined}>{typeLabel || "Not typed"}</span>
        <span className="text-right [grid-area:received] lg:text-left">
          <span className="block text-[13px] tabular text-ink">{etDate(row.receivedAt)}</span>
          <span className="block text-[11.5px] tabular text-ink-3">{etTime(row.receivedAt)}</span>
        </span>
        <span className="min-w-0 [grid-area:answered] max-lg:flex max-lg:items-baseline max-lg:justify-between max-lg:gap-3">
          <span className="min-w-0">
            <Answered row={row} />
          </span>
          {row.decision && <span className={cn("shrink-0 text-[12px] font-medium lg:hidden", payout ? "text-destructive" : "text-green")}>{DECISION_FILTER_LABEL[row.decision]}</span>}
        </span>
        <span className="text-right [grid-area:money]">
          {row.orderTotal !== null && <span className="block text-[13px] tabular text-ink">{dollarsExact(row.orderTotal)}</span>}
          {row.decision && <span className={cn("block text-[11.5px] font-medium max-lg:hidden", payout ? "text-destructive" : "text-green")}>{DECISION_FILTER_LABEL[row.decision]}</span>}
        </span>
      </button>
    </li>
  );
}

function fetchHistory(query: string, focusBody?: string, signal?: AbortSignal) {
  return fetch(`/api/customer-hub/history?${query}`, {
    cache: "no-store", signal,
    ...(focusBody ? { method: "POST", headers: { "Content-Type": "application/json" }, body: focusBody } : {}),
  });
}

function HistoryScreen({ initialFilter, onOpenCase, store = "all" }: HubHistoryProps) {
  const today = useMemo(() => etDay(new Date()), []);
  const [range, setRange] = useState<Range>(() => startRange(initialFilter, today));
  const [text, setText] = useState(initialFilter?.q ?? "");
  const [q, setQ] = useState(initialFilter?.q ?? "");
  const [type, setType] = useState(initialFilter?.type ?? "");
  const [state, setState] = useState<string>(initialFilter?.state ?? "");
  // Dashboard filters can be dropped from the History screen.
  const [decision, setDecision] = useState<string>(initialFilter?.decision ?? "");
  const [productType, setProductType] = useState<string>(initialFilter?.productType ?? "");
  const [services, setServices] = useState<string[]>(initialFilter?.services ?? []);
  const [focus, setFocus] = useState<string[] | undefined>(initialFilter?.messageIds);
  const focusBody = useMemo(() => focus ? JSON.stringify(focus) : undefined, [focus]);

  const from = "preset" in range ? shiftDay(today, -(range.preset - 1)) : range.from;
  const to = "preset" in range ? today : range.to;
  const custom = !("preset" in range);

  // The search waits for a pause in typing.
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 350);
    return () => clearTimeout(timer);
  }, [text]);

  const query = useMemo(() => {
    const p = new URLSearchParams({ from, to, store });
    if (q) p.set("q", q);
    if (type) p.set("type", type);
    if (state) p.set("status", state);
    if (decision) p.set("decision", decision);
    if (productType) p.set("productType", productType);
    for (const s of services) p.append("service", s);
    return p.toString();
  }, [from, to, store, q, type, state, decision, productType, services]);

  const pageKey = JSON.stringify([query, focusBody]);
  const [page, setPage] = useState<{ key: string; rows: HubHistoryRow[]; nextCursor: string | null } | null>(null);
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null);
  const [more, setMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchHistory(query, focusBody, controller.signal)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
        return body as HubHistoryPage;
      })
      .then((body) => {
        setPage({ key: pageKey, rows: body.rows, nextCursor: body.nextCursor });
        setFailed(null);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setFailed({ key: pageKey, message: e instanceof Error ? e.message : "History unavailable" });
      });
    return () => controller.abort();
  }, [query, focusBody, pageKey]);

  async function showMore() {
    if (!page?.nextCursor || page.key !== pageKey || more) return;
    setMore(true);
    try {
      const r = await fetchHistory(`${query}&cursor=${encodeURIComponent(page.nextCursor)}`, focusBody);
      const body = await r.json();
      if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
      const next = body as HubHistoryPage;
      setPage((cur) => (cur && cur.key === page.key ? { key: cur.key, rows: [...cur.rows, ...next.rows], nextCursor: next.nextCursor } : cur));
    } catch (e) {
      setFailed({ key: page.key, message: e instanceof Error ? e.message : "History unavailable" });
    } finally {
      setMore(false);
    }
  }

  const error = failed?.key === pageKey ? failed.message : null;
  const loading = !error && page?.key !== pageKey;
  const rows = page?.rows ?? [];
  const narrowed = Boolean(q || type || state || decision || productType || services.length || focus);
  const clear = () => {
    setText("");
    setQ("");
    setType("");
    setState("");
    setDecision("");
    setProductType("");
    setServices([]);
    setFocus(undefined);
  };
  const chips = [
    focus ? { label: initialFilter?.focusLabel ?? "Dashboard selection", drop: () => { setFocus(undefined); setDecision(""); } } : null,
    decision && !focus ? { label: DECISION_FILTER_LABEL[decision] ?? decision, drop: () => setDecision("") } : null,
    productType ? { label: productType, drop: () => setProductType("") } : null,
    services.length ? { label: services.length === 1 ? services[0] : `${services.length} shipping services`, drop: () => setServices([]) } : null,
  ].filter((c): c is { label: string; drop: () => void } => c !== null);

  return (
    <section aria-label="History of cases" className="rounded-xl border border-rule bg-surface">
      <div className="space-y-2.5 border-b border-rule px-4 pb-3 pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h2 className="text-base font-semibold text-ink">History</h2>
            <span className="text-[12.5px] tabular text-ink-3" aria-live="polite">
              {page ? `${rows.length}${page.nextCursor ? "+" : ""} message${rows.length === 1 ? "" : "s"} · ` : ""}
              {rangeLabel(from, to)}
            </span>
          </div>
          <div role="group" aria-label="Period" className="flex flex-wrap items-center gap-1.5">
            {PRESETS.map((p) => {
              const active = "preset" in range && range.preset === p;
              return (
                <button key={p} type="button" aria-pressed={active} onClick={() => setRange({ preset: p })} className={cn("h-8 rounded-lg border px-3 text-[12.5px] font-medium tabular transition-colors", active ? "border-green bg-green-soft text-green-ink" : "border-rule bg-surface text-ink-2 hover:bg-surface-tint")}>
                  {p} days
                </button>
              );
            })}
            <button type="button" aria-pressed={custom} onClick={() => setRange({ from, to })} className={cn("h-8 rounded-lg border px-3 text-[12.5px] font-medium transition-colors", custom ? "border-green bg-green-soft text-green-ink" : "border-rule bg-surface text-ink-2 hover:bg-surface-tint")}>
              Dates
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="relative block w-full sm:w-64">
            <span className="sr-only">Search by buyer, order or product</span>
            <Search size={14} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3" />
            <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Buyer, order or product" className={cn(CONTROL, "w-full pl-8 placeholder:text-ink-4 [&::-webkit-search-cancel-button]:hidden")} />
          </label>
          <select aria-label="Complaint type" value={type} onChange={(e) => setType(e.target.value)} className={cn(CONTROL, "min-w-0 flex-1 sm:w-56 sm:flex-none")}>
            <option value="">All complaint types</option>
            <option value="problem">Any problem with the order</option>
            <option value="delivery">Delivery complaints</option>
            {COMPLAINT_CODES.map((code) => (
              <option key={code} value={code}>
                {COMPLAINT_TYPES[code].label}
              </option>
            ))}
          </select>
          <select aria-label="State" value={state} onChange={(e) => setState(e.target.value)} className={cn(CONTROL, "min-w-0 flex-1 sm:w-48 sm:flex-none")}>
            <option value="">Any state</option>
            {Object.entries(STATE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {custom && (
            <span className="flex items-center gap-1.5">
              <input type="date" aria-label="From" value={from} max={to} onChange={(e) => isDay(e.target.value) && setRange({ from: e.target.value, to: e.target.value > to ? e.target.value : to })} className={cn(CONTROL, "tabular")} />
              <span aria-hidden className="text-ink-4">
                –
              </span>
              <input type="date" aria-label="To" value={to} min={from} max={today} onChange={(e) => isDay(e.target.value) && setRange({ from: e.target.value < from ? e.target.value : from, to: e.target.value })} className={cn(CONTROL, "tabular")} />
            </span>
          )}
          {chips.map((c) => (
            <button key={c.label} type="button" onClick={c.drop} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-green-soft pl-2.5 pr-2 text-[12.5px] font-medium text-green-ink hover:bg-green-soft2">
              {c.label}
              <X size={13} aria-label="remove this filter" />
            </button>
          ))}
          {narrowed && (
            <button type="button" onClick={clear} className="h-8 px-1.5 text-[12.5px] font-medium text-green underline decoration-green/30 underline-offset-4 hover:decoration-green">
              Clear
            </button>
          )}
        </div>
      </div>

      {/* The list: fixed height, scrolls inside the block. */}
      <div className={cn("h-[min(600px,calc(100dvh-392px))] min-h-[320px] overflow-y-auto overscroll-contain rounded-b-xl", loading && page && "opacity-55")} aria-busy={loading}>
        <div aria-hidden className={cn("sticky top-0 z-10 hidden gap-x-4 border-b border-rule bg-surface-tint px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-ink-3 lg:grid", COLUMNS)}>
          <span>Buyer · order</span>
          <span>Product</span>
          <span>Complaint</span>
          <span>Received</span>
          <span>Answered</span>
          <span className="text-right">Order total</span>
        </div>

        {error ? (
          <p role="alert" className="m-4 rounded-lg border border-danger/30 bg-danger-tint px-4 py-3 text-[13.5px] text-destructive">
            History unavailable: {error}
          </p>
        ) : !page ? (
          <p className="px-4 py-6 text-[13.5px] text-ink-3">Loading the history…</p>
        ) : rows.length === 0 && !page.nextCursor ? (
          <div className="px-4 py-8 text-center">
            <p className="text-[14.5px] font-semibold text-ink">No message matches.</p>
            <p className="mt-1 text-[13px] text-ink-3">
              {rangeLabel(from, to)}
              {narrowed && (
                <>
                  {" · "}
                  <button type="button" onClick={clear} className="font-medium text-green underline decoration-green/30 underline-offset-4 hover:decoration-green">
                    clear the filters
                  </button>
                </>
              )}
            </p>
          </div>
        ) : (
          <>
            {rows.length === 0 && <p className="px-4 pt-5 text-center text-[13px] text-ink-3">No match on this page. More messages are available.</p>}
            <ul>
              {rows.map((row) => (
                <Row key={row.id} row={row} onOpen={() => onOpenCase(row.id)} />
              ))}
            </ul>
            <div className="px-4 py-3 text-center text-[12.5px] text-ink-3">
              {page.nextCursor ? (
                <button type="button" onClick={() => void showMore()} disabled={more} className="inline-flex h-8 items-center rounded-lg border border-rule bg-surface-tint px-3.5 font-medium text-ink hover:bg-bg-elev disabled:opacity-50">
                  {more ? "Loading…" : "Show more"}
                </button>
              ) : (
                <span>
                  End of the list · {rows.length} message{rows.length === 1 ? "" : "s"}
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/** A new `initialFilter` — a click on the Dashboard — starts the screen afresh from it. */
export default function HubHistory(props: HubHistoryProps) {
  return <HistoryScreen key={JSON.stringify(props.initialFilter ?? {})} {...props} />;
}
