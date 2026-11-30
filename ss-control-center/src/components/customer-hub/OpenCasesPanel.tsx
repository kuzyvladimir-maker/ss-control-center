"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { RefreshCw } from "lucide-react";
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

const TONE = {
  act: "bg-warn-tint text-warn-strong font-semibold",
  ok: "bg-green-soft text-green-ink",
  bad: "bg-danger-tint text-destructive font-semibold",
  plain: "bg-surface-tint text-ink-2 border border-rule",
  quiet: "bg-bg-elev text-ink-3",
};

/**
 * Where the case stands, as one line: whose move it is. An approved reply
 * shows who sends it (the VPS agent or the owner) and how that is going.
 */
function statusBadge(item: OpenCaseItem, autoSendOn: boolean): { label: string; className: string } {
  const stuck = item.urgencyFlags?.includes("send_stuck");
  switch (item.sendTaskStatus) {
    case "CLAIMED":
      return stuck ? { label: "Auto-send stuck on the VPS", className: TONE.bad } : { label: "Sending now", className: TONE.ok };
    case "QUEUED":
      if (item.sendMode === "manual") return { label: "Approved · you send it", className: TONE.plain };
      if (item.sendApprovalExpired) return { label: "Approval expired · approve again", className: TONE.act };
      if (!autoSendOn) return { label: "Approved · auto-send is off", className: TONE.act };
      return stuck ? { label: "Auto-send waiting too long", className: TONE.bad } : { label: "Queued for auto-send", className: TONE.ok };
    case "MANUAL":
      return { label: "Approved · you send it", className: TONE.plain };
    case "FAILED":
    case "BLOCKED":
      return { label: "Auto-send failed", className: TONE.bad };
    case "UNKNOWN":
      return { label: "Send result unknown", className: TONE.bad };
  }
  switch (item.cardStatus) {
    case "PUBLISHED":
    case "PENDING":
      return { label: item.urgencyFlags?.includes("card_stale") ? "Your decision needed (2h+)" : "Your decision needed", className: TONE.act };
    case "APPROVED":
      return { label: "Approved · you send it", className: TONE.plain };
    case "REWORK":
    case "WRONG":
      return { label: "Rebuilding with your note", className: TONE.plain };
    default:
      if (item.cardStatus) return { label: item.cardStatus, className: TONE.quiet };
      return { label: item.urgencyFlags?.includes("no_card") ? "No card yet" : "Collecting facts", className: item.urgencyFlags?.includes("no_card") ? TONE.act : TONE.quiet };
  }
}

function mailBadge(mail: string): { label: string; className: string } {
  if (mail === "awaiting") {
    return {
      label: "Mail: awaiting",
      className: "bg-surface-tint text-ink-2 border border-rule",
    };
  }
  return {
    label: "Mail: unverified",
    className: "bg-warn-tint text-warn-strong",
  };
}

function screenBadge(screenCheck: string): { label: string; className: string } {
  if (screenCheck === "listed") {
    return {
      label: "SC: listed",
      className: "bg-green-soft text-green-ink",
    };
  }
  if (screenCheck === "not_listed") {
    return {
      label: "SC: not listed",
      className: "bg-warn-tint text-warn-strong",
    };
  }
  return {
    label: "SC: unchecked",
    className: "bg-bg-elev text-ink-3",
  };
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

  const renderCaseRows = (rows: OpenCaseItem[]) => (
    <>
      {/* Phone: one tappable block per case — who, how late, whose move. */}
      <ul className="divide-y divide-rule sm:hidden">
        {rows.map((item) => {
          const id = item.id || item.messageId || "";
          const countdown = formatCountdown(liveHoursLeft(item, nowMs));
          const status = statusBadge(item, autoSendOn);
          return (
            <li key={`${id}:${item.order || "no-order"}`}>
              <button type="button" onClick={() => handleSelectCase(item)} className={cn("flex w-full items-start justify-between gap-3 px-4 py-3 text-left", id && selectedCaseId === id ? "bg-green-soft" : "active:bg-surface-tint")}>
                <span className="min-w-0">
                  <span className="block truncate text-[15px] font-semibold text-ink">{item.buyer || "Unknown buyer"}</span>
                  <span className="mt-0.5 block font-mono text-[12px] text-ink-2">{item.order || "No order ID"}</span>
                  <span className={cn("mt-1.5 inline-flex items-center rounded px-2 py-0.5 text-[11.5px] font-medium", status.className)}>{status.label}</span>
                </span>
                <span className="shrink-0 text-right">
                  <span
                    className={cn(
                      "inline-flex items-center rounded px-2 py-0.5 text-xs tabular",
                      countdown.tone === "overdue" ? "bg-danger-tint text-destructive font-semibold" : countdown.tone === "due_soon" ? "bg-warn-tint text-warn-strong font-semibold" : "bg-bg-elev text-ink-2 font-medium"
                    )}
                  >
                    {countdown.label}
                  </span>
                  <span className="mt-1 block text-[11px] text-ink-3 tabular">Due {formatEt(item.deadline)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    <div className="hidden overflow-x-auto sm:block">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-rule bg-surface-tint text-[11px] font-mono uppercase tracking-wider text-ink-3">
            <th className="px-4 py-2.5">Buyer / order</th>
            <th className="px-3 py-2.5">Buyer wrote (ET)</th>
            <th className="px-3 py-2.5">24h deadline</th>
            <th className="px-3 py-2.5">Status</th>
            <th className="px-3 py-2.5">Evidence</th>
            <th className="px-4 py-2.5 text-right">Case</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const id = item.id || item.messageId || "";
            const hours = liveHoursLeft(item, nowMs);
            const countdown = formatCountdown(hours);
            const status = statusBadge(item, autoSendOn);
            const mail = mailBadge(item.mail);
            const screen = screenBadge(item.screenCheck);
            const selected = Boolean(id && selectedCaseId === id);

            return (
              <tr
                key={`${id}:${item.order || "no-order"}`}
                role="button"
                tabIndex={0}
                onClick={() => handleSelectCase(item)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleSelectCase(item);
                  }
                }}
                className={cn(
                  "border-b border-rule last:border-b-0 cursor-pointer transition-colors",
                  selected
                    ? "bg-green-soft"
                    : "hover:bg-surface-tint"
                )}
              >
                <td className="px-4 py-3 align-top">
                  <div className="font-semibold text-ink">
                    {item.buyer || "Unknown buyer"}
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-ink-2">
                    {item.order || "No order ID"}
                  </div>
                </td>
                <td className="px-3 py-3 align-top text-xs text-ink-2 tabular whitespace-nowrap">
                  {formatEt(item.receivedAt)}
                </td>
                <td className="px-3 py-3 align-top whitespace-nowrap">
                  <span
                    className={cn(
                      "inline-flex items-center rounded px-2 py-0.5 text-xs tabular",
                      countdown.tone === "overdue"
                        ? "bg-danger-tint text-destructive font-semibold"
                        : countdown.tone === "due_soon"
                          ? "bg-warn-tint text-warn-strong font-semibold"
                          : "bg-bg-elev text-ink-2 font-medium"
                    )}
                  >
                    {countdown.label}
                  </span>
                  <div className="mt-1 text-[11px] text-ink-3 tabular">
                    Due {formatEt(item.deadline)}
                  </div>
                </td>
                <td className="px-3 py-3 align-top whitespace-nowrap">
                  <span className={cn("inline-flex items-center rounded px-2 py-0.5 text-[11.5px] font-medium", status.className)}>{status.label}</span>
                </td>
                <td className="px-3 py-3 align-top">
                  <div className="flex flex-wrap gap-1">
                    <span
                      className={cn(
                        "inline-flex items-center rounded px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap",
                        mail.className
                      )}
                    >
                      {mail.label}
                    </span>
                    <span
                      className={cn(
                        "inline-flex items-center rounded px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap",
                        screen.className
                      )}
                    >
                      {screen.label}
                    </span>
                  </div>
                </td>
                <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                  <span className="text-xs font-medium text-green">
                    {selected ? "Open" : "Open case →"}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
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

      {/* Primary open-cases rows */}
      <div className="py-1">
        {!data && !error ? (
          <p className="px-4 py-6 text-sm text-ink-3">Loading open cases…</p>
        ) : filteredActiveCases.length > 0 ? (
          renderCaseRows(filteredActiveCases)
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
          <div className="-mx-4 border-t border-rule">
            {renderCaseRows(agedCases)}
          </div>
        </details>
      )}
    </section>
  );
}
