"use client";

/**
 * The owner's decision on one buyer case, made here in the command center
 * (owner, 2026-11-29: no agent in between). This card IS the case view.
 *
 * It reads in the order he works: who and how urgent → the three things he
 * used to paste as screenshots (the buyer's message, the order, the delivery)
 * → the proposed decision in one line → the reply, Russian next to English →
 * the decision buttons, always in reach. Sources, rule identifiers and raw
 * fact lines live under "Details and sources".
 *
 * Nothing on this card sends to a buyer: after approval the text is copied
 * into Seller Central by hand until automatic sending is switched on.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Ban, Check, ChevronDown, Copy, Info, RefreshCw, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CardSummary } from "@/lib/customer-hub/card-summary";
import { BlockLabel, BuyerBlock, DeliveryBlock, OrderBlock, TypeTag } from "./DecisionCardFacts";
import DecisionCardReply from "./DecisionCardReply";
import { actionLabel, countdown, formatEt, formatScan, money, payerLabel } from "./decision-card-format";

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
  /** The case as structured data (card-summary.ts). Absent only on an older server. */
  summary?: CardSummary | null;
  /** False = the facts were collected again after this card was written. */
  factsMatchCard?: boolean | null;
  canDecide: boolean;
  actionable: boolean;
  send: { id: string; status: string; approvedAt: string | null; error: string | null } | null;
  transportEnabled: boolean;
  error?: string;
}

type Mode = "idle" | "rework" | "wrong";

const PAD = "px-5 sm:px-7";

function Callout({ tone, children }: { tone: "danger" | "warn"; children: ReactNode }) {
  return (
    <div role={tone === "danger" ? "alert" : "note"} className={cn("flex gap-3 rounded-xl px-4 py-3.5 text-[14.5px] leading-snug", tone === "danger" ? "bg-danger-tint text-destructive" : "bg-warn-tint text-warn-strong")}>
      <TriangleAlert size={18} className="mt-px shrink-0" />
      <div className="min-w-0 font-medium">{children}</div>
    </div>
  );
}

export default function DecisionCard({ messageId, onDecided, onClose }: { messageId: string; onDecided?: () => void; onClose?: () => void }) {
  const [data, setData] = useState<CardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("idle");
  const [comment, setComment] = useState("");
  const [refundOk, setRefundOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [allReasons, setAllReasons] = useState(false);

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
    setAllReasons(false);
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

  if (!data && !error) return <section className="rounded-[14px] border border-rule bg-surface px-7 py-10 text-[15px] text-ink-3">Loading the case…</section>;
  if (!data) return <section role="alert" className="rounded-[14px] border border-danger/30 bg-danger-tint px-7 py-5 text-[15px] text-destructive">Decision card unavailable: {error}</section>;

  const card = data.card;
  const p = card?.payload || null;
  const s = data.summary || null;
  const due = countdown(data.message.deadline);
  const answered = Boolean(data.message.responseSentAt) || ["SENT", "RESOLVED", "CLOSED"].includes(data.message.status);
  const approved = card?.status === "APPROVED";
  const info = p?.kind === "info";
  const needsRefundOk = Boolean(error && /refund/i.test(error));
  const draft = p?.draftEn || "";
  const edited = text.trim() !== draft.trim();

  const state = answered ? "Answered" : approved ? "Approved — send this reply" : info ? "Information" : card ? "Your decision is needed" : "No card yet";
  const waiting = !answered && !approved && !info && Boolean(card);
  const buyerName = s?.buyer.name || data.message.customerName || "Buyer";
  const orderId = s?.order.orderId || data.message.amazonOrderId;
  const product = s?.order.lines.length ? s.order.lines.map((l) => (s.order.lines.length > 1 || (l.qty ?? 1) > 1 ? `${l.qty ?? "?"} × ${l.title}` : l.title)).join(" · ") : null;
  const total = money(s?.order.total);

  const decision = s?.decision || null;
  const structured = Boolean(decision?.structured && decision.headline);
  const brief = (p?.decisionRu || "").trim();
  const reasons = decision?.reasons || [];
  const shownReasons = allReasons ? reasons : reasons.slice(0, 3);
  const warnings = (s ? s.warnings : p?.alertRu ? [{ tone: "danger" as const, text: p.alertRu }] : []).filter((w) => w.text);
  const callouts = warnings.filter((w) => w.tone !== "note");
  const notes = warnings.filter((w) => w.tone === "note");
  const missing = s?.missing.length ? s.missing : p?.missingRu ? [p.missingRu] : [];
  const action = actionLabel(decision?.action);
  const payer = payerLabel(decision?.whoPays);
  const showDecision = Boolean(p && (brief || missing.length || callouts.length));
  const showReply = Boolean(p && !info && (draft || text));
  const hasFacts = Boolean(s && (s.order.orderId || s.order.lines.length || s.delivery.state !== "unknown"));

  return (
    <section aria-label="Decision card" className="overflow-clip rounded-[14px] border border-rule bg-surface shadow-[0_1px_2px_rgba(21,32,27,0.04)]">
      {/* ── Who, what, how urgent ─────────────────────────────────── */}
      <header className={cn(PAD, "pb-5 pt-4")}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-ink-3">
            <span className={cn("size-[7px] shrink-0 rounded-full", waiting ? (due.overdue ? "bg-danger" : "bg-green") : answered || approved ? "bg-green" : "bg-ink-4")} />
            <h2 className={cn("truncate", waiting ? "text-ink" : "text-ink-2")}>{state}</h2>
            {card && <span className="hidden shrink-0 text-ink-4 sm:inline">· card v{card.version}</span>}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button type="button" onClick={() => void load(true)} aria-label="Refresh the card" className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-ink-2 hover:bg-bg-elev hover:text-ink">
              <RefreshCw size={14} /> <span className="hidden sm:inline">Refresh</span>
            </button>
            {onClose && (
              <button type="button" onClick={onClose} aria-label="Close the case" className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-ink-2 hover:bg-bg-elev hover:text-ink">
                <X size={15} /> <span className="hidden sm:inline">Close</span>
              </button>
            )}
          </div>
        </div>

        <div className="mt-2.5 flex flex-col gap-4 md:flex-row md:items-start md:justify-between md:gap-8">
          <div className="min-w-0">
            <div className="text-[26px] font-semibold leading-[1.1] tracking-tight text-ink">{buyerName}</div>
            {product && <p className="mt-2 line-clamp-2 max-w-[64ch] text-[15px] leading-snug text-ink-2">{product}</p>}
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[14px]">
              <span className="font-mono text-[13px] text-ink">{orderId || "no order ID"}</span>
              {total && <span className="tabular font-semibold text-ink">{total}</span>}
              <TypeTag type={s?.order.productType ?? null} />
              {s?.buyer.viaAmazonSupport && <span className="inline-flex h-[22px] items-center rounded bg-warn-tint px-2 text-[12px] font-semibold text-warn-strong">Amazon Customer Service request</span>}
            </div>
          </div>

          {!answered ? (
            <div className={cn("shrink-0 rounded-xl px-4 py-3 md:min-w-[212px] md:text-right", due.overdue ? "bg-danger-tint" : due.soon ? "bg-warn-tint" : "bg-surface-tint")}>
              <div className={cn("font-mono text-[10.5px] uppercase tracking-[0.14em]", due.overdue ? "text-destructive/80" : due.soon ? "text-warn-strong/80" : "text-ink-3")}>Reply deadline</div>
              <div className={cn("tabular mt-1 text-[22px] font-semibold leading-none tracking-tight", due.overdue ? "text-destructive" : due.soon ? "text-warn-strong" : "text-ink")}>{due.label}</div>
              <div className={cn("tabular mt-1.5 text-[12.5px]", due.overdue ? "text-destructive/80" : due.soon ? "text-warn-strong/80" : "text-ink-3")}>
                {due.overdue ? "was due" : "due"} {formatEt(data.message.deadline, { weekday: true })} ET
              </div>
            </div>
          ) : (
            data.message.responseSentAt && (
              <div className="shrink-0 rounded-xl bg-green-soft px-4 py-3 md:text-right">
                <div className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-green-ink/70">Reply sent</div>
                <div className="tabular mt-1 text-[15px] font-semibold text-green-ink">{formatEt(data.message.responseSentAt, { weekday: true })} ET</div>
              </div>
            )
          )}
        </div>
      </header>

      {!card && <p className={cn(PAD, "border-t border-rule py-5 text-[15px] leading-relaxed text-ink-2")}>The hub is still collecting the facts for this case. A card appears here within about 15 minutes of the buyer&apos;s email.</p>}

      {/* ── The three screenshots: message, order, delivery ───────── */}
      {(p || hasFacts) && (
        <div className={cn("grid border-t border-rule bg-surface", s && hasFacts ? "lg:grid-cols-[minmax(0,1fr)_minmax(0,0.82fr)_minmax(0,1.3fr)] lg:divide-x lg:divide-rule" : "")}>
          {p && (
            <div className={cn(PAD, "py-6 lg:pr-6")}>
              <BuyerBlock summary={s} gist={p.clientRu || null} original={p.clientOriginal || null} history={p.historyRu || null} />
            </div>
          )}
          {s && hasFacts && (
            <>
              <div className="border-t border-rule px-5 py-6 sm:px-7 lg:border-t-0 lg:px-6">
                <OrderBlock summary={s} />
              </div>
              <div className="border-t border-rule px-5 py-6 sm:px-7 lg:border-t-0 lg:pl-6">
                <DeliveryBlock summary={s} />
              </div>
            </>
          )}
        </div>
      )}

      {/* ── The proposed decision ─────────────────────────────────── */}
      {showDecision && (
        <div className={cn(PAD, "space-y-5 border-t border-rule py-6")}>
          {missing.length > 0 && (
            <Callout tone="warn">
              <div className="font-semibold">Facts are missing — no reply is proposed</div>
              <ul className="mt-1.5 space-y-1 font-normal">
                {missing.map((line, i) => (
                  <li key={i} className="whitespace-pre-wrap">{line}</li>
                ))}
              </ul>
            </Callout>
          )}

          {brief && brief !== "—" && (
            <div className={cn("rounded-2xl px-5 py-5 sm:px-6 sm:py-6", structured ? "bg-green-soft" : "bg-surface-tint")}>
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                <BlockLabel>
                  <span className={structured ? "text-green-ink/70" : undefined}>{structured || draft ? "Proposed decision" : "No decision proposed"}</span>
                </BlockLabel>
                {structured && (action || payer) && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-green-ink">
                    {action && <span className="font-semibold">{action}</span>}
                    {action && payer && <span className="text-green-ink/40">·</span>}
                    {payer && <span>{payer}</span>}
                  </div>
                )}
              </div>
              {structured && decision ? (
                <>
                  <p className="mt-3 max-w-[44ch] text-[24px] font-semibold leading-[1.22] tracking-tight text-green-ink sm:text-[26px]">{decision.headline}</p>
                  {decision.next.length > 0 && (
                    <div className="mt-3 max-w-[80ch] space-y-1 text-[15.5px] leading-snug text-green-ink/85">
                      {decision.next.map((line, i) => (
                        <p key={i}>{line}</p>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="mt-3 max-w-[80ch] whitespace-pre-wrap text-[15.5px] leading-relaxed text-ink">{brief}</p>
              )}
            </div>
          )}

          {callouts.map((w, i) => (
            <Callout key={i} tone={w.tone === "danger" ? "danger" : "warn"}>
              {w.text}
            </Callout>
          ))}

          {structured && decision && (reasons.length > 0 || decision.notSaid.length > 0 || notes.length > 0) && (
            <div className="grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
              {reasons.length > 0 && (
                <div>
                  <BlockLabel>Why</BlockLabel>
                  <ul className="mt-3 space-y-2.5">
                    {shownReasons.map((reason, i) => (
                      <li key={i} className="flex gap-3 text-[15px] leading-[1.5] text-ink">
                        <span className="mt-[9px] size-[5px] shrink-0 rounded-full bg-green-mid" />
                        <span className="min-w-0">{reason}</span>
                      </li>
                    ))}
                  </ul>
                  {reasons.length > 3 && (
                    <button type="button" onClick={() => setAllReasons((v) => !v)} className="mt-2.5 pl-[17px] text-[13px] font-medium text-green underline decoration-green/30 underline-offset-4 hover:decoration-green">
                      {allReasons ? "Show fewer" : `Show ${reasons.length - 3} more`}
                    </button>
                  )}
                </div>
              )}
              {(decision.notSaid.length > 0 || notes.length > 0) && (
                <div className="space-y-6">
                  {decision.notSaid.length > 0 && (
                    <div>
                      <BlockLabel>Not in the reply</BlockLabel>
                      <ul className="mt-3 space-y-2">
                        {decision.notSaid.map((line, i) => (
                          <li key={i} className="flex gap-2.5 text-[15px] leading-[1.5] text-ink">
                            <Ban size={15} className="mt-[4px] shrink-0 text-ink-3" />
                            <span className="min-w-0">{line}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {notes.length > 0 && (
                    <ul className="space-y-2">
                      {notes.map((n, i) => (
                        <li key={i} className="flex gap-2.5 text-[14px] leading-[1.5] text-ink-2">
                          <Info size={15} className="mt-[3px] shrink-0 text-ink-3" />
                          <span className="min-w-0">{n.text}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── The reply ─────────────────────────────────────────────── */}
      {showReply && (
        <div className={cn(PAD, "border-t border-rule py-6")}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
            <BlockLabel>Reply to the buyer</BlockLabel>
            {!approved && !answered && (
              <p className="text-[12.5px] text-ink-3">{data.transportEnabled ? "After approval the VPS agent sends it." : "After approval you copy it into Seller Central — nothing is sent from this screen."}</p>
            )}
          </div>
          <div className="mt-3">
            <DecisionCardReply text={text} onChange={setText} draft={draft} translation={p?.draftRu || null} readOnly={approved || answered || !data.canDecide} />
          </div>
        </div>
      )}

      {/* ── The decision, always in reach ─────────────────────────── */}
      {(error || notice || (card && !info && !answered)) && (
        <div className={cn(PAD, "sticky bottom-0 z-10 space-y-3 border-t border-rule bg-surface/95 py-3.5 backdrop-blur")}>
          {error && <div role="alert" className="rounded-lg bg-danger-tint px-3.5 py-2.5 text-[14px] text-destructive">{error}</div>}
          {notice && <div className="rounded-lg bg-green-soft px-3.5 py-2.5 text-[14px] text-green-ink">{notice}</div>}

          {card && !info && !answered && (
            <>
              {approved ? (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
                  <button type="button" onClick={() => void copy()} className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-lg bg-green px-6 text-[15px] font-semibold text-green-cream hover:bg-green-deep">
                    {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? "Copied" : "Copy reply"}
                  </button>
                  <p className="text-[13.5px] leading-snug text-ink-2">
                    {data.transportEnabled
                      ? "Queued for the VPS agent: it sends the reply and confirms it is visible in the thread."
                      : "Paste it into the thread in Seller Central and press Send. The hub closes this case when Amazon's confirmation email arrives."}
                  </p>
                </div>
              ) : !data.canDecide ? (
                <p className="py-1.5 text-[13.5px] text-ink-3">Only the owner decides on replies.</p>
              ) : !data.actionable ? (
                <p className="py-1.5 text-[13.5px] text-ink-3">This card is {card.status.toLowerCase()} — a newer version is being prepared. Refresh in a minute.</p>
              ) : mode === "idle" ? (
                <div className="flex flex-wrap items-center gap-2.5">
                  <button type="button" disabled={busy || !text.trim() || Boolean(p?.missingRu)} onClick={() => void act("approve")} className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-green px-6 text-[15px] font-semibold text-green-cream hover:bg-green-deep disabled:opacity-50 sm:w-auto">
                    <Check size={16} /> {busy ? "Saving…" : edited ? "Approve my text" : "Approve reply"}
                  </button>
                  <button type="button" disabled={busy} onClick={() => setMode("rework")} className="h-11 flex-1 rounded-lg border border-rule-strong bg-surface px-4 text-[14.5px] font-medium text-ink hover:bg-surface-tint disabled:opacity-50 sm:flex-none">
                    Rework this reply
                  </button>
                  <button type="button" disabled={busy} onClick={() => setMode("wrong")} className="h-11 flex-1 rounded-lg border border-rule-strong bg-surface px-4 text-[14.5px] font-medium text-ink hover:bg-surface-tint disabled:opacity-50 sm:flex-none">
                    Wrong decision
                  </button>
                  {needsRefundOk && (
                    <label className="inline-flex w-full items-center gap-2 text-[13.5px] text-ink-2 sm:ml-2 sm:w-auto">
                      <input type="checkbox" checked={refundOk} onChange={(e) => setRefundOk(e.target.checked)} /> I authorize the refund this reply promises
                    </label>
                  )}
                  {/* What "Approve" approves, in sight even before he scrolls to the decision. */}
                  {structured && decision?.headline && (
                    <p className="hidden min-w-0 flex-1 truncate pl-3 text-right text-[14px] text-ink-2 lg:block">
                      <span className="text-ink-3">Proposed: </span>
                      <span className="font-semibold text-ink">{decision.headline}</span>
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2.5">
                  <label htmlFor="decision-comment" className="block text-[14px] font-medium leading-snug text-ink">
                    {mode === "wrong"
                      ? "What is wrong, and how should cases like this be handled? The hub keeps it as a rule for future cases."
                      : "What should change in this reply? The hub rebuilds the card with your comment."}
                  </label>
                  <textarea id="decision-comment" value={comment} onChange={(e) => setComment(e.target.value)} rows={3} placeholder="Russian is fine" autoFocus className="block w-full rounded-lg border border-rule-strong bg-surface px-3.5 py-2.5 text-[15px] leading-relaxed text-ink focus:border-green-mid focus:outline-none focus:ring-2 focus:ring-green-soft2" />
                  <div className="flex gap-2.5">
                    <button type="button" disabled={busy || !comment.trim()} onClick={() => void act(mode)} className="h-11 flex-1 rounded-lg bg-green px-5 text-[15px] font-semibold text-green-cream hover:bg-green-deep disabled:opacity-50 sm:flex-none">
                      {busy ? "Saving…" : mode === "wrong" ? "Save rule and rebuild" : "Rebuild the reply"}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setMode("idle")} className="h-11 rounded-lg border border-rule-strong bg-surface px-4 text-[14.5px] font-medium text-ink hover:bg-surface-tint">
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── Everything technical ──────────────────────────────────── */}
      {p && <Details payload={p} summary={s} card={card} factsMatchCard={data.factsMatchCard ?? null} brief={brief} />}
    </section>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-[12px] font-semibold text-ink-2">{title}</div>
      <div className="mt-2">{children}</div>
    </div>
  );
}

function Details({
  payload,
  summary,
  card,
  factsMatchCard,
  brief,
}: {
  payload: CardPayload;
  summary: CardSummary | null;
  card: CardResponse["card"];
  factsMatchCard: boolean | null;
  brief: string;
}) {
  const facts = summary?.details.facts.length ? summary.details.facts : (payload.dataRu || []).map((value) => ({ label: null, value, sources: [] as string[] }));
  const d = summary?.delivery;
  return (
    <details className="group border-t border-rule">
      <summary className={cn(PAD, "flex cursor-pointer select-none list-none items-center justify-between gap-3 py-3.5 text-[13.5px] font-medium text-ink-2 hover:bg-surface-tint [&::-webkit-details-marker]:hidden")}>
        <span>Details and sources</span>
        <ChevronDown size={16} className="shrink-0 text-ink-3 transition-transform group-open:rotate-180" />
      </summary>
      <div className={cn(PAD, "space-y-6 pb-6 pt-2 text-[13px] leading-relaxed text-ink-2")}>
        {factsMatchCard === false && <p className="rounded-lg bg-warn-tint px-3.5 py-2.5 text-warn-strong">The hub collected the facts again after this card was written. A newer card is on its way — refresh in a minute.</p>}

        {facts.length > 0 && (
          <DetailSection title="Facts the hub collected">
            <ul className="divide-y divide-rule border-y border-rule">
              {facts.map((f, i) => (
                <li key={i} className="grid gap-x-4 gap-y-0.5 py-2 sm:grid-cols-[112px_minmax(0,1fr)]">
                  <span className="text-ink-3">{f.label || "Fact"}</span>
                  <span className="min-w-0">
                    <span className="whitespace-pre-wrap break-words text-ink">{f.value}</span>
                    {f.sources.length > 0 && <span className="mt-0.5 block text-[12px] text-ink-3">Source: {f.sources.join("; ")}</span>}
                  </span>
                </li>
              ))}
            </ul>
          </DetailSection>
        )}

        {summary && summary.details.ruleFacts.length > 0 && (
          <DetailSection title="Facts the rule was chosen on">
            <ul className="list-disc space-y-1 pl-5">
              {summary.details.ruleFacts.map((f, i) => (
                <li key={i}>{f}</li>
              ))}
            </ul>
          </DetailSection>
        )}

        {summary && summary.details.unknown.length > 0 && (
          <DetailSection title="Not known">
            <ul className="list-disc space-y-1 pl-5">
              {summary.details.unknown.map((f, i) => (
                <li key={i}>{f}</li>
              ))}
            </ul>
          </DetailSection>
        )}

        {summary?.decision.rule && (
          <DetailSection title="Rule">
            <p>{summary.decision.rule}</p>
          </DetailSection>
        )}

        {d && d.scans.length > 0 && (
          <DetailSection title={`All carrier scans (${d.scans.length})`}>
            <ol className="divide-y divide-rule border-y border-rule">
              {d.scans.map((scan, i) => (
                <li key={i} className="grid grid-cols-[124px_minmax(0,1fr)] gap-x-4 py-1.5">
                  <span className="tabular text-ink-3">{formatScan(scan.date, scan.time)}</span>
                  <span className="min-w-0 text-ink">{[scan.description, scan.location].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
            </ol>
            <p className="mt-1.5 text-[12px] text-ink-3">Times as the carrier prints them, local to each scan.</p>
          </DetailSection>
        )}

        {brief && brief !== "—" && (
          <DetailSection title="Decision text as the hub wrote it">
            <p className="whitespace-pre-wrap">{brief}</p>
          </DetailSection>
        )}

        <DetailSection title="Record">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            {card && (
              <>
                <dt className="text-ink-3">Card</dt>
                <dd className="tabular">
                  v{card.version} · {card.status.toLowerCase()} · written {formatEt(card.createdAt)} ET
                </dd>
              </>
            )}
            {summary?.collectedAt && (
              <>
                <dt className="text-ink-3">Facts collected</dt>
                <dd className="tabular">{formatEt(summary.collectedAt)} ET</dd>
              </>
            )}
            {d?.labelPurchasedAt && (
              <>
                <dt className="text-ink-3">Label bought</dt>
                <dd className="tabular">{formatEt(d.labelPurchasedAt)} ET</dd>
              </>
            )}
            {d?.serviceFull && (
              <>
                <dt className="text-ink-3">Service on the label</dt>
                <dd>{d.serviceFull}</dd>
              </>
            )}
            {d?.trackingSource && (
              <>
                <dt className="text-ink-3">Tracking</dt>
                <dd className="break-words">
                  {d.trackingSource}
                  {d.trackingCheckedAt ? ` · checked ${formatEt(d.trackingCheckedAt)} ET` : ""}
                </dd>
              </>
            )}
            {summary?.decision.pattern && (
              <>
                <dt className="text-ink-3">Rule ID</dt>
                <dd className="font-mono text-[12px]">{summary.decision.pattern}</dd>
              </>
            )}
            {summary?.decision.problem && (
              <>
                <dt className="text-ink-3">Problem type</dt>
                <dd>{summary.decision.problem}</dd>
              </>
            )}
            {summary?.order.store && (
              <>
                <dt className="text-ink-3">Store</dt>
                <dd>{summary.order.store}</dd>
              </>
            )}
            {summary?.order.asin && (
              <>
                <dt className="text-ink-3">ASIN</dt>
                <dd className="font-mono text-[12px]">{summary.order.asin}</dd>
              </>
            )}
          </dl>
        </DetailSection>
      </div>
    </details>
  );
}
