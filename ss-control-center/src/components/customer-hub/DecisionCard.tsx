"use client";

/**
 * The owner's decision on one buyer case, made here in the command center
 * (owner, 2026-11-29: no agent in between). This card IS the case view.
 *
 * One working screen: a compact line of who and how urgent; on the left what
 * the buyer wrote and the proposed decision, on the right one rail with the
 * order and the delivery; under them the reply, Russian next to English; and
 * the decision bar, always in reach. Sources, rule identifiers and raw fact
 * lines live under "Details and sources".
 *
 * The bar also says who sends an approved reply: the sender on the VPS
 * ("Approve and send", while the owner's auto-send switch is on) or the owner
 * himself ("I'll send it myself").
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Ban, Check, ChevronDown, ChevronRight, Copy, Info, Loader2, RefreshCw, Send, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CardSummary } from "@/lib/customer-hub/card-summary";
import type { ApprovalEvent } from "@/lib/customer-hub/approval-history";
import AutoSendSwitch, { useAutoSend, type AutoSendState } from "./AutoSendSwitch";
import { BlockLabel, BuyerBlock, FactsRail, TypeTag } from "./DecisionCardFacts";
import { openCaseInUrl } from "./case-navigation";
import { offersMoney } from "@/lib/customer-hub/two-options";
import DecisionCardReply from "./DecisionCardReply";
import { actionLabel, countdown, formatEt, formatScan, money, payerLabel } from "./decision-card-format";

interface CardPayload {
  kind?: "info" | "alert";
  revision?: { fromVersion: number; comment: string };
  feedbackDraftEn?: string;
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
  /** What the card's own decision is, for the switch between variants. */
  mainLabelEn?: string;
  /** The card's own reply names a refund. */
  mainRefund?: boolean;
  mainOffer?: { key: string; percent: number; partialAmount: number | null; fullAmount: number | null };
  mainWarningsRu?: string[];
  /** Other ready decisions for this case, each with its own reply. */
  variants?: CardVariant[];
}

interface CardVariant {
  key: string;
  labelEn: string;
  headlineRu: string;
  nextRu: string[];
  notSaidRu: string[];
  warningsRu: string[];
  draftEn: string;
  draftRu: string;
  refund: boolean;
  percent?: number;
  partialAmount?: number | null;
  fullAmount?: number | null;
}

interface SendState {
  id: string;
  /** QUEUED | CLAIMED | MANUAL | SENT_VERIFIED | FAILED | UNKNOWN | BLOCKED | CANCELLED */
  status: string;
  /** Who sends: the VPS sender or the owner. Absent on an older server. */
  mode?: "auto" | "manual";
  approvedAt: string | null;
  /** Older than 24 h: nothing takes it until the owner approves again. */
  approvalExpired?: boolean;
  /** The last automatic attempt provably typed or sent nothing. */
  nothingSent?: boolean;
  /** The sender pressed Send and the thread then left Amazon's "Response needed" list. */
  leftResponseNeeded?: boolean;
  /** When the sender pressed Send, if it did. */
  sendClickedAt?: string | null;
  checkingReceipt?: boolean;
  waitingForSenderReport?: boolean;
  retryAt?: string | null;
  error: string | null;
}

interface CardResponse {
  message: { id: string; amazonOrderId: string | null; customerName: string | null; status: string; responseSentAt: string | null; responseSentVia: string | null; deadline: string };
  card: { id: string; version: number; status: string; createdAt: string; decision: string | null; decidedAt: string | null; ownerComment: string | null; payload: CardPayload | null } | null;
  finalReply: string | null;
  finalReplyRu?: string | null;
  /** The case as structured data (card-summary.ts). Absent only on an older server. */
  summary?: CardSummary | null;
  /** False = the facts were collected again after this card was written. */
  factsMatchCard?: boolean | null;
  /** The listing's main photo. */
  productImage?: string | null;
  /** The buyer wrote again after this message: this card and its reply are out of date. */
  newerMessage?: { id: string; receivedAt: string; count: number } | null;
  canDecide: boolean;
  approvals?: ApprovalEvent[] | null;
  actionable: boolean;
  send: SendState | null;
  autoSend?: AutoSendState | null;
  transportEnabled: boolean;
  error?: string;
}

type Mode = "idle" | "rework" | "wrong";
type SendMode = "auto" | "manual";

const PAD = "px-4 sm:px-6";
const BTN = "inline-flex h-10 items-center justify-center gap-2 rounded-lg px-4 text-[14px] font-semibold disabled:opacity-50";
const BTN_PRIMARY = cn(BTN, "bg-green text-green-cream hover:bg-green-deep");
const BTN_SECOND = cn(BTN, "border border-rule-strong bg-surface font-medium text-ink hover:bg-surface-tint");

function Callout({ tone, children }: { tone: "danger" | "warn"; children: ReactNode }) {
  return (
    <div role={tone === "danger" ? "alert" : "note"} className={cn("flex gap-2.5 rounded-lg px-3.5 py-2.5 text-[13.5px] leading-snug", tone === "danger" ? "bg-danger-tint text-destructive" : "bg-warn-tint text-warn-strong")}>
      <TriangleAlert size={16} className="mt-px shrink-0" />
      <div className="min-w-0 font-medium">{children}</div>
    </div>
  );
}

/** Where an approved reply stands, in the owner's words: `head` for the status line, `title` and `detail` for the bar. */
function sendStatus(send: SendState | null, auto: AutoSendState | null): { tone: "ok" | "wait" | "bad" | "plain"; head: string; title: string; detail: string } {
  if (!send || send.mode === "manual" || send.status === "MANUAL")
    return { tone: "plain", head: "Approved — you send it", title: "Approved — you send it", detail: "Copy the reply, paste it into the thread in Seller Central and press Send. The hub closes this case when Amazon's confirmation email arrives." };
  if (send.status === "CLAIMED")
    return { tone: "ok", head: "Approved — sending now", title: "The VPS agent is sending it now", detail: "It types the reply in Seller Central, presses Send once and checks that the reply stands in the thread. Do not paste it yourself meanwhile." };
  if (send.status === "QUEUED") {
    // "Approved" is not "sent": until the agent has pressed Send, the screen says NOT SENT in so many words.
    const head = "Approved — NOT sent yet";
    if (send.approvalExpired) return { tone: "wait", head: "Approval expired — approve again", title: "This approval is older than 24 hours", detail: "Nothing is sent on an approval that old. Read the reply once more and approve it again, or send it yourself." };
    if (!auto?.enabled) return { tone: "wait", head, title: "Approved, NOT sent — auto-send is off", detail: "Nothing has gone to the buyer. Turn auto-send on and the VPS agent sends it, or take it back and send it yourself." };
    if (send.retryAt) return { tone: "wait", head, title: "Retrying automatically", detail: "Seller Central interrupted the last attempt before Send. The sender will use your existing approval and check the conversation again." };
    if (send.error === "UIA refused: reply_field") return { tone: "bad", head, title: "Waiting for the Seller Central reply field", detail: "The sender could not identify where to type. Your approved reply is queued for another attempt." };
    if (send.error === "UIA refused: message_text") return { tone: "wait", head, title: "Checking the conversation again", detail: "The sender could not verify the buyer’s message in Seller Central. Your approved reply is still queued." };
    if (!auto.executorLive) return { tone: "wait", head, title: "Approved, NOT sent yet — the sender is not on duty", detail: "Nothing has gone to the buyer. The reply goes out as soon as the sender on the VPS is running; to send it yourself, take it back first." };
    return { tone: "wait", head, title: "Queued for sending", detail: "The sender picks the reply with the earliest deadline as soon as the screen is free. You can follow its progress here." };
  }
  // Send was pressed and the thread left Amazon's "Response needed" list: answered. The
  // exact text is confirmed by Amazon's own email, which closes the case.
  if (send.status === "UNKNOWN" && send.leftResponseNeeded)
    return {
      tone: "ok",
      head: "Sent — waiting for Amazon's confirmation",
      title: `Sent${send.sendClickedAt ? ` at ${formatEt(send.sendClickedAt)} ET` : ""} — waiting for Amazon's confirmation email`,
      detail: "The agent pressed Send and the thread left Amazon's “Response needed” list. The hub closes this case when Amazon's confirmation email arrives, usually within minutes. Do not send it again.",
    };
  if (send.status === "UNKNOWN" && send.checkingReceipt)
    return { tone: "wait", head: "The sender pressed Send", title: "Checking Amazon’s confirmation", detail: "The hub will update this case when Amazon confirms the reply. No further approval is needed." };
  if (send.status === "FAILED" && send.waitingForSenderReport && !send.approvalExpired)
    return { tone: "wait", head: "Approved — waiting for the sender", title: "Recovering the interrupted attempt", detail: "When the sender reconnects, it can use your existing approval if its saved report confirms the attempt stopped safely before Send." };
  if (send.status === "UNKNOWN" || (send.status === "FAILED" && !send.nothingSent))
    return {
      tone: "bad",
      head: "Approved — send result unknown",
      title: "Auto-send: result unknown",
      detail: `The agent could not confirm what happened in the thread${send.error ? ` (${send.error})` : ""}. Check the thread in Seller Central first — the reply may already be there, or a draft may be left in the reply field. Do not send it again if it is there.`,
    };
  if (send.status === "BLOCKED" && send.nothingSent && ["UIA refused: message_text", "UIA refused: reply_field"].includes(send.error ?? ""))
    return { tone: "bad", head: "Needs your attention", title: "The sender stopped before typing", detail: "Seller Central’s conversation or reply field could not be verified. Choose “Try auto-send again” to send your saved reply." };
  if (send.status === "FAILED" || send.status === "BLOCKED")
    return { tone: "bad", head: "Approved — auto-send failed", title: "Auto-send did not go through — nothing was sent", detail: send.error ? `Reason: ${send.error}` : "Try again, or send it yourself." };
  return { tone: "plain", head: "Approved", title: "Approved", detail: "" };
}

function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("rounded-xl border border-rule bg-surface px-4 py-3.5", className)}>{children}</div>;
}

const usd = (n: number | null | undefined) => (typeof n === "number" ? `$${n.toFixed(2)}` : null);

/** What the owner authorizes when the reply names money, in his terms. */
function refundLine(o: { key: string; percent?: number; partialAmount?: number | null; fullAmount?: number | null } | null): string {
  if (!o) return "I authorize the refund this reply offers, exactly as it is written above";
  const part = `${o.percent ?? 30}% back${usd(o.partialAmount) ? ` (${usd(o.partialAmount)})` : ""}`;
  if (o.key === "partial_only") return `I authorize this offer: ${part}, the buyer keeps the order`;
  return `I authorize this offer: ${part} if the buyer keeps the order, or a full refund${usd(o.fullAmount) ? ` (${usd(o.fullAmount)})` : ""} on return`;
}

export default function DecisionCard({
  messageId,
  onDecided,
  onClose,
  next,
  onToList,
}: {
  messageId: string;
  onDecided?: () => void;
  onClose?: () => void;
  /** The next case that needs the owner — "Next" in the bar leads there. Null = none is left. */
  next?: { label: string; go: () => void } | null;
  /** Back to the list of cases (offered when nothing is left to decide). */
  onToList?: () => void;
}) {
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
  const [manualCompose, setManualCompose] = useState(false);
  const [confirmHandled, setConfirmHandled] = useState(false);
  /** Which ready decision is on the screen: null = the card's own. */
  const [variantKey, setVariantKey] = useState<string | null>(null);
  /** The card is being rebuilt (rework, wrong decision, facts moved on): the version it replaces and since when. */
  const [rebuild, setRebuild] = useState<{ from: number; since: number } | null>(null);
  const rebuildRef = useRef<{ from: number; since: number } | null>(null);
  rebuildRef.current = rebuild;
  const autoSend = useAutoSend();

  /** Only the newest request may write to the screen: a slow earlier answer must not bring an old card back. */
  const requestRef = useRef(0);
  const displayedCardRef = useRef<string | null>(null);
  const replyHeading = useRef<HTMLHeadingElement>(null);
  const changeButton = useRef<HTMLButtonElement>(null);
  const focusRevisedReply = useRef(false);
  const load = useCallback(
    async (keepText = false) => {
      const request = ++requestRef.current;
      try {
        const res = await fetch(`/api/customer-hub/cards?messageId=${encodeURIComponent(messageId)}`, { cache: "no-store" });
        const body = (await res.json()) as CardResponse;
        if (request !== requestRef.current) return;
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        const waitingFor = rebuildRef.current;
        const arrived = Boolean(waitingFor && body.card && body.card.version > waitingFor.from && body.actionable);
        setData(body);
        setError(null);
        if (arrived) {
          setRebuild(null);
          focusRevisedReply.current = Boolean(body.card?.payload?.draftEn);
          setNotice(body.card?.payload?.missingRu ? "Your feedback was saved. Review the reason shown on this card." : null);
        }
        const displayedCard = body.card?.payload?.draftEn ? body.card.id : null;
        if (!keepText || arrived || displayedCardRef.current !== displayedCard || body.card?.status === "APPROVED") {
          const reply = body.finalReply || body.card?.payload?.draftEn || "";
          setText(reply);
          // The reply on the case may be one of the ready variants: show that decision, not the card's own.
          const picked = (body.card?.payload?.variants || []).find((v) => v.draftEn.trim() === reply.trim());
          setVariantKey(picked ? picked.key : null);
          setRefundOk(false);
          displayedCardRef.current = displayedCard;
        }
      } catch (e) {
        if (request !== requestRef.current) return;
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
    setManualCompose(false);
    setConfirmHandled(false);
    setVariantKey(null);
    setRebuild(null);
    void load();
  }, [load]);

  useEffect(() => {
    if (focusRevisedReply.current && replyHeading.current) {
      focusRevisedReply.current = false;
      replyHeading.current.focus({ preventScroll: true });
      replyHeading.current.scrollIntoView({ block: "nearest" });
    }
  }, [data?.card?.id, rebuild]);

  // An approved reply can change state elsewhere (the sender, another tab,
  // Amazon's confirmation): follow it, and look again whenever the owner
  // comes back to this window — he must never act on a stale "paste it".
  const follow = data?.card?.status === "APPROVED" && !data.message.responseSentAt;
  useEffect(() => {
    if (!follow) return;
    const refresh = () => void load(true);
    const timer = setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [follow, load]);

  // A card that is being rebuilt arrives by itself: no "refresh in a minute".
  const cardStatus = data?.card?.status;
  const cardVersion = data?.card?.version;
  const replaced = Boolean(data?.card && !data.actionable && !data.newerMessage && !data.message.responseSentAt && ["REWORK", "WRONG", "SUPERSEDED"].includes(cardStatus || ""));
  useEffect(() => {
    if (replaced && !rebuildRef.current && typeof cardVersion === "number") setRebuild({ from: cardVersion, since: Date.now() });
  }, [replaced, cardVersion]);
  const rebuilding = Boolean(rebuild);
  useEffect(() => {
    if (!rebuilding) return;
    const timer = setInterval(() => {
      // A rebuild that has not arrived in seven minutes did not finish: stop
      // waiting and say so, rather than poll for ever.
      const since = rebuildRef.current?.since ?? Date.now();
      if (Date.now() - since > 7 * 60_000) {
        setRebuild(null);
        setError("Your feedback is saved. The revised draft has not arrived yet. Refresh to check its status.");
        return;
      }
      void load(true);
    }, 8_000);
    return () => clearInterval(timer);
  }, [rebuilding, load]);

  const post = async (body: Record<string, unknown>) => {
    if (!data?.card) throw new Error("No card");
    const res = await fetch(`/api/customer-hub/cards/${data.card.id}/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = (await res.json()) as { askOwnerRu?: string; error?: string; rebuilding?: boolean };
    if (!res.ok) {
      // The tracking moved on since the card was written: the hub is already building the new one.
      if (result.rebuilding) setRebuild({ from: data.card.version, since: Date.now() });
      throw new Error(result.error || `HTTP ${res.status}`);
    }
    return result;
  };

  const act = async (action: "approve" | "wrong" | "rework", sendMode?: SendMode) => {
    if (!data?.card) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { action };
      if (action === "approve") {
        // Exactly what is on the screen is what gets approved, and who sends it.
        body.text = text;
        body.sendMode = sendMode ?? "manual";
        if (refundOk) body.refundAuthorized = true;
      } else {
        body.comment = comment.trim();
        body.draftToRevise = text;
      }
      const result = await post(body);
      if (action !== "approve") {
        if (result.askOwnerRu) setNotice("Add a comment: what is wrong and how you would answer. The hub uses it to revise this draft.");
        else {
          setRebuild({ from: data.card.version, since: Date.now() });
          setMode("idle");
          setComment("");
        }
      }
      await load(true);
      onDecided?.();
    } catch (e) {
      if (action === "approve") await load(true);
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  /** Change who sends an already approved reply. */
  const switchSend = async (sendMode: SendMode) => {
    setBusy(true);
    setError(null);
    try {
      await post({ action: "send_mode", sendMode });
      await load(true);
      onDecided?.();
    } catch (e) {
      await load(true);
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  /** Mark a case already answered or dismissed in Seller Central so it leaves the queue immediately. */
  const markHandled = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await post({ action: "mark_handled" });
      setConfirmHandled(false);
      await load(true);
      onDecided?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not close case");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    await navigator.clipboard?.writeText?.(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!data && !error) return <section className="rounded-[14px] border border-rule bg-surface px-6 py-8 text-[14.5px] text-ink-3">Loading the case…</section>;
  if (!data) return <section role="alert" className="rounded-[14px] border border-danger/30 bg-danger-tint px-6 py-4 text-[14.5px] text-destructive">Decision card unavailable: {error}</section>;

  const card = data.card;
  const p = card?.payload || null;
  const s = data.summary || null;
  const auto = autoSend.state ?? data.autoSend ?? null;
  const autoOn = Boolean(auto?.enabled);
  const due = countdown(data.message.deadline);
  const answered = Boolean(data.message.responseSentAt) || ["SENT", "RESOLVED", "CLOSED"].includes(data.message.status);
  const approved = card?.status === "APPROVED";
  const info = p?.kind === "info";
  const variants = p?.variants || [];
  const chosen = variants.find((v) => v.key === variantKey) || null;
  const draft = chosen ? chosen.draftEn : p?.draftEn || "";
  const savedTranslation = text.trim() === data.finalReply?.trim() ? data.finalReplyRu : null;
  const translation = savedTranslation || (chosen ? chosen.draftRu : p?.draftRu || null);
  const edited = text.trim() !== draft.trim();
  const sending = sendStatus(data.send, auto);
  const sendMode: SendMode = data.send?.mode === "manual" || data.send?.status === "MANUAL" || !data.send ? "manual" : "auto";
  const outdated = !answered ? (data.newerMessage ?? null) : null;
  // A reply that names money — any amount — is approved only with the owner's
  // explicit tick, and the tick belongs to the text as it stands: editing the
  // reply clears it, and an edited reply is authorized "as written", not by
  // the amounts of the variant it started from.
  const refundOffer = edited ? null : chosen?.refund ? chosen : !chosen && p?.mainRefund ? (p.mainOffer ?? { key: "main" }) : null;
  const refundAsked = Boolean(refundOffer) || offersMoney(text) || Boolean(error && /refund/i.test(error));
  const confirmsAlreadyIssuedRefund =
    !refundOffer &&
    (/\b(?:we(?:'ve|’ve| have)|already)\s+(?:issued|processed|sent|completed)\b/i.test(text) ||
      (!edited && !chosen && s?.decision.pattern === "ACCEPTED_PARTIAL_REFUND")) &&
    !/\b(?:we will|we'll|we’ll|we can offer|would you be willing|we can refund|will issue)\b/i.test(text);
  const blocked = busy || !text.trim() || (!edited && Boolean(p?.missingRu)) || (refundAsked && !refundOk);
  const editReply = (value: string) => {
    setText(value);
    setRefundOk(false);
  };

  const state = answered ? "Answered" : outdated ? "Out of date — the buyer wrote again" : rebuilding ? "Rebuilding the card" : approved ? sending.head : info ? "Information" : card ? "Your decision is needed" : "No card yet";
  const waiting = !answered && !approved && !info && !outdated && !rebuilding && Boolean(card);
  const buyerName = s?.buyer.name || data.message.customerName || "Buyer";
  const orderId = s?.order.orderId || data.message.amazonOrderId;
  const product = s?.order.lines.length ? s.order.lines.map((l) => (s.order.lines.length > 1 || (l.qty ?? 1) > 1 ? `${l.qty ?? "?"} × ${l.title}` : l.title)).join(" · ") : null;
  const total = money(s?.order.total);

  const decision = s?.decision || null;
  const structured = Boolean(chosen || (decision?.structured && decision.headline));
  const brief = (p?.decisionRu || "").trim();
  const headline = chosen ? chosen.headlineRu : decision?.headline || null;
  const nextLines = chosen ? chosen.nextRu : decision?.next || [];
  const notSaid = chosen ? chosen.notSaidRu : decision?.notSaid || [];
  const reasons = decision?.reasons || [];
  const shownReasons = allReasons ? reasons : reasons.slice(0, 5);
  const warnings = (s ? s.warnings : p?.alertRu ? [{ tone: "danger" as const, text: p.alertRu }] : []).filter((w) => w.text);
  // What the chosen decision itself needs the owner to know (a frozen order and a return, for one).
  const caveats = chosen ? chosen.warningsRu : p?.mainWarningsRu || [];
  const callouts = warnings.filter((w) => w.tone !== "note");
  const notes = warnings.filter((w) => w.tone === "note");
  const missing = s?.missing.length ? s.missing : p?.missingRu ? [p.missingRu] : [];
  const action = chosen ? "Refund offer" : actionLabel(decision?.action);
  const payer = chosen ? "We pay" : payerLabel(decision?.whoPays);
  const showDecision = Boolean(p && (brief || missing.length || callouts.length));
  const showReply = Boolean(p && !info && (draft || text || manualCompose));
  const hasFacts = Boolean(s && (s.listingInquiry || s.order.orderId || s.order.lines.length || s.delivery.state !== "unknown"));
  const dueTone = due.overdue ? "bg-danger-tint text-destructive" : due.soon ? "bg-warn-tint text-warn-strong" : "bg-surface-tint text-ink";
  const stateDot = outdated ? "bg-danger" : rebuilding ? "bg-warn" : waiting ? (due.overdue ? "bg-danger" : "bg-green") : approved && sending.tone === "bad" ? "bg-danger" : approved && sending.tone === "wait" ? "bg-warn" : answered || approved ? "bg-green" : "bg-ink-4";
  const canSwitch = Boolean(data.canDecide && data.actionable && !rebuilding && variants.length > 0);
  // Decided: the way on is in the same bar. The owner's own paste comes first when the reply is his to send.
  const nextButton = next ? (
    <button type="button" onClick={next.go} className={sendMode === "manual" && approved && !answered ? BTN_SECOND : BTN_PRIMARY}>
      Next: {next.label} <ChevronRight size={16} />
    </button>
  ) : onToList ? (
    <button type="button" onClick={onToList} className={BTN_SECOND}>
      Nothing else to decide — all cases
    </button>
  ) : null;
  const pick = (key: string | null) => {
    const v = variants.find((x) => x.key === key) || null;
    setVariantKey(v ? v.key : null);
    setText(v ? v.draftEn : data.finalReply || p?.draftEn || "");
    setRefundOk(false);
    setError(null);
  };

  return (
    <section aria-label="Decision card" className="overflow-clip rounded-[14px] border border-rule-strong bg-surface shadow-[0_2px_10px_rgba(21,32,27,0.06)]">
      {/* ── Who, what, how urgent — one compact band ─────────────── */}
      <header className={cn(PAD, "pb-3.5 pt-3")}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 font-mono text-[10.5px] uppercase tracking-[0.14em] text-ink-3">
            <span className={cn("size-[7px] shrink-0 rounded-full", stateDot)} />
            <h2 className={cn("truncate", waiting ? "text-ink" : "text-ink-2")}>{state}</h2>
            {card && <span className="hidden shrink-0 text-ink-4 sm:inline">· card v{card.version}</span>}
          </div>
          <div className="-mr-2 flex shrink-0 items-center">
            <button type="button" onClick={() => void load(true)} aria-label="Refresh the card" className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12.5px] font-medium text-ink-2 hover:bg-bg-elev hover:text-ink">
              <RefreshCw size={13} /> <span className="hidden sm:inline">Refresh</span>
            </button>
            {onClose && (
              <button type="button" onClick={onClose} aria-label="Close the case" className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12.5px] font-medium text-ink-2 hover:bg-bg-elev hover:text-ink">
                <X size={14} /> <span className="hidden sm:inline">Close</span>
              </button>
            )}
          </div>
        </div>

        <div className="mt-1.5 flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between md:gap-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-[21px] font-semibold leading-tight tracking-tight text-ink">{buyerName}</span>
              <span className="font-mono text-[12.5px] text-ink-2">{orderId || (s?.listingInquiry ? "Pre-purchase inquiry" : "no order ID")}</span>
              {total && !hasFacts && <span className="tabular text-[14px] font-semibold text-ink">{total}</span>}
              {!hasFacts && <TypeTag type={s?.order.productType ?? null} />}
              {s?.buyer.viaAmazonSupport && <span className="inline-flex h-[20px] items-center rounded bg-warn-tint px-1.5 text-[11.5px] font-semibold text-warn-strong">Amazon Customer Service request</span>}
            </div>
            {product && !hasFacts && <p className="mt-1 line-clamp-1 text-[13.5px] leading-snug text-ink-2">{product}</p>}
          </div>

          {!answered ? (
            <div className={cn("flex shrink-0 items-baseline gap-x-2.5 gap-y-0.5 rounded-lg px-3 py-2 max-md:flex-wrap md:flex-col md:items-end md:gap-0", dueTone)}>
              <span className="tabular text-[17px] font-semibold leading-tight tracking-tight">{due.label}</span>
              <span className="tabular text-[12px] opacity-80">
                {due.overdue ? "reply was due" : "reply due"} {formatEt(data.message.deadline, { weekday: true })} ET
              </span>
            </div>
          ) : (
            data.message.responseSentAt && (
              <div className="flex shrink-0 items-baseline gap-x-2.5 rounded-lg bg-green-soft px-3 py-2 text-green-ink max-md:flex-wrap md:flex-col md:items-end md:gap-0">
                <span className="text-[15px] font-semibold leading-tight">Reply sent</span>
                <span className="tabular text-[12px] opacity-80">{formatEt(data.message.responseSentAt, { weekday: true })} ET</span>
              </div>
            )
          )}
        </div>
      </header>

      {outdated && (
        <div className={cn(PAD, "border-t border-rule py-3")}>
          <Callout tone="danger">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <div>
                <div className="font-semibold">The buyer wrote again on {formatEt(outdated.receivedAt, { weekday: true })} ET — after this card was written.</div>
                <div className="mt-0.5 font-normal">Do not send this reply. The hub prepares a new card for the new message; decide on that one.</div>
              </div>
              <button type="button" onClick={() => openCaseInUrl(outdated.id)} className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-destructive px-3.5 text-[13.5px] font-semibold text-white hover:opacity-90">
                Open the new message
              </button>
            </div>
          </Callout>
        </div>
      )}

      {rebuild && !outdated && (
        <div className={cn(PAD, "border-t border-rule py-3")}>
          <div role="status" className="flex items-center gap-3 rounded-lg bg-warn-tint px-3.5 py-2.5 text-[13.5px] text-warn-strong">
            <Loader2 size={16} className="shrink-0 animate-spin" />
            <div className="min-w-0">
              <span className="font-semibold">The hub is rebuilding this card.</span>{" "}
              <span>
                {Date.now() - rebuild.since > 4 * 60_000
                  ? "It is taking longer than usual; the new version appears here by itself as soon as it is ready."
                  : "The new version appears here by itself, usually within a minute. What you see below is the previous version."}
              </span>
            </div>
          </div>
        </div>
      )}

      {!card && <p className={cn(PAD, "border-t border-rule py-4 text-[14.5px] leading-relaxed text-ink-2")}>The hub is still collecting the facts for this case. A card appears here within about 15 minutes of the buyer&apos;s email.</p>}

      {/* ── The case in blocks: each on its own tone ──────────────── */}
      {(p || hasFacts) && (
        <div className={cn("space-y-3 border-t border-rule bg-bg p-3 sm:p-4", rebuilding && "opacity-60")}>
          <div className={cn("space-y-3", s && hasFacts && "lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,400px)] lg:grid-rows-[auto_1fr] lg:items-start lg:gap-3 lg:space-y-0 xl:grid-cols-[minmax(0,1fr)_minmax(0,430px)]")}>
            {p && (
              <Panel className="lg:col-start-1 lg:row-start-1">
                <BuyerBlock summary={s} gist={p.clientRu || null} original={p.clientOriginal || null} history={p.historyRu || null} />
              </Panel>
            )}

            {s && hasFacts && (
              <Panel className="lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-start">
                <FactsRail summary={s} image={s.listingInquiry && s.listingInquiry.asin !== s.order.asin ? null : data.productImage ?? null} />
              </Panel>
            )}

            {/* ── The decision: the card's own, or a ready variant ── */}
            {showDecision && (
              <div className="space-y-3 lg:col-start-1 lg:row-start-2">
                {missing.length > 0 && (
                  <Callout tone="warn">
                    <div className="font-semibold">{p?.revision ? "The revised reply needs your attention" : "Facts are missing — no reply is proposed"}</div>
                    <ul className="mt-1 space-y-0.5 font-normal">
                      {missing.map((line, i) => (
                        <li key={i} className="whitespace-pre-wrap">{line}</li>
                      ))}
                    </ul>
                    {p?.revision && (
                      <details className="mt-2 font-normal">
                        <summary className="cursor-pointer">Your saved feedback on v{p.revision.fromVersion}</summary>
                        <p className="mt-2 whitespace-pre-wrap">{p.revision.comment}</p>
                        {p.feedbackDraftEn && <p className="mt-2 whitespace-pre-wrap"><strong>Previous draft</strong>{"\n"}{p.feedbackDraftEn}</p>}
                      </details>
                    )}
                  </Callout>
                )}

                {brief && brief !== "—" && (
                  <div className={cn("rounded-xl border px-4 py-3.5", structured ? "border-green/15 bg-green-soft" : "border-rule bg-surface")}>
                    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1">
                      <BlockLabel className={structured ? "text-green-ink/70" : undefined}>{edited ? "Proposal before your edits" : structured || draft ? (variants.length ? "Decision" : "Proposed decision") : "No decision proposed"}</BlockLabel>
                      {structured && (action || payer) && (
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px] text-green-ink">
                          {action && <span className="font-semibold">{action}</span>}
                          {action && payer && <span className="text-green-ink/40">·</span>}
                          {payer && <span>{payer}</span>}
                        </div>
                      )}
                    </div>

                    {variants.length > 0 && (
                      <div role="radiogroup" aria-label="Decision" className="mt-2.5 flex flex-wrap gap-1.5">
                        {[{ key: null as string | null, label: p?.mainLabelEn || "As proposed" }, ...variants.map((v) => ({ key: v.key as string | null, label: v.labelEn }))].map((o) => {
                          const on = (o.key ?? null) === (chosen?.key ?? null);
                          return (
                            <button
                              key={o.key ?? "main"}
                              type="button"
                              role="radio"
                              aria-checked={on}
                              disabled={!canSwitch && !on}
                              onClick={() => pick(o.key)}
                              className={cn(
                                "inline-flex min-h-8 items-center rounded-lg border px-3 py-1 text-left text-[13px] leading-tight transition-colors disabled:cursor-default disabled:opacity-45",
                                on ? "border-green bg-green font-semibold text-green-cream" : "border-green/25 bg-surface/70 font-medium text-green-ink hover:bg-surface",
                              )}
                            >
                              {o.label}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {structured ? (
                      <>
                        <p className={cn("text-[19px] font-semibold leading-[1.25] tracking-tight text-green-ink", variants.length ? "mt-3" : "mt-1.5")}>{headline}</p>
                        {nextLines.length > 0 && (
                          <div className="mt-1.5 space-y-0.5 text-[14px] leading-snug text-green-ink/85">
                            {nextLines.map((line, i) => (
                              <p key={i}>{line}</p>
                            ))}
                          </div>
                        )}
                      </>
                    ) : (
                      <p className="mt-1.5 whitespace-pre-wrap text-[14.5px] leading-relaxed text-ink">{brief}</p>
                    )}
                    {caveats.map((line, i) => (
                      <div key={i} role="note" className="mt-2.5 flex gap-2 rounded-lg bg-warn-tint px-3 py-2 text-[13px] leading-snug text-warn-strong">
                        <TriangleAlert size={15} className="mt-px shrink-0" />
                        <span className="min-w-0">{line}</span>
                      </div>
                    ))}
                  </div>
                )}

                {callouts.map((w, i) => (
                  <Callout key={i} tone={w.tone === "danger" ? "danger" : "warn"}>
                    {w.text}
                  </Callout>
                ))}

              </div>
            )}

            {/* ── Why, and what the reply leaves out: one row under both columns ── */}
            {showDecision && structured && (reasons.length > 0 || notSaid.length > 0 || notes.length > 0) && (
              <details className={cn("group rounded-xl border border-rule bg-surface", s && hasFacts && "lg:col-span-2 lg:row-start-3")}>
                <summary className="flex cursor-pointer select-none list-none items-center justify-between gap-3 px-4 py-2.5 text-[13px] font-medium text-ink-2 hover:bg-surface-tint [&::-webkit-details-marker]:hidden">
                  <span>
                    Why this decision
                    <span className="font-normal text-ink-3">
                      {" · "}
                      {reasons.length} fact{reasons.length === 1 ? "" : "s"}
                      {notSaid.length > 0 ? " · what the reply leaves out" : ""}
                    </span>
                  </span>
                  <ChevronDown size={15} className="shrink-0 text-ink-3 transition-transform group-open:rotate-180" />
                </summary>
                <div className="grid gap-x-10 gap-y-3 border-t border-rule px-4 py-3.5 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
                    {reasons.length > 0 && (
                      <div>
                        <BlockLabel>Why</BlockLabel>
                        <ul className="mt-1.5 space-y-1.5">
                          {shownReasons.map((reason, i) => (
                            <li key={i} className="flex gap-2.5 text-[13.5px] leading-[1.45] text-ink">
                              <span className="mt-[8px] size-[4px] shrink-0 rounded-full bg-green-mid" />
                              <span className="min-w-0">{reason}</span>
                            </li>
                          ))}
                        </ul>
                        {reasons.length > 5 && (
                          <button type="button" onClick={() => setAllReasons((v) => !v)} className="mt-1.5 pl-[14px] text-[12.5px] font-medium text-green underline decoration-green/30 underline-offset-4 hover:decoration-green">
                            {allReasons ? "Show fewer" : `Show ${reasons.length - 5} more`}
                          </button>
                        )}
                      </div>
                    )}
                    {(notSaid.length > 0 || notes.length > 0) && (
                      <div className="space-y-3">
                        {notSaid.length > 0 && (
                          <div>
                            <BlockLabel>Not in the reply</BlockLabel>
                            <ul className="mt-1.5 space-y-1.5">
                              {notSaid.map((line, i) => (
                                <li key={i} className="flex gap-2 text-[13.5px] leading-[1.45] text-ink">
                                  <Ban size={13} className="mt-[4px] shrink-0 text-ink-3" />
                                  <span className="min-w-0">{line}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {notes.length > 0 && (
                          <ul className="space-y-1.5">
                            {notes.map((n, i) => (
                              <li key={i} className="flex gap-2 text-[13px] leading-[1.45] text-ink-2">
                                <Info size={13} className="mt-[3px] shrink-0 text-ink-3" />
                                <span className="min-w-0">{n.text}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                </div>
              </details>
            )}
          </div>

          {/* ── The reply ─────────────────────────────────────────── */}
          {showReply && (
            <Panel>
              <h3 ref={replyHeading} tabIndex={-1} className="scroll-mt-5 font-semibold text-ink">
                {p?.revision ? `Revised reply · v${card?.version}` : edited ? "Edited reply to the buyer" : "Reply to the buyer"}
              </h3>
              {p?.revision && (
                <details className="mt-1 break-words text-[13px] text-ink-2">
                  <summary className="cursor-pointer">Your feedback on v{p.revision.fromVersion}</summary>
                  <p className="mt-1.5 whitespace-pre-wrap border-l-2 border-rule pl-3">{p.revision.comment}</p>
                </details>
              )}
              <div className="mt-2">
                <DecisionCardReply text={text} onChange={editReply} draft={draft} translation={translation} translationMatches={Boolean(savedTranslation)} readOnly={approved || answered || rebuilding || Boolean(outdated) || !data.canDecide} />
              </div>
            </Panel>
          )}
        </div>
      )}

      {/* ── The decision, always in reach ─────────────────────────── */}
      {(error || notice || (card && !info && !outdated)) && (
        <div className={cn(PAD, "sticky bottom-0 z-10 space-y-2.5 border-t border-rule-strong bg-surface/95 py-3 shadow-[0_-4px_14px_rgba(21,32,27,0.05)] backdrop-blur")}>
          {error && <div role="alert" className="rounded-lg bg-danger-tint px-3 py-2 text-[13.5px] text-destructive">{error}</div>}
          {autoSend.error && <div role="alert" className="rounded-lg bg-danger-tint px-3 py-2 text-[13.5px] text-destructive">Auto-send switch: {autoSend.error}</div>}
          {notice && <div className="rounded-lg bg-green-soft px-3 py-2 text-[13.5px] text-green-ink">{notice}</div>}

          {card && !info && answered && !outdated && (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2.5 text-[14.5px] font-semibold text-ink">
                <Check size={17} strokeWidth={2.5} className="shrink-0 text-green" />
                Reply sent{data.message.responseSentAt ? ` · ${formatEt(data.message.responseSentAt)} ET` : ""} — this case is closed
              </div>
              {nextButton}
            </div>
          )}
          {card && !info && !answered && !outdated && (
            <>
              {approved ? (
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
                  <div className="flex min-w-0 items-start gap-2.5">
                    {data.send?.status === "CLAIMED" ? (
                      <Loader2 size={17} className="mt-[2px] shrink-0 animate-spin text-green" />
                    ) : sending.tone === "bad" ? (
                      <TriangleAlert size={17} className="mt-[2px] shrink-0 text-destructive" />
                    ) : (
                      <Check size={17} strokeWidth={2.5} className={cn("mt-[2px] shrink-0", sending.tone === "wait" ? "text-warn-strong" : "text-green")} />
                    )}
                    <div className="min-w-0">
                      <div className={cn("text-[14.5px] font-semibold leading-snug", sending.tone === "bad" ? "text-destructive" : "text-ink")}>{sending.title}</div>
                      {sending.detail && <p className="mt-0.5 max-w-[78ch] text-[13px] leading-snug text-ink-2">{sending.detail}</p>}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {data.canDecide && data.send && data.send.status !== "CLAIMED" && (
                      <>
                        {sendMode === "auto" && data.send.status === "QUEUED" && data.send.approvalExpired && autoOn && (
                          <button type="button" disabled={busy} onClick={() => void switchSend("auto")} className={BTN_PRIMARY}>
                            <Send size={15} /> Approve again and send
                          </button>
                        )}
                        {sendMode === "auto" && data.send.status === "QUEUED" && (
                          <button type="button" disabled={busy} onClick={() => void switchSend("manual")} className={BTN_SECOND}>
                            I&apos;ll send it myself
                          </button>
                        )}
                        {autoOn && (data.send.status === "MANUAL" || (data.send.nothingSent && ["FAILED", "BLOCKED"].includes(data.send.status))) && (
                          <button type="button" disabled={busy} onClick={() => void switchSend("auto")} className={data.send.status === "MANUAL" ? BTN_SECOND : BTN_PRIMARY}>
                            <Send size={15} /> {data.send.status === "MANUAL" ? "Send it automatically" : "Try auto-send again"}
                          </button>
                        )}
                        {data.send.nothingSent && ["FAILED", "BLOCKED"].includes(data.send.status) && (
                          <button type="button" disabled={busy} onClick={() => void switchSend("manual")} className={BTN_SECOND}>
                            I&apos;ll send it myself
                          </button>
                        )}
                      </>
                    )}
                    {/* No "Copy" while the sender may still take the reply: pasting it by hand then would send it twice. */}
                    {(sendMode === "manual" || sending.tone === "bad") && data.send?.status !== "CLAIMED" && (
                      <button type="button" onClick={() => void copy()} className={sendMode === "manual" && sending.tone !== "bad" ? BTN_PRIMARY : BTN_SECOND}>
                        {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? "Copied" : "Copy reply"}
                      </button>
                    )}
                    {data.canDecide && data.send?.status !== "CLAIMED" && (
                      confirmHandled ? (
                        <span className="inline-flex items-center gap-1.5">
                          <button type="button" disabled={busy} onClick={() => void markHandled()} className={BTN_PRIMARY}>
                            Confirm closed
                          </button>
                          <button type="button" disabled={busy} onClick={() => setConfirmHandled(false)} className={BTN_SECOND}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button type="button" disabled={busy} onClick={() => setConfirmHandled(true)} className={BTN_SECOND}>
                          Handled in Seller Central
                        </button>
                      )
                    )}
                    {nextButton}
                  </div>
                </div>
              ) : rebuilding ? (
                <p className="py-1 text-[13.5px] text-ink-3">The buttons come back with the new card.</p>
              ) : !data.canDecide ? (
                <p className="py-1 text-[13.5px] text-ink-3">Only the owner decides on replies.</p>
              ) : !data.actionable ? (
                <p className="py-1 text-[13.5px] text-ink-3">This card is {card.status.toLowerCase()} — a newer version is being prepared.</p>
              ) : mode === "idle" ? (
                <div className="space-y-2.5">
                  {refundAsked && (
                    <label className={cn("flex items-start gap-2.5 rounded-lg px-3 py-2 text-[13.5px] leading-snug", refundOk ? "bg-green-soft text-green-ink" : "bg-warn-tint text-warn-strong")}>
                      <input type="checkbox" checked={refundOk} onChange={(e) => setRefundOk(e.target.checked)} className="mt-[3px] size-[15px] shrink-0 accent-[var(--green)]" />
                      {confirmsAlreadyIssuedRefund ? (
                        <span>
                          <span className="font-semibold">I confirm this refund has already been issued in Seller Central.</span> This reply only confirms the completed refund to the buyer — no new refund is offered or triggered here.
                        </span>
                      ) : <span>
                        <span className="font-semibold">{refundLine(refundOffer)}.</span> The reply offers money — it is approved only with this tick. You issue the refund yourself in Seller Central after the buyer answers.
                      </span>}
                    </label>
                  )}
                  <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
                    <div className="flex flex-wrap items-center gap-2">
                      {autoOn && (
                        <button type="button" disabled={blocked} onClick={() => void act("approve", "auto")} className={cn(BTN_PRIMARY, "max-sm:w-full")}>
                          <Send size={15} /> {busy ? "Saving…" : edited ? "Approve my text and send" : "Approve and send"}
                        </button>
                      )}
                      <button type="button" disabled={blocked} onClick={() => void act("approve", "manual")} className={cn(autoOn ? BTN_SECOND : BTN_PRIMARY, "max-sm:w-full")}>
                        <Check size={15} /> {busy ? "Saving…" : autoOn ? "Approve, I’ll send it myself" : !orderId ? "Approve for manual sending" : edited ? "Approve my text" : "Approve reply"}
                      </button>
                      <button ref={changeButton} type="button" disabled={busy} onClick={() => { setMode("rework"); if (!comment && p?.missingRu && p.revision) setComment(p.revision.comment); }} className={cn(BTN_SECOND, "max-sm:flex-1")}>
                        Request changes
                      </button>
                      {!draft && !text && !manualCompose && (
                        <button type="button" disabled={busy} onClick={() => setManualCompose(true)} className={BTN_SECOND}>
                          Write reply
                        </button>
                      )}
                      {confirmHandled ? (
                        <span className="inline-flex items-center gap-1.5">
                          <button type="button" disabled={busy} onClick={() => void markHandled()} className={BTN_PRIMARY}>
                            Confirm closed
                          </button>
                          <button type="button" disabled={busy} onClick={() => setConfirmHandled(false)} className={BTN_SECOND}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button type="button" disabled={busy} onClick={() => setConfirmHandled(true)} className={BTN_SECOND}>
                          Handled in Seller Central
                        </button>
                      )}
                    </div>
                    <AutoSendSwitch state={auto} busy={autoSend.busy} canChange={data.canDecide} onChange={(v) => void autoSend.set(v)} />
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <label htmlFor="decision-comment" className="block text-[13.5px] font-medium leading-snug text-ink">
                    What should change in the decision or the reply?
                  </label>
                  <textarea id="decision-comment" value={comment} onChange={(e) => setComment(e.target.value)} rows={3} placeholder="Type, paste or use keyboard dictation in Russian or English" autoFocus className="block w-full rounded-lg border border-rule-strong bg-surface px-3 py-2 text-[14.5px] leading-relaxed text-ink focus:border-green-mid focus:outline-none focus:ring-2 focus:ring-green-soft2" />
                  <label className="flex items-start gap-2 text-[13px] text-ink-2">
                    <input type="checkbox" checked={mode === "wrong"} onChange={e => setMode(e.target.checked ? "wrong" : "rework")} className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[var(--green)]" />
                    Also save this feedback now as a rule for similar cases
                  </label>
                  <div className="flex gap-2">
                    <button type="button" disabled={busy || !comment.trim()} onClick={() => void act(mode)} className={cn(BTN_PRIMARY, "max-sm:flex-1")}>
                      {busy ? "Saving…" : "Create revised draft"}
                    </button>
                    <button type="button" disabled={busy} onClick={() => { setMode("idle"); requestAnimationFrame(() => changeButton.current?.focus()); }} className={BTN_SECOND}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {comment.trim() && mode !== "idle" && (rebuilding || !data.actionable) && (
        <div className="space-y-1 rounded-lg border border-rule p-3 text-sm">
          <span className="font-medium">Your unsaved feedback</span>
          <p className="whitespace-pre-wrap select-text">{comment}</p>
        </div>
      )}

      {/* ── Everything technical ──────────────────────────────────── */}
      {p && <Details payload={p} summary={s} card={card} approvals={data.approvals} factsMatchCard={data.factsMatchCard ?? null} brief={brief} />}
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
  approvals,
  factsMatchCard,
  brief,
}: {
  payload: CardPayload;
  summary: CardSummary | null;
  card: CardResponse["card"];
  approvals?: ApprovalEvent[] | null;
  factsMatchCard: boolean | null;
  brief: string;
}) {
  const facts = summary?.details.facts.length ? summary.details.facts : (payload.dataRu || []).map((value) => ({ label: null, value, sources: [] as string[] }));
  const d = summary?.delivery;
  return (
    <details className="group border-t border-rule">
      <summary className={cn(PAD, "flex cursor-pointer select-none list-none items-center justify-between gap-3 py-2.5 text-[13px] font-medium text-ink-2 hover:bg-surface-tint [&::-webkit-details-marker]:hidden")}>
        <span>Details and sources</span>
        <ChevronDown size={16} className="shrink-0 text-ink-3 transition-transform group-open:rotate-180" />
      </summary>
      <div className={cn(PAD, "space-y-6 pb-6 pt-2 text-[13px] leading-relaxed text-ink-2")}>
        {approvals !== undefined && (
          <DetailSection title="Approval history">
            {approvals === null ? <p>Approval history is temporarily unavailable.</p> : approvals.length === 0 ? <p>No approval recorded for this case.</p> : (
              <ol className="divide-y divide-rule">
                {approvals.map((event, i) => (
                  <li key={i} className="py-1.5">
                    <span className="font-medium text-ink">{event.outcome === "accepted" ? (event.action === "send_mode" ? "Sending mode confirmed" : "Approved") : event.outcome === "rejected" ? "Request declined" : "Request received, outcome unconfirmed"}</span>
                    {" · v"}{event.version}{event.mode && ` · ${event.mode === "auto" ? "Automatic" : "Manual"}`}{" · "}{formatEt(event.at)} ET
                    {event.reason && <span className="block">{event.reason}</span>}
                  </li>
                ))}
              </ol>
            )}
          </DetailSection>
        )}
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
