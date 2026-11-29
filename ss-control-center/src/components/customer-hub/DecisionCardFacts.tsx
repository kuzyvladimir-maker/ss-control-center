"use client";

/**
 * The three things the owner used to paste as screenshots, side by side:
 * what the buyer wrote, the order, the delivery. Read-only.
 */
import { useState, type ReactNode } from "react";
import { Check, CircleHelp, Clock, Copy, PackageCheck, Truck, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CardSummary } from "@/lib/customer-hub/card-summary";
import {
  TIMELINE_LABEL,
  formatDay,
  formatEt,
  formatStep,
  handoverVerdict,
  money,
  promiseVerdict,
  timelineIsEastern,
  transitLabel,
  type Tone,
  type Verdict,
} from "./decision-card-format";

export function BlockLabel({ children }: { children: ReactNode }) {
  return <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-3">{children}</h3>;
}

const UNKNOWN = <span className="font-normal text-ink-4">unknown</span>;

function CopyButton({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard?.writeText?.(value);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-bg-elev hover:text-ink"
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

// ── 1. Buyer wrote ────────────────────────────────────────────────────

export function BuyerBlock({
  summary,
  gist,
  original,
  history,
}: {
  summary: CardSummary | null;
  gist: string | null;
  original: string | null;
  history: string | null;
}) {
  const [showOriginal, setShowOriginal] = useState(false);
  const b = summary?.buyer;
  const received = formatEt(b?.receivedAt, { weekday: true });
  const cancel = b?.cancelRequest;
  const earlier = (history || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return (
    <div>
      <BlockLabel>Buyer wrote</BlockLabel>
      <p className="mt-3 whitespace-pre-wrap text-[16px] leading-[1.55] text-ink">{gist || original || <span className="text-ink-3">No message text.</span>}</p>

      {gist && original && (
        <div className="mt-3">
          <button type="button" aria-expanded={showOriginal} onClick={() => setShowOriginal((v) => !v)} className="text-[13px] font-medium text-green underline decoration-green/30 underline-offset-4 hover:decoration-green">
            {showOriginal ? "Hide original" : "Show original"}
          </button>
          {showOriginal && <blockquote className="mt-2.5 whitespace-pre-wrap border-l-2 border-rule-strong pl-3.5 text-[14px] leading-relaxed text-ink-2">{original}</blockquote>}
        </div>
      )}

      <dl className="mt-5 space-y-1.5 text-[13px] text-ink-2">
        {received && (
          <div className="flex gap-2">
            <dt className="shrink-0 text-ink-3">Received</dt>
            <dd className="tabular text-ink">{received} ET</dd>
          </div>
        )}
        {b?.viaAmazonSupport && <div>Written by Amazon Customer Service on the buyer&apos;s behalf — Amazon expects an answer within 48 h.</div>}
        {typeof b?.previousMessages === "number" && <div>{b.previousMessages === 0 ? "First message from this buyer on the order." : `${b.previousMessages} earlier message${b.previousMessages === 1 ? "" : "s"} from this buyer on the order.`}</div>}
        {cancel && (
          <div className={cn(cancel.beforeLabel ? "font-medium text-destructive" : "text-ink-2")}>
            Official cancellation request{cancel.requestedAt ? ` · ${formatEt(cancel.requestedAt)} ET` : ""} ·{" "}
            {cancel.beforeLabel === true ? "before the label was bought" : cancel.beforeLabel === false ? "after the label was bought" : "timing against the label unknown"}
          </div>
        )}
      </dl>

      {earlier.length > 0 && (
        <div className="mt-5 border-t border-rule pt-4">
          <div className="text-[12px] font-medium text-ink-3">Earlier in this thread</div>
          <ul className="mt-2 space-y-1.5 text-[13.5px] leading-snug text-ink-2">
            {earlier.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── 2. Order ──────────────────────────────────────────────────────────

function Row({ label, children, strong }: { label: string; children: ReactNode; strong?: boolean }) {
  return (
    <>
      <dt className="py-[5px] text-[13px] text-ink-3">{label}</dt>
      <dd className={cn("tabular py-[5px] text-[14.5px] text-ink", strong ? "font-semibold" : "font-medium")}>{children}</dd>
    </>
  );
}

export function TypeTag({ type }: { type: "Frozen" | "Dry" | null }) {
  if (!type) return null;
  return <span className={cn("inline-flex h-[22px] items-center rounded px-2 text-[12px] font-semibold", type === "Frozen" ? "bg-frozen-tint text-frozen" : "bg-dry-tint text-dry")}>{type}</span>;
}

export function OrderBlock({ summary }: { summary: CardSummary }) {
  const o = summary.order;
  return (
    <div>
      <BlockLabel>Order</BlockLabel>
      <dl className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5">
        <Row label="Purchased">{formatDay(o.purchasedOn) || UNKNOWN}</Row>
        <Row label="Ship by">{formatDay(o.shipBy) || UNKNOWN}</Row>
        <Row label="Deliver by" strong>
          {formatDay(o.deliverBy) || UNKNOWN}
        </Row>
        <div className="col-span-2 my-2.5 border-t border-rule" />
        <dt className="col-span-2 pt-[5px] text-[13px] text-ink-3">Items</dt>
        <dd className="col-span-2 pb-2 pt-1 text-[14.5px] leading-snug text-ink">
          {o.lines.length ? (
            <ul className="space-y-1.5">
              {o.lines.map((line, i) => (
                <li key={i} className="flex gap-2">
                  <span className="tabular shrink-0 font-semibold">{line.qty ?? "?"} ×</span>
                  <span className="min-w-0">{line.title}</span>
                </li>
              ))}
            </ul>
          ) : (
            UNKNOWN
          )}
        </dd>
        <Row label="Total" strong>
          {money(o.total) || UNKNOWN}
        </Row>
        <Row label="Type">{o.productType ? <TypeTag type={o.productType} /> : UNKNOWN}</Row>
        {o.requestedService && <Row label="Buyer chose">{o.requestedService} delivery</Row>}
      </dl>
    </div>
  );
}

// ── 3. Delivery ───────────────────────────────────────────────────────

const TONE_TEXT: Record<Tone, string> = { good: "text-green", bad: "text-destructive", warn: "text-warn-strong", open: "text-info", unknown: "text-ink-3" };

function ToneIcon({ tone, size = 16 }: { tone: Tone; size?: number }) {
  const cls = cn("mt-[2px] shrink-0", TONE_TEXT[tone]);
  if (tone === "good") return <Check size={size} strokeWidth={2.5} className={cls} />;
  if (tone === "bad") return <X size={size} strokeWidth={2.5} className={cls} />;
  if (tone === "warn") return <TriangleAlert size={size} className={cls} />;
  if (tone === "open") return <Clock size={size} className={cls} />;
  return <CircleHelp size={size} className={cls} />;
}

function VerdictRow({ verdict }: { verdict: Verdict }) {
  return (
    <li className="flex gap-2.5">
      <ToneIcon tone={verdict.tone} />
      <div className="min-w-0">
        <div className={cn("text-[14.5px] font-semibold leading-snug", verdict.tone === "unknown" ? "text-ink-2" : TONE_TEXT[verdict.tone] === "text-green" ? "text-ink" : TONE_TEXT[verdict.tone])}>{verdict.title}</div>
        {verdict.detail && <div className="tabular mt-0.5 text-[12.5px] leading-snug text-ink-3">{verdict.detail}</div>}
      </div>
    </li>
  );
}

export function DeliveryBlock({ summary }: { summary: CardSummary }) {
  const d = summary.delivery;
  const eastern = timelineIsEastern(d.timeline);
  const deliveredStep = d.timeline.find((s) => s.kind === "delivered");
  const transit = transitLabel(d);
  const delivered = d.state === "delivered";

  const headline =
    d.state === "delivered"
      ? { icon: <PackageCheck size={20} className="text-green" />, title: "Delivered", when: deliveredStep ? formatStep(deliveredStep, eastern) : null, tone: "text-ink" }
      : d.state === "in_transit"
        ? { icon: <Truck size={20} className="text-info" />, title: "On its way", when: "not delivered yet", tone: "text-ink" }
        : d.state === "label_only"
          ? { icon: <Clock size={20} className="text-warn-strong" />, title: "Label only", when: "the carrier has not scanned the parcel", tone: "text-ink" }
          : d.state === "no_label"
            ? { icon: <Clock size={20} className="text-ink-3" />, title: "Not shipped", when: "no label was bought", tone: "text-ink" }
            : { icon: <CircleHelp size={20} className="text-ink-3" />, title: "Delivery status unknown", when: null, tone: "text-ink-2" };

  const speed = d.serviceClass === "expedited" ? "expedited" : d.serviceClass === "non_expedited" ? "not expedited" : null;
  const buyShipping = d.buyShipping === "yes" ? "Amazon Buy Shipping" : d.buyShipping === "no" ? "not Amazon Buy Shipping" : "Buy Shipping not confirmed";

  return (
    <div>
      <BlockLabel>Delivery</BlockLabel>

      <div className="mt-3 flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{headline.icon}</span>
        <div className="min-w-0">
          <div className={cn("text-[19px] font-semibold leading-tight tracking-tight", headline.tone)}>
            {headline.title}
            {headline.when && <span className="tabular font-medium text-ink-2"> · {headline.when}</span>}
          </div>
          <div className="mt-1 text-[13px] text-ink-3">
            {[!delivered && d.carrierEstimate ? `carrier estimate ${formatDay(d.carrierEstimate)}` : null, transit].filter(Boolean).join(" · ") || (d.state === "unknown" ? "No tracking data was collected." : null)}
          </div>
        </div>
      </div>

      <ul className="mt-4 space-y-2.5">
        <VerdictRow verdict={handoverVerdict(d, summary.order.shipBy)} />
        <VerdictRow verdict={promiseVerdict(d, summary.order.deliverBy)} />
        {d.handedOverAsPlanned === "no" && (
          <VerdictRow verdict={{ tone: "warn", title: "Handed over later than the day the label was bought for", detail: d.plannedShipDay ? `label bought for ${formatDay(d.plannedShipDay, { weekday: false })}` : null }} />
        )}
      </ul>

      <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 border-t border-rule pt-3">
        <dt className="py-[5px] text-[13px] text-ink-3">Service</dt>
        <dd className="py-[5px] text-[14.5px] font-medium text-ink">
          {d.service || d.carrier || UNKNOWN}
          <span className="block text-[12.5px] font-normal text-ink-3">
            {speed ? `${speed} · ` : ""}
            <span className={cn(d.buyShipping === "no" && "font-medium text-warn-strong")}>{buyShipping}</span>
          </span>
        </dd>
        <dt className="py-[5px] text-[13px] text-ink-3">Tracking</dt>
        <dd className="flex items-center gap-1 py-[3px]">
          {d.trackingNumber ? (
            <>
              <span className="break-all font-mono text-[13px] text-ink">{d.trackingNumber}</span>
              <CopyButton value={d.trackingNumber} label="Copy tracking number" />
            </>
          ) : (
            UNKNOWN
          )}
        </dd>
      </dl>

      {d.timeline.length > 0 && (
        <div className="mt-3 border-t border-rule pt-4">
          <ol>
            {d.timeline.map((step, i) => {
              const last = i === d.timeline.length - 1;
              const done = step.kind === "delivered";
              const alert = step.kind === "attempt" || step.kind === "delay";
              return (
                <li key={i} className="grid grid-cols-[108px_13px_minmax(0,1fr)] gap-x-2.5">
                  <div className="tabular text-right text-[12.5px] leading-[20px] text-ink-2">{formatStep(step, eastern)}</div>
                  <div className="flex flex-col items-center">
                    <span className={cn("mt-[5.5px] size-[9px] shrink-0 rounded-full border-2", done ? "border-green bg-green" : alert ? "border-warn bg-warn-tint" : step.kind === "label" ? "border-ink-4 bg-surface" : "border-green-mid bg-surface")} />
                    {!last && <span className="w-px flex-1 bg-rule-strong" />}
                  </div>
                  <div className={cn("min-w-0", last ? "pb-0" : "pb-2.5")}>
                    <div className={cn("text-[13.5px] leading-[20px]", done ? "font-semibold text-ink" : alert ? "font-semibold text-warn-strong" : "font-medium text-ink")}>{TIMELINE_LABEL[step.kind]}</div>
                    {/* A label line has no scan to quote: the carrier only repeats "label created". */}
                    {step.kind !== "label" && <div className="text-[12px] leading-[1.35] text-ink-3">{[step.description.replace(/\.$/, ""), step.location].filter(Boolean).join(" · ")}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
          <p className="mt-2.5 text-[11.5px] text-ink-4">{eastern ? "Scan times in Eastern time." : "Scan times as the carrier prints them, local to each scan."}</p>
        </div>
      )}
    </div>
  );
}
