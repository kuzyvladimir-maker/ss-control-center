"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { openCaseInUrl } from "./case-navigation";
import AutoSendSwitch, { useAutoSend } from "./AutoSendSwitch";

export type QueueFilter = "all" | "overdue" | "due_under_6h";

export interface OpenCaseItem {
  id: string;
  messageId?: string;
  buyer: string | null;
  order: string | null;
  storeIndex: number;
  receivedAt: string;
  deadline: string;
  hoursLeft: number;
  overSla: boolean;
  urgency: "overdue" | "due_soon" | "no_card" | "send_stuck" | "card_stale" | "ok";
  urgencyFlags: string[];
  aged: boolean;
  mail: "awaiting" | "unknown" | string;
  screenCheck: "listed" | "not_listed" | "unknown" | string;
  cardStatus: null | "PENDING" | "PUBLISHED" | "APPROVED" | "WRONG" | "REWORK" | string;
  cardId: string | null;
  sendTaskStatus: null | "QUEUED" | "CLAIMED" | string;
  /** Who sends the approved reply. Absent on an older server. */
  sendMode?: "auto" | "manual" | null;
  sendApprovalExpired?: boolean;
  /** Send was pressed and the thread left Amazon's "Response needed" list. */
  sendLeftList?: boolean;
  telegramLink: string | null;
}

interface NotIngestedItem {
  order: string | null;
  buyer: string;
  lastMessageAt: string | null;
  deadline?: string;
  hoursLeft?: number;
  overSla?: boolean;
}

interface OpenCasesResponse {
  source: "amazon_mail" | "hub_ingest" | string;
  state: "fresh" | "hub_only" | "unknown" | string;
  stale: boolean;
  reason: string | null;
  lastScanAt: string | null;
  generatedAt: string;
  metrics: {
    responseNeeded: number | null;
    overSla: number | null;
    dueUnder6h: number | null;
    aged: number;
  };
  screen?: {
    state: string;
    lastScanAt: string | null;
    responseNeeded: number | null;
    reason: string | null;
  };
  notIngested: NotIngestedItem[];
  /** Replies the VPS agent reported as sent that Amazon's mail has not confirmed. */
  unconfirmedSends?: Array<{ messageId: string; order: string | null; buyer: string | null; sentAt: string }>;
  errors: Array<{ account: string; error: string }>;
  messages: OpenCaseItem[];
  total: number | null;
}

interface OpenCasesPanelProps {
  storeFilter?: string;
  filter?: QueueFilter;
  onFilterChange?: (filter: QueueFilter) => void;
  selectedCaseId?: string | null;
  onOpenCase?: (messageId: string) => void;
  /**
   * The open case, drawn in place of its row: the queue is a list of cards
   * that unfold where they stand (owner, 2026-11-29). A case that is not in
   * the visible list — answered, filtered out, older than 7 days — unfolds
   * above it.
   */
  renderCase?: (messageId: string, nav: CaseNav) => ReactNode;
  onCloseCase?: () => void;
}

/** Where the open case stands among the waiting ones, and where "Next" leads. */
export interface CaseNav {
  /** The next case that needs the owner, or null when none is left. */
  next: { label: string; go: () => void } | null;
  /** Back to the list of cases. */
  toList: () => void;
}

const REFRESH_INTERVAL_MS = 120_000;
const SERVER_CLOCK = -1;

function subscribeClock(listener: () => void): () => void {
  const timer = setInterval(listener, 30_000);
  return () => clearInterval(timer);
}

function getClockSnapshot(): number {
  return Math.floor(Date.now() / 30_000) * 30_000;
}

function getServerClockSnapshot(): number {
  return SERVER_CLOCK;
}

function formatEt(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function liveHoursLeft(item: OpenCaseItem, nowMs: number): number {
  if (nowMs !== SERVER_CLOCK) {
    const dueMs = Date.parse(item.deadline);
    if (Number.isFinite(dueMs)) {
      return (dueMs - nowMs) / 3_600_000;
    }
  }
  return item.hoursLeft;
}

function formatCountdown(hoursLeft: number): {
  label: string;
  tone: "overdue" | "due_soon" | "ok";
} {
  if (hoursLeft <= 0) {
    const overdueHours = Math.max(1, Math.round(Math.abs(hoursLeft)));
    return { label: `overdue by ${overdueHours} h`, tone: "overdue" };
  }
  if (hoursLeft < 6) {
    if (hoursLeft < 1) {
      const mins = Math.max(1, Math.round(hoursLeft * 60));
      return { label: `${mins} min left`, tone: "due_soon" };
    }
    const display = hoursLeft < 2 ? hoursLeft.toFixed(1) : String(Math.round(hoursLeft));
    return { label: `${display} h left`, tone: "due_soon" };
  }
  return { label: `${Math.round(hoursLeft)} h left`, tone: "ok" };
}

type StatusTone = "act" | "ok" | "bad" | "plain" | "quiet";

/** The chip of a status, and the half-tone of the whole case card that carries it. */
const CHIP: Record<StatusTone, string> = {
  act: "bg-warn-tint text-warn-strong font-semibold",
  ok: "bg-green-soft2/70 text-green-ink font-semibold",
  bad: "bg-danger-tint text-destructive font-semibold",
  plain: "bg-surface text-ink-2 border border-rule",
  quiet: "bg-bg-elev text-ink-3",
};
const CARD_TINT: Record<StatusTone, string> = {
  act: "border-warn/25 bg-warn-tint/40 hover:bg-warn-tint/70",
  ok: "border-green/20 bg-green-soft/60 hover:bg-green-soft",
  bad: "border-danger/25 bg-danger-tint/45 hover:bg-danger-tint/75",
  plain: "border-rule bg-surface-tint hover:bg-bg-elev/70",
  quiet: "border-rule bg-surface hover:bg-surface-tint",
};

/**
 * Where the case stands, as one line: whose move it is. An approved reply
 * shows who sends it (the VPS agent or the owner) and how that is going.
 */
function statusBadge(item: OpenCaseItem, autoSendOn: boolean): { label: string; tone: StatusTone; mine: boolean } {
  const stuck = item.urgencyFlags?.includes("send_stuck");
  // `mine` = the owner has something to do; otherwise the hub or the sender is on it.
  const yours = (label: string, tone: StatusTone) => ({ label, tone, mine: true });
  const theirs = (label: string, tone: StatusTone) => ({ label, tone, mine: false });
  switch (item.sendTaskStatus) {
    case "CLAIMED":
      return stuck ? yours("Auto-send stuck on the VPS", "bad") : theirs("Sending now", "ok");
    case "QUEUED":
      if (item.sendMode === "manual") return yours("Approved · you send it", "plain");
      if (item.sendApprovalExpired) return yours("Approval expired · approve again", "act");
      if (!autoSendOn) return yours("Approved · NOT sent, auto-send is off", "act");
      return stuck ? yours("NOT sent · waiting too long", "bad") : theirs("Approved · NOT sent yet", "plain");
    case "MANUAL":
      return yours("Approved · you send it", "plain");
    case "FAILED":
    case "BLOCKED":
      return yours("Auto-send failed", "bad");
    case "UNKNOWN":
      return item.sendLeftList ? theirs("Sent · awaiting Amazon's confirmation", "ok") : yours("Send result unknown", "bad");
  }
  switch (item.cardStatus) {
    case "PUBLISHED":
    case "PENDING":
      return yours("Your decision needed", "act");
    case "APPROVED":
      return yours("Approved · you send it", "plain");
    case "REWORK":
    case "WRONG":
    case "SUPERSEDED":
      return theirs("Preparing a revised draft", "plain");
    default:
      if (item.cardStatus) return theirs(item.cardStatus, "quiet");
      return item.urgencyFlags?.includes("no_card") ? theirs("No card yet", "act") : theirs("Collecting facts", "quiet");
  }
}

function sortByDeadline(list: OpenCaseItem[]): OpenCaseItem[] {
  return [...list].sort((a, b) => {
    const da = Date.parse(a.deadline);
    const db = Date.parse(b.deadline);
    if (Number.isFinite(da) && Number.isFinite(db) && da !== db) {
      return da - db;
    }
    return a.hoursLeft - b.hoursLeft;
  });
}

export default function OpenCasesPanel({
  storeFilter = "all",
  filter: controlledFilter,
  onFilterChange,
  selectedCaseId,
  onOpenCase,
  renderCase,
  onCloseCase,
}: OpenCasesPanelProps) {
  const [data, setData] = useState<OpenCasesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [internalFilter, setInternalFilter] = useState<QueueFilter>("all");
  const autoSend = useAutoSend();
  const autoSendOn = Boolean(autoSend.state?.enabled);
  const nowMs = useSyncExternalStore(
    subscribeClock,
    getClockSnapshot,
    getServerClockSnapshot
  );

  const activeFilter = controlledFilter ?? internalFilter;
  const setFilter = (next: QueueFilter) => {
    setInternalFilter(next);
    onFilterChange?.(next);
  };

  const handleSelectCase = (item: OpenCaseItem) => {
    const id = item.id || item.messageId;
    if (!id) return;
    if (onOpenCase) {
      onOpenCase(id);
    } else {
      openCaseInUrl(id);
    }
  };

  const loadQueue = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      if (manual) {
        // Trigger fast Gmail confirmation + Seller Central closure sync and queue a mail snapshot refresh.
        await Promise.allSettled([
          fetch("/api/customer-hub/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "sync_quick" }),
          }),
          fetch("/api/customer-hub/mail-refresh", { method: "POST" }),
        ]);
      }
      const response = await fetch("/api/customer-hub/messages?status=active", {
        cache: "no-store",
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload?.error || `HTTP ${response.status}`);
      }
      setData(payload as OpenCasesResponse);
      setError(null);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Open cases unavailable; refresh to retry"
      );
    } finally {
      if (manual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    const run = () => {
      if (mounted) void loadQueue(false);
    };
    run();
    const onExternalRefresh = () => run();
    window.addEventListener("cs-mail-refresh", onExternalRefresh);
    const timer = setInterval(run, REFRESH_INTERVAL_MS);
    return () => {
      mounted = false;
      clearInterval(timer);
      window.removeEventListener("cs-mail-refresh", onExternalRefresh);
    };
  }, [loadQueue]);

  const allMessages = (data?.messages ?? []).filter(
    (m) =>
      !storeFilter ||
      storeFilter === "all" ||
      String(m.storeIndex) === storeFilter
  );

  const activeCases = sortByDeadline(allMessages.filter((m) => !m.aged));
  const agedCases = sortByDeadline(allMessages.filter((m) => m.aged));

  const isCaseOverdue = (m: OpenCaseItem) =>
    m.overSla || liveHoursLeft(m, nowMs) <= 0;
  const isCaseDueSoon = (m: OpenCaseItem) => {
    const h = liveHoursLeft(m, nowMs);
    return !isCaseOverdue(m) && h > 0 && h < 6;
  };

  const overdueCount = activeCases.filter(isCaseOverdue).length;
  const dueSoonCount = activeCases.filter(isCaseDueSoon).length;

  const filteredActiveCases = activeCases.filter((m) => {
    if (activeFilter === "overdue") return isCaseOverdue(m);
    if (activeFilter === "due_under_6h") return isCaseDueSoon(m);
    return true;
  });

  const isStaleOrFailed = Boolean(error || data?.stale);
  // Same number as the "Awaiting reply" tile: listed cases plus buyers whose
  // email mail has seen but the hub has not ingested.
  const waitingTotal =
    storeFilter && storeFilter !== "all" && storeFilter !== "1"
      ? activeCases.length
      : activeCases.length + (data?.notIngested?.length ?? 0);

  const idOf = (item: OpenCaseItem) => item.id || item.messageId || "";
  // One case on the screen at a time (owner, 2026-11-29: "one message on one
  // screen, then Next"). The open case takes the whole panel: above it the
  // row of waiting cases, in it a "Next" that leads to the next case that
  // needs him. The list comes back when the case is closed.
  const focused = Boolean(selectedCaseId && renderCase);
  const position = selectedCaseId ? activeCases.findIndex((m) => idOf(m) === selectedCaseId) : -1;
  const nextMine = (() => {
    for (let step = 1; step <= activeCases.length; step++) {
      const m = activeCases[(Math.max(position, -1) + step) % activeCases.length];
      if (idOf(m) !== selectedCaseId && statusBadge(m, autoSendOn).mine) return m;
    }
    return null;
  })();
  const closeCase = () => (onCloseCase ? onCloseCase() : openCaseInUrl(null));
  const nav: CaseNav = {
    next: nextMine ? { label: nextMine.buyer || "Next case", go: () => handleSelectCase(nextMine) } : null,
    toList: closeCase,
  };
  const topRef = useRef<HTMLDivElement | null>(null);
  // A case opens from its first line: who, the deadline, the facts.
  useEffect(() => {
    if (!selectedCaseId || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
    window.requestAnimationFrame(() => topRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" }));
  }, [selectedCaseId]);
  const yourMove = filteredActiveCases.filter((m) => statusBadge(m, autoSendOn).mine);
  const working = filteredActiveCases.filter((m) => !statusBadge(m, autoSendOn).mine);
  const preparing = working.filter((m) => !m.sendTaskStatus);
  const inProgress = working.filter((m) => m.sendTaskStatus);

  /**
   * The queue as cards on half-tones: the tone says whose move it is, the
   * chip on the right how late it is. A click opens the case on its own screen.
   */
  const renderCaseRows = (rows: OpenCaseItem[]) => (
    <ul className="space-y-2 px-3 py-2.5 sm:px-4">
      {rows.map((item) => {
        const id = idOf(item);
        const selected = Boolean(id && selectedCaseId === id);
        const countdown = formatCountdown(liveHoursLeft(item, nowMs));
        const status = statusBadge(item, autoSendOn);
        return (
          <li key={`${id}:${item.order || "no-order"}`}>
            <button
              type="button"
              aria-expanded={false}
              onClick={() => handleSelectCase(item)}
              className={cn("group flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors sm:gap-4", CARD_TINT[status.tone], selected && "ring-2 ring-green/40")}
            >
              <ChevronRight size={16} className="shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5" />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <span className="truncate text-[15px] font-semibold text-ink">{item.buyer || "Unknown buyer"}</span>
                  <span className="font-mono text-[12px] text-ink-2">{item.order || "No order ID"}</span>
                </span>
                <span className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <span className={cn("inline-flex items-center rounded px-2 py-0.5 text-[11.5px]", CHIP[status.tone])}>{status.label}</span>
                  <span className="tabular text-[12px] text-ink-3">wrote {formatEt(item.receivedAt)}</span>
                  {/* The cross-checks are shown only when they say something unusual. */}
                  {item.mail !== "awaiting" && <span className="inline-flex items-center rounded bg-warn-tint px-1.5 py-0.5 text-[10.5px] font-medium text-warn-strong">Mail: unverified</span>}
                  {item.screenCheck === "not_listed" && <span className="inline-flex items-center rounded bg-warn-tint px-1.5 py-0.5 text-[10.5px] font-medium text-warn-strong">Not on the Seller Central list</span>}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span
                  className={cn(
                    "inline-flex items-center rounded px-2 py-0.5 text-xs tabular",
                    countdown.tone === "overdue" ? "bg-danger-tint text-destructive font-semibold" : countdown.tone === "due_soon" ? "bg-warn-tint text-warn-strong font-semibold" : "bg-surface text-ink-2 font-medium"
                  )}
                >
                  {countdown.label}
                </span>
                <span className="mt-1 block text-[11px] text-ink-3 tabular">due {formatEt(item.deadline)}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );

  if (focused && selectedCaseId && renderCase) {
    const TONE_DOT: Record<StatusTone, string> = { act: "bg-warn", ok: "bg-green", bad: "bg-danger", plain: "bg-ink-4", quiet: "bg-ink-4" };
    return (
      <section id="open-cases-panel" ref={topRef} aria-label="Case" className="scroll-mt-4 space-y-2.5">
        {/* The row of waiting cases: where he is, what is done, what is next */}
        <nav aria-label="Waiting cases" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-rule bg-surface px-3 py-2">
          <button type="button" onClick={closeCase} className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-ink-2 hover:bg-bg-elev hover:text-ink">
            <ChevronLeft size={15} /> All cases
          </button>
          <span className="hidden h-5 w-px bg-rule sm:block" />
          {/* Phone: the chips take their own line and scroll sideways instead of stacking. */}
          <ol className="order-last flex w-full min-w-0 items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] sm:order-none sm:w-auto sm:flex-1 sm:flex-wrap sm:overflow-visible sm:pb-0 [&::-webkit-scrollbar]:hidden">
            {activeCases.map((m) => {
              const id = idOf(m);
              const st = statusBadge(m, autoSendOn);
              const here = id === selectedCaseId;
              return (
                <li key={id} className="shrink-0">
                  <button
                    type="button"
                    aria-current={here ? "true" : undefined}
                    title={st.label}
                    onClick={() => handleSelectCase(m)}
                    className={cn(
                      "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[13px]",
                      here ? "border-green bg-green font-semibold text-green-cream" : "border-rule bg-surface font-medium text-ink-2 hover:bg-surface-tint hover:text-ink",
                    )}
                  >
                    {st.mine || !m.sendTaskStatus ? <span className={cn("size-[7px] rounded-full", here ? "bg-green-cream" : TONE_DOT[st.tone])} /> : <Check size={13} strokeWidth={2.75} className={here ? "text-green-cream" : "text-green"} />}
                    {m.buyer || "Buyer"}
                  </button>
                </li>
              );
            })}
            {position < 0 && <li className="shrink-0 text-[12.5px] text-ink-3">This case is not in the waiting list</li>}
          </ol>
          {autoSend.state && (
            <div className="ml-auto shrink-0">
              <AutoSendSwitch compact state={autoSend.state} busy={autoSend.busy} canChange={Boolean(autoSend.state.canChange)} onChange={(v) => void autoSend.set(v)} />
            </div>
          )}
        </nav>
        {renderCase(selectedCaseId, nav)}
      </section>
    );
  }

  return (
    <section
      id="open-cases-panel"
      aria-label="Open cases awaiting reply"
      className="rounded-lg border border-rule bg-surface"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-ink">
              Waiting for a reply
            </h2>
            {!data && !error ? (
              <span className="inline-flex items-center rounded-full bg-bg-elev px-2 py-0.5 text-xs font-medium text-ink-3">
                Loading…
              </span>
            ) : isStaleOrFailed ? (
              <span className="inline-flex items-center rounded-full bg-danger-tint px-2.5 py-0.5 text-xs font-semibold text-destructive">
                Unverified
              </span>
            ) : (
              <span
                className={cn(
                  "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold tabular",
                  waitingTotal > 0
                    ? "bg-warn-tint text-warn-strong"
                    : "bg-green-soft text-green-ink"
                )}
              >
                {waitingTotal}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-ink-3">
            Source:{" "}
            {data?.source === "hub_ingest"
              ? "Hub Gmail ingest"
              : "Amazon mail"}{" "}
            · Last mail check:{" "}
            <span className="font-medium text-ink-2">
              {formatEt(data?.lastScanAt)}
            </span>{" "}
            · Auto-refresh every 2 min
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {autoSend.state && (
            <div className="mr-2 flex items-center border-r border-rule pr-3.5">
              <AutoSendSwitch state={autoSend.state} busy={autoSend.busy} canChange={Boolean(autoSend.state.canChange)} onChange={(v) => void autoSend.set(v)} />
            </div>
          )}
          {(
            [
              {
                key: "all" as const,
                label: "All waiting",
                count: data && !data.stale ? activeCases.length : null,
              },
              {
                key: "overdue" as const,
                label: "Overdue",
                count: data && !data.stale ? overdueCount : null,
              },
              {
                key: "due_under_6h" as const,
                label: "Due < 6 h",
                count: data && !data.stale ? dueSoonCount : null,
              },
            ]
          ).map((pill) => {
            const active = activeFilter === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(pill.key)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs font-medium tabular transition-colors",
                  active
                    ? "border-green bg-green-soft text-green-ink"
                    : "border-rule bg-surface text-ink-2 hover:bg-surface-tint"
                )}
              >
                {pill.label}
                {pill.count !== null ? ` (${pill.count})` : ""}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => void loadQueue(true)}
            disabled={refreshing}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-rule bg-surface-tint px-2.5 text-xs font-medium text-ink hover:bg-bg-elev disabled:opacity-50"
          >
            <RefreshCw
              size={12}
              className={refreshing ? "animate-spin" : undefined}
            />
            {refreshing ? "Refreshing…" : "Refresh queue"}
          </button>
        </div>
      </div>

      {autoSend.error && (
        <div role="alert" className="mx-4 mt-3 rounded-md border border-danger/30 bg-danger-tint px-4 py-2 text-xs text-destructive">
          Auto-send switch: {autoSend.error}
        </div>
      )}

      {/* Fetch error banner */}
      {error && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-md border border-danger/30 bg-danger-tint px-4 py-3 text-sm text-destructive"
        >
          <div className="font-semibold">Could not load open cases</div>
          <p className="mt-0.5 text-xs">{error}</p>
        </div>
      )}

      {/* Prominent stale reason banner (never fake zero) */}
      {data?.stale && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-md border border-danger/30 bg-danger-tint px-4 py-3 text-destructive"
        >
          <div className="text-sm font-semibold">
            Queue source is stale — cannot confirm zero waiting buyers
          </div>
          <p className="mt-0.5 text-xs">
            {data.reason ||
              "Mail source has not been checked recently. Refresh to verify open buyer messages."}
          </p>
        </div>
      )}

      {/* Per-account mail errors */}
      {data?.errors && data.errors.length > 0 && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-md border border-danger/30 bg-danger-tint px-3.5 py-2 text-xs text-destructive space-y-0.5"
        >
          {data.errors.map((err, idx) => (
            <p key={`${err.account}-${idx}`}>
              <strong>{err.account}:</strong> {err.error}
            </p>
          ))}
        </div>
      )}

      {data?.unconfirmedSends && data.unconfirmedSends.length > 0 && (
        <div role="alert" className="mx-4 mt-3 rounded-md border border-danger/30 bg-danger-tint px-4 py-3 text-destructive">
          <div className="text-xs font-semibold">
            Not confirmed by Amazon — {data.unconfirmedSends.length} {data.unconfirmedSends.length === 1 ? "reply" : "replies"} the VPS agent reported as sent
          </div>
          <ul className="mt-1.5 space-y-1 text-xs">
            {data.unconfirmedSends.map((u) => (
              <li key={u.messageId}>
                <button type="button" onClick={() => (onOpenCase ? onOpenCase(u.messageId) : openCaseInUrl(u.messageId))} className="text-left underline decoration-destructive/40 underline-offset-2 hover:decoration-destructive">
                  {u.buyer || "Buyer"} · {u.order || "no order ID"} · reported sent {formatEt(u.sentAt)}
                </button>{" "}
                — no confirmation email yet; check the thread in Seller Central.
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Warning for messages seen in mail but not ingested by the hub */}
      {data?.notIngested && data.notIngested.length > 0 && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-md border border-warn/30 bg-warn-tint px-4 py-3 text-warn-strong"
        >
          <div className="text-xs font-semibold">
            Warning — {data.notIngested.length} buyer{" "}
            {data.notIngested.length === 1 ? "message" : "messages"} in mail,
            not ingested by the hub
          </div>
          <ul className="mt-1.5 space-y-1 text-xs">
            {data.notIngested.map((item, idx) => (
              <li
                key={`${item.order || item.buyer}-${idx}`}
                className="flex flex-wrap items-center gap-x-2"
              >
                <span className="font-semibold">
                  {item.buyer || "Unknown buyer"}
                </span>
                <span>·</span>
                <span className="font-mono">{item.order || "No order ID"}</span>
                <span>·</span>
                <span>in mail, not ingested by the hub</span>
                {item.lastMessageAt && (
                  <>
                    <span>·</span>
                    <span className="tabular">
                      Last message: {formatEt(item.lastMessageAt)}
                    </span>
                  </>
                )}
                {item.deadline && (
                  <>
                    <span>·</span>
                    <span className="tabular font-semibold">
                      {item.overSla ? "Overdue since" : "Reply due"} {formatEt(item.deadline)} — answer in Seller Central
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* The queue: your move first; what is approved and on its way sits below */}
      <div className="py-1">
        {!data && !error ? (
          <p className="px-4 py-6 text-sm text-ink-3">Loading open cases…</p>
        ) : filteredActiveCases.length > 0 ? (
          <>
            {yourMove.length > 0 && renderCaseRows(yourMove)}
            {preparing.length > 0 && (
              <div className={cn(yourMove.length > 0 && "border-t border-rule")}>
                <div className="px-4 pt-2.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-ink-3 sm:px-5">
                  Preparing drafts · {preparing.length}
                </div>
                {renderCaseRows(preparing)}
              </div>
            )}
            {inProgress.length > 0 && (
              <div className={cn(yourMove.length > 0 && "border-t border-rule")}>
                <div className="px-4 pt-2.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-ink-3 sm:px-5">
                  Approved, on its way · {inProgress.length} — nothing to do here; they leave the list when Amazon confirms the reply
                </div>
                {renderCaseRows(inProgress)}
              </div>
            )}
            {yourMove.length === 0 && preparing.length === 0 && inProgress.length > 0 && <p className="px-4 pb-3 text-sm text-ink-2 sm:px-5">Nothing waits for your decision.</p>}
          </>
        ) : isStaleOrFailed ? (
          <p className="px-4 py-6 text-sm text-ink-2">
            Live queue status is unverified until the mail source refreshes.
          </p>
        ) : activeFilter !== "all" && activeCases.length > 0 ? (
          <div className="px-4 py-6 text-sm text-ink-2">
            No cases match this filter.{" "}
            <button
              type="button"
              onClick={() => setFilter("all")}
              className="font-medium text-green underline"
            >
              Show all {activeCases.length} waiting{" "}
              {activeCases.length === 1 ? "case" : "cases"}
            </button>
          </div>
        ) : (
          <p className="px-4 py-6 text-sm text-ink-2">
            No buyers currently waiting within the 7-day active window.
          </p>
        )}
      </div>

      {/* Collapsed aged group (> 7 days) */}
      {agedCases.length > 0 && (
        <details className="border-t border-rule px-4 py-3">
          <summary className="cursor-pointer select-none text-xs font-medium text-ink-2 hover:text-ink">
            Older than 7 days — check in Seller Central ({agedCases.length})
          </summary>
          <p className="mt-1.5 mb-2 text-xs text-ink-3">
            Unanswered buyer messages older than 7 days are listed for review
            rather than chased automatically. Click any row to inspect the case.
          </p>
          <div className="-mx-4 border-t border-rule">{renderCaseRows(agedCases)}</div>
        </details>
      )}
    </section>
  );
}
