"use client";

/**
 * The owner's decision on one buyer case, made here in the command center
 * (owner, 2026-11-29: no agent in between). Shows the card the hub prepared —
 * what the buyer wrote, the facts, the proposed reply — and takes the
 * decision: approve (optionally with his own text), rework, or wrong.
 * Nothing on this card sends to a buyer: after approval the text is copied
 * into Seller Central by hand until automatic sending is switched on.
 */
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

interface CardPayload {
  kind?: "info" | "alert";
  alertRu?: string | null;
  orderId?: string | null;
  store?: string;
  clientRu?: string;
  clientOriginal?: string;
  historyRu?: string | null;
  dataRu?: string[];
  missingRu?: string | null;
  decisionRu?: string;
  draftRu?: string | null;
  draftEn?: string;
}

interface CardResponse {
  message: { id: string; amazonOrderId: string | null; customerName: string | null; status: string; responseSentAt: string | null; responseSentVia: string | null; deadline: string };
  card: { id: string; version: number; status: string; createdAt: string; decision: string | null; decidedAt: string | null; ownerComment: string | null; payload: CardPayload | null } | null;
  finalReply: string | null;
  canDecide: boolean;
  actionable: boolean;
  send: { id: string; status: string; approvedAt: string | null; error: string | null } | null;
  transportEnabled: boolean;
  error?: string;
}

type Mode = "idle" | "rework" | "wrong";

function formatEt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

function countdown(deadline: string): { label: string; overdue: boolean; soon: boolean } {
  const hours = (Date.parse(deadline) - Date.now()) / 3_600_000;
  if (!Number.isFinite(hours)) return { label: "deadline unknown", overdue: false, soon: false };
  if (hours <= 0) return { label: `overdue by ${Math.max(1, Math.round(-hours))} h`, overdue: true, soon: false };
  return { label: `${hours < 1 ? "under 1" : Math.round(hours)} h left`, overdue: false, soon: hours < 6 };
}

export default function DecisionCard({ messageId, onDecided }: { messageId: string; onDecided?: () => void }) {
  const [data, setData] = useState<CardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("idle");
  const [comment, setComment] = useState("");
  const [refundOk, setRefundOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);

  const load = useCallback(
    async (keepText = false) => {
      try {
        const res = await fetch(`/api/customer-hub/cards?messageId=${encodeURIComponent(messageId)}`, { cache: "no-store" });
        const body = (await res.json()) as CardResponse;
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        setData(body);
        setError(null);
        if (!keepText) setText(body.finalReply || body.card?.payload?.draftEn || "");
      } catch (e) {
        setError(e instanceof Error ? e.message : "Card unavailable");
      }
    },
    [messageId]
  );

  useEffect(() => {
    setData(null);
    setMode("idle");
    setComment("");
    setNotice(null);
    setRefundOk(false);
    void load();
  }, [load]);

  const act = async (action: "approve" | "wrong" | "rework") => {
    if (!data?.card) return;
    setBusy(true);
    setError(null);
    try {
      const draft = data.card.payload?.draftEn || "";
      const body: Record<string, unknown> = { action };
      if (action === "approve") {
        if (text.trim() && text.trim() !== draft.trim()) body.overrideText = text;
        if (refundOk) body.refundAuthorized = true;
      } else {
        body.comment = comment;
      }
      const res = await fetch(`/api/customer-hub/cards/${data.card.id}/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || `HTTP ${res.status}`);
      if (action === "approve") {
        setNotice(result.noteRu || "Approved.");
      } else if (result.askOwnerRu) {
        setNotice(result.askOwnerRu);
      } else {
        setNotice("Saved. The hub is rebuilding the card with your comment — refresh in about a minute.");
        setMode("idle");
        setComment("");
      }
      await load(action === "approve");
      onDecided?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    await navigator.clipboard?.writeText?.(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!data && !error) return <section className="rounded-lg border border-rule bg-surface px-4 py-6 text-sm text-ink-3">Loading the decision card…</section>;
  if (!data) return <section role="alert" className="rounded-lg border border-danger/30 bg-danger-tint px-4 py-3 text-sm text-destructive">Decision card unavailable: {error}</section>;

  const card = data.card;
  const p = card?.payload || null;
  const due = countdown(data.message.deadline);
  const answered = Boolean(data.message.responseSentAt) || ["SENT", "RESOLVED", "CLOSED"].includes(data.message.status);
  const approved = card?.status === "APPROVED";
  const info = p?.kind === "info";
  const needsRefundOk = Boolean(error && /refund/i.test(error));

  return (
    <section aria-label="Decision card" className="rounded-lg border border-rule bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-ink">
            {answered ? "Answered" : approved ? "Approved — send this reply" : info ? "Information" : card ? "Your decision is needed" : "No card yet"}
          </h2>
          <p className="mt-0.5 text-xs text-ink-3">
            {data.message.customerName || "Buyer"} · <span className="font-mono">{data.message.amazonOrderId || "no order ID"}</span>
            {card ? ` · card v${card.version}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!answered && (
            <span className={cn("inline-flex items-center rounded px-2 py-0.5 text-xs font-semibold tabular", due.overdue ? "bg-danger-tint text-destructive" : due.soon ? "bg-warn-tint text-warn-strong" : "bg-bg-elev text-ink-2")}>
              {due.label} · due {formatEt(data.message.deadline)}
            </span>
          )}
          <button type="button" onClick={() => void load(true)} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-rule bg-surface-tint px-2.5 text-xs font-medium text-ink hover:bg-bg-elev">
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
      </div>

      <div className="space-y-4 px-4 py-4">
        {!card && <p className="text-sm text-ink-2">The hub is still collecting the facts for this case. A card appears here within about 15 minutes of the buyer&apos;s email.</p>}

        {p?.alertRu && <div role="alert" className="rounded-md border border-danger/30 bg-danger-tint px-3.5 py-2 text-sm font-medium text-destructive">{p.alertRu}</div>}

        {p && (
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between">
                  <h3 className="text-[11px] font-mono uppercase tracking-wider text-ink-3">Buyer wrote</h3>
                  {p.clientOriginal && (
                    <button type="button" onClick={() => setShowOriginal((v) => !v)} className="text-xs font-medium text-green underline">
                      {showOriginal ? "Show translation" : "Show original"}
                    </button>
                  )}
                </div>
                <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{showOriginal ? p.clientOriginal : p.clientRu}</p>
              </div>
              {p.historyRu && (
                <div>
                  <h3 className="text-[11px] font-mono uppercase tracking-wider text-ink-3">Earlier in this thread</h3>
                  <p className="mt-1 whitespace-pre-wrap text-xs text-ink-2">{p.historyRu}</p>
                </div>
              )}
              {p.dataRu && p.dataRu.length > 0 && (
                <div>
                  <h3 className="text-[11px] font-mono uppercase tracking-wider text-ink-3">Facts</h3>
                  <ul className="mt-1 space-y-1 text-xs text-ink-2">
                    {p.dataRu.map((line, i) => (
                      <li key={i} className="whitespace-pre-wrap border-b border-rule pb-1 last:border-b-0">{line}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="space-y-3">
              {p.missingRu && (
                <div className="rounded-md border border-warn/30 bg-warn-tint px-3.5 py-2 text-xs text-warn-strong">
                  <div className="font-semibold">Facts are missing — no reply is proposed</div>
                  <p className="mt-0.5 whitespace-pre-wrap">{p.missingRu}</p>
                </div>
              )}
              {p.decisionRu && (
                <div>
                  <h3 className="text-[11px] font-mono uppercase tracking-wider text-ink-3">Proposed decision</h3>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{p.decisionRu}</p>
                </div>
              )}
              {!info && (p.draftEn || text) && (
                <div>
                  <h3 className="text-[11px] font-mono uppercase tracking-wider text-ink-3">Reply to the buyer (edit if needed)</h3>
                  <textarea
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    readOnly={approved || answered || !data.canDecide}
                    rows={Math.min(16, Math.max(6, text.split("\n").length + 1))}
                    className="mt-1 w-full rounded-md border border-rule bg-surface-tint px-3 py-2 font-mono text-xs text-ink focus:outline-none focus:ring-2 focus:ring-green"
                  />
                  {p.draftRu && (
                    <details className="mt-1">
                      <summary className="cursor-pointer select-none text-xs font-medium text-ink-2">Russian translation of the proposed reply</summary>
                      <p className="mt-1 whitespace-pre-wrap text-xs text-ink-2">{p.draftRu}</p>
                    </details>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {error && <div role="alert" className="rounded-md border border-danger/30 bg-danger-tint px-3.5 py-2 text-sm text-destructive">{error}</div>}
        {notice && <div className="rounded-md border border-rule bg-green-soft px-3.5 py-2 text-sm text-green-ink">{notice}</div>}

        {card && !info && !answered && (
          <div className="border-t border-rule pt-3">
            {approved ? (
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" onClick={() => void copy()} className="inline-flex h-9 items-center gap-2 rounded-md bg-green px-4 text-sm font-semibold text-green-cream hover:bg-green-deep">
                  {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy reply"}
                </button>
                <p className="text-xs text-ink-2">
                  {data.transportEnabled
                    ? "Queued for the VPS agent: it sends the reply and confirms it is visible in the thread."
                    : "Paste it into the thread in Seller Central and press Send. The hub closes this case when Amazon's confirmation email arrives."}
                </p>
              </div>
            ) : !data.canDecide ? (
              <p className="text-xs text-ink-3">Only the owner decides on replies.</p>
            ) : !data.actionable ? (
              <p className="text-xs text-ink-3">This card is {card.status.toLowerCase()} — a newer version is being prepared. Refresh in a minute.</p>
            ) : mode === "idle" ? (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" disabled={busy || !text.trim() || Boolean(p?.missingRu)} onClick={() => void act("approve")} className="inline-flex h-9 items-center gap-2 rounded-md bg-green px-4 text-sm font-semibold text-green-cream hover:bg-green-deep disabled:opacity-50">
                  <Check size={14} /> {busy ? "Saving…" : text.trim() !== (p?.draftEn || "").trim() ? "Approve my text" : "Approve reply"}
                </button>
                <button type="button" disabled={busy} onClick={() => setMode("rework")} className="h-9 rounded-md border border-rule bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-tint">
                  Rework this reply
                </button>
                <button type="button" disabled={busy} onClick={() => setMode("wrong")} className="h-9 rounded-md border border-rule bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-tint">
                  Wrong decision
                </button>
                {needsRefundOk && (
                  <label className="ml-2 inline-flex items-center gap-1.5 text-xs text-ink-2">
                    <input type="checkbox" checked={refundOk} onChange={(e) => setRefundOk(e.target.checked)} /> I authorize the refund this reply promises
                  </label>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-ink-2">
                  {mode === "wrong"
                    ? "What is wrong, and how should cases like this be handled? The hub keeps it as a rule for future cases."
                    : "What should change in this reply? The hub rebuilds the card with your comment."}
                </label>
                <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3} placeholder="Russian is fine" className="w-full rounded-md border border-rule bg-surface-tint px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-green" />
                <div className="flex gap-2">
                  <button type="button" disabled={busy || !comment.trim()} onClick={() => void act(mode)} className="h-9 rounded-md bg-green px-4 text-sm font-semibold text-green-cream hover:bg-green-deep disabled:opacity-50">
                    {busy ? "Saving…" : mode === "wrong" ? "Save rule and rebuild" : "Rebuild the reply"}
                  </button>
                  <button type="button" disabled={busy} onClick={() => setMode("idle")} className="h-9 rounded-md border border-rule bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-tint">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
