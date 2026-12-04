"use client";

/**
 * The facts of a case, as the owner used to paste them in screenshots:
 * what the buyer wrote (left, with the decision) and one rail with the order
 * and the delivery (right). Read-only.
 */
import { useState, type ReactNode } from "react";
import { Check, ChevronDown, CircleHelp, Clock, Copy, PackageCheck, Truck, TriangleAlert, X } from "lucide-react";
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

export function BlockLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <h3 className={cn("font-mono text-[10.5px] uppercase tracking-[0.14em] text-ink-3", className)}>{children}</h3>;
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

export function TypeTag({ type }: { type: "Frozen" | "Dry" | null }) {
  if (!type) return null;
  return <span className={cn("inline-flex h-[20px] items-center rounded px-1.5 text-[11.5px] font-semibold", type === "Frozen" ? "bg-frozen-tint text-frozen" : "bg-dry-tint text-dry")}>{type}</span>;
}

// ── What the buyer wrote ──────────────────────────────────────────────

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
  const meta = [
    received ? `Received ${received} ET` : null,
    typeof b?.previousMessages === "number" ? (b.previousMessages === 0 ? "first message in this conversation" : `${b.previousMessages} earlier message${b.previousMessages === 1 ? "" : "s"}`) : null,
  ].filter(Boolean);
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <BlockLabel>Buyer wrote</BlockLabel>
        {meta.length > 0 && <span className="tabular text-[12px] text-ink-3">{meta.join(" · ")}</span>}
      </div>
      <p className="mt-2 whitespace-pre-wrap text-[15px] leading-[1.5] text-ink">{gist || original || <span className="text-ink-3">No message text.</span>}</p>

      {gist && original && (
        <div className="mt-1.5">
          <button type="button" aria-expanded={showOriginal} onClick={() => setShowOriginal((v) => !v)} className="text-[12.5px] font-medium text-green underline decoration-green/30 underline-offset-4 hover:decoration-green">
            {showOriginal ? "Hide original" : "Show original"}
          </button>
          {showOriginal && <blockquote className="mt-2 whitespace-pre-wrap border-l-2 border-rule-strong pl-3 text-[13.5px] leading-relaxed text-ink-2">{original}</blockquote>}
        </div>
      )}

      {(b?.viaAmazonSupport || cancel) && (
        <div className="mt-2.5 space-y-1 text-[12.5px] leading-snug text-ink-2">
          {b?.viaAmazonSupport && <div>Written by Amazon Customer Service on the buyer&apos;s behalf — Amazon expects an answer within 48 h.</div>}
          {cancel && (
            <div className={cn(cancel.beforeLabel ? "font-medium text-destructive" : "text-ink-2")}>
              Official cancellation request{cancel.requestedAt ? ` · ${formatEt(cancel.requestedAt)} ET` : ""} ·{" "}
              {cancel.beforeLabel === true ? "before the label was bought" : cancel.beforeLabel === false ? "after the label was bought" : "timing against the label unknown"}
            </div>
          )}
        </div>
      )}

      {earlier.length > 0 && (
        <div className="mt-3 border-t border-rule pt-2.5">
          <div className="text-[12px] font-medium text-ink-3">Earlier in this thread</div>
          <ul className="mt-1.5 space-y-1 text-[13px] leading-snug text-ink-2">
            {earlier.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── Order and delivery: one rail ──────────────────────────────────────

const TONE_TEXT: Record<Tone, string> = { good: "text-green", bad: "text-destructive", warn: "text-warn-strong", open: "text-info", unknown: "text-ink-3" };

function ToneIcon({ tone, size = 14 }: { tone: Tone; size?: number }) {
  const cls = cn("mt-[3px] shrink-0", TONE_TEXT[tone]);
  if (tone === "good") return <Check size={size} strokeWidth={2.75} className={cls} />;
  if (tone === "bad") return <X size={size} strokeWidth={2.75} className={cls} />;
  if (tone === "warn") return <TriangleAlert size={size} className={cls} />;
  if (tone === "open") return <Clock size={size} className={cls} />;
  return <CircleHelp size={size} className={cls} />;
}

function VerdictRow({ verdict }: { verdict: Verdict }) {
  return (
    <li className="flex gap-2">
      <ToneIcon tone={verdict.tone} />
      <div className="min-w-0">
        <div className={cn("text-[13.5px] font-semibold leading-snug", verdict.tone === "unknown" ? "text-ink-2" : verdict.tone === "good" ? "text-ink" : TONE_TEXT[verdict.tone])}>{verdict.title}</div>
        {verdict.detail && <div className="tabular text-[12px] leading-snug text-ink-3">{verdict.detail}</div>}
      </div>
    </li>
  );
}

function DateCell({ label, value, strong }: { label: string; value: string | null; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11.5px] text-ink-3">{label}</dt>
      <dd className={cn("tabular mt-0.5 truncate text-[13.5px] text-ink", strong ? "font-semibold" : "font-medium")}>{value || UNKNOWN}</dd>
    </div>
  );
}

export function FactsRail({ summary, image }: { summary: CardSummary; image?: string | null }) {
  const listing = summary.listingInquiry;
  if (listing) return (
    <div>
      <BlockLabel>Listing in the buyer’s inquiry</BlockLabel>
      <div className="mt-2 flex items-start gap-3">
        {image && (
          // eslint-disable-next-line @next/next/no-img-element -- the Amazon catalog photo
          <img src={image} alt="" loading="lazy" className="size-16 shrink-0 rounded-lg border border-rule object-contain" />
        )}
        <div className="min-w-0 space-y-1 text-[13.5px] text-ink">
          {listing.title && <p className="font-medium">{listing.title}</p>}
          <p>{listing.asin ? `ASIN ${listing.asin}` : "Product identifier unavailable"}</p>
          {listing.quotedShippingUsd != null && <p>Shipping shown to the buyer · {money(listing.quotedShippingUsd)}</p>}
          {listing.offer?.prime != null && <p>Our offer · {listing.offer.prime ? "Prime eligible" : "No Prime badge"}</p>}
          {listing.offer?.shippingUsd != null && <p>Shipping on our current offer · {money(listing.offer.shippingUsd)}</p>}
        </div>
      </div>
    </div>
  );
  const o = summary.order;
  const d = summary.delivery;
  const eastern = timelineIsEastern(d.timeline);
  const deliveredStep = d.timeline.find((s) => s.kind === "delivered");
  const transit = transitLabel(d);
  const delivered = d.state === "delivered";

  const headline =
    d.state === "delivered"
      ? { icon: <PackageCheck size={17} className="text-green" />, title: "Delivered", when: deliveredStep ? formatStep(deliveredStep, eastern) : null }
      : d.state === "in_transit"
        ? { icon: <Truck size={17} className="text-info" />, title: "On its way", when: "not delivered yet" }
        : d.state === "label_only"
          ? { icon: <Clock size={17} className="text-warn-strong" />, title: "Label only", when: "the carrier has not scanned the parcel" }
          : d.state === "no_label"
            ? { icon: <Clock size={17} className="text-ink-3" />, title: "Not shipped", when: "no label was bought" }
            : { icon: <CircleHelp size={17} className="text-ink-3" />, title: "Delivery status unknown", when: null };

  const speed = d.serviceClass === "expedited" ? "expedited" : d.serviceClass === "non_expedited" ? "not expedited" : null;
  const buyShipping = d.buyShipping === "yes" ? "Amazon Buy Shipping" : d.buyShipping === "no" ? "not Amazon Buy Shipping" : "Buy Shipping not confirmed";
  const under = [!delivered && d.carrierEstimate ? `carrier estimate ${formatDay(d.carrierEstimate)}` : null, transit].filter(Boolean).join(" · ") || (d.state === "unknown" ? "No tracking data was collected." : null);
  // Several items, or more than one of an item: the header line cannot carry it all.
  const showLines = o.lines.length > 1 || o.lines.some((l) => (l.qty ?? 1) > 1);

  return (
    <div>
      {/* What was bought: the listing photo and the title, once. */}
      {(image || o.lines.length > 0) && (
        <div className="mb-3 flex items-center gap-3 border-b border-rule pb-3">
          {image ? (
            // eslint-disable-next-line @next/next/no-img-element -- a small listing photo from Amazon's own CDN
            <img src={image} alt="" loading="lazy" className="size-[64px] shrink-0 rounded-lg border border-rule bg-surface object-contain" />
          ) : (
            <div className="flex size-[64px] shrink-0 items-center justify-center rounded-lg border border-rule bg-surface-tint text-[10.5px] text-ink-4">no photo</div>
          )}
          <div className="min-w-0">
            <p className="line-clamp-3 text-[13.5px] font-medium leading-snug text-ink">{o.lines.length ? o.lines.map((l) => ((l.qty ?? 1) > 1 || o.lines.length > 1 ? `${l.qty ?? "?"} × ${l.title}` : l.title)).join(" · ") : "Product not known"}</p>
            <div className="mt-1 flex items-center gap-2 text-[12.5px] text-ink-2">
              {money(o.total) && <span className="tabular font-semibold text-ink">{money(o.total)}</span>}
              <TypeTag type={o.productType} />
            </div>
          </div>
        </div>
      )}

      <BlockLabel>Order and delivery</BlockLabel>

      <div className="mt-2 flex items-start gap-2">
        <span className="mt-[2px] shrink-0">{headline.icon}</span>
        <div className="min-w-0">
          <div className="text-[16px] font-semibold leading-tight tracking-tight text-ink">
            {headline.title}
            {headline.when && <span className="tabular font-medium text-ink-2"> · {headline.when}</span>}
          </div>
          {under && <div className="mt-0.5 text-[12.5px] text-ink-3">{under}</div>}
        </div>
      </div>

      <ul className="mt-2.5 space-y-1.5">
        <VerdictRow verdict={handoverVerdict(d, o.shipBy)} />
        <VerdictRow verdict={promiseVerdict(d, o.deliverBy)} />
        {d.handedOverAsPlanned === "no" && (
          <VerdictRow verdict={{ tone: "warn", title: "Handed over later than the day the label was bought for", detail: d.plannedShipDay ? `label bought for ${formatDay(d.plannedShipDay, { weekday: false })}` : null }} />
        )}
      </ul>

      <dl className="mt-3 grid grid-cols-3 gap-x-3 border-t border-rule pt-2.5">
        <DateCell label="Purchased" value={formatDay(o.purchasedOn)} />
        <DateCell label="Ship by" value={formatDay(o.shipBy)} />
        <DateCell label="Deliver by" value={formatDay(o.deliverBy)} strong />
      </dl>

      <dl className="mt-2.5 space-y-1.5 border-t border-rule pt-2.5 text-[13px]">
        <div className="flex gap-x-3">
          <dt className="w-[78px] shrink-0 text-ink-3">Service</dt>
          <dd className="min-w-0 text-ink">
            <span className="font-medium">{d.service || d.carrier || UNKNOWN}</span>
            <span className="block text-[12px] leading-snug text-ink-3">
              {speed ? `${speed} · ` : ""}
              <span className={cn(d.buyShipping === "no" && "font-medium text-warn-strong")}>{buyShipping}</span>
            </span>
          </dd>
        </div>
        {o.requestedService && (
          <div className="flex gap-x-3">
            <dt className="w-[78px] shrink-0 text-ink-3">Buyer chose</dt>
            <dd className="min-w-0 font-medium text-ink">{o.requestedService} delivery</dd>
          </div>
        )}
        <div className="flex items-center gap-x-3">
          <dt className="w-[78px] shrink-0 text-ink-3">Tracking</dt>
          <dd className="flex min-w-0 items-center gap-1">
            {d.trackingNumber ? (
              <>
                <span className="break-all font-mono text-[12.5px] text-ink">{d.trackingNumber}</span>
                <CopyButton value={d.trackingNumber} label="Copy tracking number" />
              </>
            ) : (
              UNKNOWN
            )}
          </dd>
        </div>
        {showLines && (
          <div className="flex gap-x-3">
            <dt className="w-[78px] shrink-0 text-ink-3">Items</dt>
            <dd className="min-w-0 text-ink">
              <ul className="space-y-0.5">
                {o.lines.map((line, i) => (
                  <li key={i} className="flex gap-1.5 leading-snug">
                    <span className="tabular shrink-0 font-semibold">{line.qty ?? "?"} ×</span>
                    <span className="min-w-0">{line.title}</span>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
      </dl>

      {d.timeline.length > 0 && (
        // The two verdicts above already say what the scans mean; the scans
        // themselves are one click away — open at once only while the parcel is still moving.
        <details open={!delivered} className="group mt-2.5 border-t border-rule pt-2">
          <summary className="flex cursor-pointer select-none list-none items-center justify-between gap-2 py-1 text-[12.5px] font-medium text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
            <span>Carrier scans · {d.timeline.length}</span>
            <ChevronDown size={14} className="shrink-0 text-ink-3 transition-transform group-open:rotate-180" />
          </summary>
          <ol className="mt-1.5">
            {d.timeline.map((step, i) => {
              const last = i === d.timeline.length - 1;
              const done = step.kind === "delivered";
              const alert = step.kind === "attempt" || step.kind === "delay";
              const quote = step.kind !== "label" ? [step.description.replace(/\.$/, ""), step.location].filter(Boolean).join(" · ") : "";
              return (
                <li key={i} className="grid grid-cols-[100px_11px_minmax(0,1fr)] gap-x-2">
                  <div className="tabular text-right text-[12px] leading-[18px] text-ink-2">{formatStep(step, eastern)}</div>
                  <div className="flex flex-col items-center">
                    <span className={cn("mt-[5px] size-[8px] shrink-0 rounded-full border-2", done ? "border-green bg-green" : alert ? "border-warn bg-warn-tint" : step.kind === "label" ? "border-ink-4 bg-surface" : "border-green-mid bg-surface")} />
                    {!last && <span className="w-px flex-1 bg-rule-strong" />}
                  </div>
                  {/* One line per step; the carrier's own words in full on hover and under "Details". */}
                  <div title={quote || undefined} className={cn("min-w-0 truncate text-[12.5px] leading-[18px]", last ? "pb-0" : "pb-1.5")}>
                    <span className={cn(done ? "font-semibold text-ink" : alert ? "font-semibold text-warn-strong" : "font-medium text-ink")}>{TIMELINE_LABEL[step.kind]}</span>
                    {/* A label line has no scan to quote: the carrier only repeats "label created". */}
                    {quote && <span className="text-[12px] text-ink-3"> · {quote}</span>}
                  </div>
                </li>
              );
            })}
          </ol>
          <p className="mt-1.5 text-[11px] text-ink-4">{eastern ? "Scan times in Eastern time." : "Scan times as the carrier prints them, local to each scan."}</p>
        </details>
      )}
    </div>
  );
}
