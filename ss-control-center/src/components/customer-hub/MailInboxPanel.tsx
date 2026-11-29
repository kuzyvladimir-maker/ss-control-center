"use client";

import { useEffect, useState } from "react";
import { openCaseInUrl } from "./case-navigation";

interface Message {
  id: string;
  date: string;
  sender: string;
  text: string;
  truncated?: boolean;
}

interface Thread {
  account: string;
  buyer: string;
  date: string;
  subject: string;
  thread: string;
  mailLink: string;
  messageId: string | null;
  order: string | null;
  cardStatus: string | null;
  lastMessageAt?: string;
  lastSender?: string;
  status: string;
  statusReason?: string;
  messages?: Message[];
  stale: boolean;
}

interface Inbox {
  stale: boolean;
  historyAvailable: boolean;
  lookbackDays: number;
  lastSuccessfulCheckAt: string | null;
  accounts: {
    account: string;
    state: string;
    lastSuccessfulCheckAt: string | null;
    error: string | null;
  }[];
  threads: Thread[];
}

const REFRESH_INTERVAL_MS = 120_000;

const when = (date: string | null) =>
  date
    ? new Date(date).toLocaleString("en-US", {
        timeZone: "America/New_York",
        timeZoneName: "short",
      })
    : "Never";

const labels: Record<string, string> = {
  awaiting_reply: "Buyer last in mail",
  sent: "Sent",
  resolved: "Resolved (ignore list)",
  needs_review: "No reply found in older mail",
};

const keyOf = (t: Thread) => `${t.account}:${t.thread}`;

export default function MailInboxPanel({
  showQueue = true,
  period = 30,
  onOpenCase,
}: {
  showQueue?: boolean;
  period?: number;
  onOpenCase?: (messageId: string) => void;
}) {
  const [data, setData] = useState<Inbox | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const refresh = () =>
      fetch("/api/customer-hub/mail-inbox?view=all", { cache: "no-store" })
        .then(async (r) => {
          const d = await r.json();
          if (!r.ok) throw Error(d.error || `HTTP ${r.status}`);
          return d;
        })
        .then((d) => {
          if (active) {
            setData(d);
            setError(null);
          }
        })
        .catch((e) => {
          if (active) setError(`Mail history unavailable: ${e.message}`);
        });
    window.addEventListener("cs-mail-refresh", refresh);
    void refresh();
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("cs-mail-refresh", refresh);
    };
  }, []);

  async function checkMail() {
    setChecking(true);
    setError(null);
    setNotice("Mail check requested. Waiting for the server worker…");
    try {
      const response = await fetch("/api/customer-hub/mail-refresh", {
        method: "POST",
      });
      const job = await response.json();
      if (!response.ok) throw Error(job.error || `HTTP ${response.status}`);
      const until = Date.now() + 180_000;
      while (Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const r = await fetch("/api/customer-hub/mail-refresh", {
          cache: "no-store",
        });
        const state = await r.json();
        if (!r.ok) throw Error(state.error || `HTTP ${r.status}`);
        if (state.id !== job.id)
          throw Error(
            "Mail check was replaced; refresh the view for its status."
          );
        if (state.status === "failed")
          throw Error(state.error || "Mail check failed");
        if (state.status === "completed") {
          window.dispatchEvent(new Event("cs-mail-refresh"));
          setNotice(
            "Mail checked successfully; history and counts refreshed."
          );
          return;
        }
      }
      throw Error(
        "Mail check is still pending. The previous successful check remains visible; try refreshing the view shortly."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Mail check failed");
      setNotice(null);
    } finally {
      setChecking(false);
    }
  }

  const handleOpenCase = (messageId: string) => {
    if (onOpenCase) {
      onOpenCase(messageId);
    } else {
      openCaseInUrl(messageId);
    }
  };

  const days = Math.min(30, period);
  const cutoff =
    data?.lastSuccessfulCheckAt && Number.isFinite(Date.parse(data.lastSuccessfulCheckAt))
      ? Date.parse(data.lastSuccessfulCheckAt) - days * 86400_000
      : null;
  const threads = (data?.threads || []).filter(
    (t) =>
      !t.lastMessageAt ||
      cutoff === null ||
      Date.parse(t.lastMessageAt) >= cutoff
  );
  const shown = threads.filter((t) => filter === "all" || t.status === filter);
  const active = threads.find((t) => keyOf(t) === selected);

  return (
    <section
      className="space-y-3 rounded-lg border border-rule bg-surface p-4"
      aria-label="Amazon mail history"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">
          Amazon mail history
        </h2>
        <span className="text-xs text-ink-3">
          Last successful mail check:{" "}
          <strong className="text-ink-2">
            {when(data?.lastSuccessfulCheckAt ?? null)}
          </strong>
        </span>
      </div>
      <p className="text-xs text-ink-2">
        Archive for the last {days} days ({threads.length} conversations). Click
        any row linked to a hub case to open it, or expand messages inline.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-ink-2">
          {notice}
        </p>
      )}
      {data?.stale && (
        <ul className="space-y-1 text-xs text-warn-strong">
          {data.accounts.map((a) => (
            <li key={a.account}>
              {a.account}: {a.state} · Last success:{" "}
              {when(a.lastSuccessfulCheckAt)}
              {a.error ? ` · ${a.error}` : ""}
            </li>
          ))}
        </ul>
      )}
      {showQueue && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {(["all", "sent", "resolved", "needs_review"] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                aria-pressed={filter === f}
                className={`rounded border px-3 py-1 text-xs font-medium ${
                  filter === f
                    ? "border-green bg-green-soft font-semibold text-green-ink"
                    : "border-rule text-ink-2 hover:bg-surface-tint"
                }`}
              >
                {f === "all"
                  ? "All"
                  : f === "resolved"
                    ? "Resolved"
                    : f === "needs_review"
                      ? "Needs review"
                      : labels[f]}{" "}
                (
                {f === "all"
                  ? threads.length
                  : threads.filter((t) => t.status === f).length}
                )
              </button>
            ))}
            <button
              type="button"
              className="rounded border border-rule bg-surface-tint px-3 py-1 text-xs font-medium text-ink hover:bg-bg-elev disabled:opacity-50"
              onClick={checkMail}
              disabled={checking}
            >
              {checking ? "Checking mail…" : "Refresh mail history"}
            </button>
          </div>
          {!data ? (
            <p className="text-sm text-ink-3">Loading mail history…</p>
          ) : !data.historyAvailable ? (
            <p className="text-sm text-ink-2">
              Full mail history has not been published. Request a mail check; an
              empty archive does not mean there are no conversations.
            </p>
          ) : !shown.length ? (
            <p className="text-sm text-ink-2">
              No conversations in this filter. Select All to see the full
              history.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-rule text-[11px] font-mono uppercase tracking-wider text-ink-3">
                    <th className="p-2">Last message</th>
                    <th className="p-2">Buyer / order</th>
                    <th className="p-2">Last sender</th>
                    <th className="p-2">Status</th>
                    <th className="p-2">Conversation</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((t) => {
                    const hasCase = Boolean(t.messageId);
                    return (
                      <tr
                        key={keyOf(t)}
                        role={hasCase ? "button" : undefined}
                        tabIndex={hasCase ? 0 : undefined}
                        onClick={() => {
                          if (t.messageId) handleOpenCase(t.messageId);
                        }}
                        onKeyDown={(e) => {
                          if (
                            t.messageId &&
                            (e.key === "Enter" || e.key === " ")
                          ) {
                            e.preventDefault();
                            handleOpenCase(t.messageId);
                          }
                        }}
                        className={`border-b border-rule ${
                          hasCase
                            ? "cursor-pointer hover:bg-surface-tint"
                            : ""
                        }`}
                      >
                        <td className="p-2 text-xs text-ink-2 tabular">
                          {when(t.lastMessageAt || null)}
                        </td>
                        <td className="p-2">
                          <strong className="text-ink">{t.buyer}</strong>
                          <p className="font-mono text-xs text-ink-2">
                            {t.order || "Order not found in email"}
                          </p>
                          <p className="text-xs text-ink-3">{t.account}</p>
                        </td>
                        <td className="p-2 text-xs text-ink-2">
                          {t.lastSender === "seller"
                            ? "Salutem / seller"
                            : t.lastSender === "buyer"
                              ? "Buyer"
                              : "Unknown"}
                        </td>
                        <td className="p-2 text-xs text-ink-2">
                          {labels[t.status] || t.status}
                        </td>
                        <td className="p-2">
                          <div className="flex flex-wrap items-center gap-3 text-xs">
                            {t.messageId && (
                              <span className="font-medium text-green underline">
                                Open case →
                              </span>
                            )}
                            <button
                              type="button"
                              className="text-ink-2 underline hover:text-ink"
                              aria-expanded={selected === keyOf(t)}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelected(
                                  selected === keyOf(t) ? null : keyOf(t)
                                );
                              }}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              View messages ({t.messages?.length ?? 0})
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {active && (
            <article
              aria-label={`Conversation with ${active.buyer}`}
              className="space-y-3 rounded border border-rule p-4"
            >
              <div className="flex justify-between gap-2">
                <h3 className="font-semibold">
                  {active.buyer} · {active.order || active.subject}
                </h3>
                <button
                  type="button"
                  className="text-xs text-ink-2 underline"
                  onClick={() => setSelected(null)}
                >
                  Close conversation
                </button>
              </div>
              <p className="text-xs text-ink-2">
                {labels[active.status]}
                {active.statusReason === "ignore_list"
                  ? " — manually excluded by the source ignore list; this is not proof of a sent reply."
                  : ""}
              </p>
              {active.messages?.map((m) => (
                <div key={m.id} className="border-t border-rule pt-3">
                  <p className="text-xs font-semibold">
                    {m.sender === "seller" ? "Seller reply" : "Buyer message"} ·{" "}
                    {when(m.date)}
                  </p>
                  <p className="mt-2 whitespace-pre-wrap break-words text-sm">
                    {m.text || "Message body unavailable in the mail source."}
                  </p>
                  {m.truncated && (
                    <p className="text-xs text-destructive">
                      Long message truncated; open the original email for the
                      remainder.
                    </p>
                  )}
                </div>
              ))}
              <a
                className="text-xs text-green underline"
                href={active.mailLink}
                target="_blank"
                rel="noreferrer"
              >
                Open original mail thread ↗
              </a>
            </article>
          )}
        </>
      )}
    </section>
  );
}
