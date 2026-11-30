"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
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
  renderCase?: (messageId: string) => ReactNode;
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
function statusBadge(item: OpenCaseItem, autoSendOn: boolean): { label: string; tone: StatusTone } {
  const stuck = item.urgencyFlags?.includes("send_stuck");
  switch (item.sendTaskStatus) {
    case "CLAIMED":
      return stuck ? { label: "Auto-send stuck on the VPS", tone: "bad" } : { label: "Sending now", tone: "ok" };
    case "QUEUED":
      if (item.sendMode === "manual") return { label: "Approved · you send it", tone: "plain" };
      if (item.sendApprovalExpired) return { label: "Approval expired · approve again", tone: "act" };
      if (!autoSendOn) return { label: "Approved · NOT sent, auto-send is off", tone: "act" };
      return stuck ? { label: "NOT sent · waiting too long", tone: "bad" } : { label: "Approved · NOT sent yet", tone: "act" };
    case "MANUAL":
      return { label: "Approved · you send it", tone: "plain" };
    case "FAILED":
    case "BLOCKED":
      return { label: "Auto-send failed", tone: "bad" };
    case "UNKNOWN":
      return item.sendLeftList ? { label: "Sent · awaiting Amazon's confirmation", tone: "ok" } : { label: "Send result unknown", tone: "bad" };
  }
  switch (item.cardStatus) {
    case "PUBLISHED":
    case "PENDING":
      return { label: "Your decision needed", tone: "act" };
    case "APPROVED":
      return { label: "Approved · you send it", tone: "plain" };
    case "REWORK":
    case "WRONG":
      return { label: "Rebuilding with your note", tone: "plain" };
    default:
      if (item.cardStatus) return { label: item.cardStatus, tone: "quiet" };
      return item.urgencyFlags?.includes("no_card") ? { label: "No card yet", tone: "act" } : { label: "Collecting facts", tone: "quiet" };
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
  // Where the open case is drawn is decided once, when it is opened, and then
  // kept: an editor that jumped between the list and the slot above it —
  // because the queue finished loading, or a filter changed — would lose what
  // the owner had typed. Opened from a card of the list → in place of that
  // card. Opened by a link before the queue answered, or not in the list →
  // above the list, at once.
  const inVisibleList = Boolean(selectedCaseId && filteredActiveCases.some((m) => idOf(m) === selectedCaseId));
  const placementRef = useRef<{ id: string; where: "inline" | "top" } | null>(null);
  if (!selectedCaseId) placementRef.current = null;
  else if (placementRef.current?.id !== selectedCaseId) placementRef.current = { id: selectedCaseId, where: data && inVisibleList ? "inline" : "top" };
  const openInList = Boolean(selectedCaseId && renderCase && placementRef.current?.where === "inline" && inVisibleList);
  const openRef = useRef<HTMLLIElement | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);
  // A case unfolds from its first line: who, the deadline, the facts.
  useEffect(() => {
    if (!selectedCaseId || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
    window.requestAnimationFrame(() => (openRef.current ?? topRef.current)?.scrollIntoView?.({ behavior: "smooth", block: "start" }));
  }, [selectedCaseId, openInList]);

  /**
   * The queue as cards on half-tones: the tone says whose move it is, the
   * chip on the right how late it is. `unfold` = the selected case opens in
   * place of its card (the main list); elsewhere a card only points to it.
   */
  const renderCaseRows = (rows: OpenCaseItem[], unfold = false) => (
    <ul className="space-y-2 px-3 py-2.5 sm:px-4">
      {rows.map((item) => {
        const id = idOf(item);
        const selected = Boolean(id && selectedCaseId === id);
        // Drawn here only when it was opened from this list; otherwise it stands above the list.
        if (selected && unfold && openInList && renderCase) {
          return (
            <li key={`${id}:open`} ref={openRef} className="scroll-mt-4 space-y-2">
              {renderCase(id)}
            </li>
          );
        }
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

      {/* A case that is open but not in the list below (answered, filtered out, older than 7 days). */}
      {selectedCaseId && renderCase && !openInList && (
        <div ref={topRef} className="scroll-mt-4 space-y-2 px-3 pt-3 sm:px-4">
          {renderCase(selectedCaseId)}
        </div>
      )}

      {/* The queue: one card per case, unfolding in place */}
      <div className="py-1">
        {!data && !error ? (
          <p className="px-4 py-6 text-sm text-ink-3">Loading open cases…</p>
        ) : filteredActiveCases.length > 0 ? (
          renderCaseRows(filteredActiveCases, true)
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
