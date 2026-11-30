/**
 * How the decision card writes dates, money and verdicts. Pure, no React.
 *
 * Three kinds of time reach the card and each is written honestly:
 *   • an instant (ISO with a zone: the buyer's message, the label purchase, a
 *     FedEx scan)                       → Eastern time, "Nov 25, 12:21 PM";
 *   • a calendar day (Amazon's Ship by / Deliver by, a promised date)
 *                                        → "Wed, Nov 25", no clock;
 *   • a carrier scan with no zone (UPS, USPS) → the clock the carrier printed,
 *     never shifted — the timeline says which of the two it shows.
 */
import type { CardSummary, PromiseState, TimelineKind, TimelineStep } from "@/lib/customer-hub/card-summary";

const ET = "America/New_York";

const withYear = (d: Date, zone: string) => {
  const year = Number(d.toLocaleDateString("en-US", { timeZone: zone, year: "numeric" }));
  return year !== new Date().getFullYear();
};

/** ISO instant → "Wed, Nov 25, 12:21 PM" in Eastern time. */
export function formatEt(iso: string | null | undefined, opts: { weekday?: boolean } = {}): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("en-US", {
    timeZone: ET,
    weekday: opts.weekday ? "short" : undefined,
    month: "short",
    day: "numeric",
    year: withYear(d, ET) ? "numeric" : undefined,
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "2026-11-25" → "Wed, Nov 25". The day is a calendar day: no zone is applied. */
export function formatDay(day: string | null | undefined, opts: { weekday?: boolean } = {}): string | null {
  if (!day || !/^\d{4}-\d{2}-\d{2}/.test(day)) return null;
  const d = new Date(`${day.slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: opts.weekday === false ? undefined : "short",
    month: "short",
    day: "numeric",
    year: withYear(d, "UTC") ? "numeric" : undefined,
  });
}

/** "2026-11-25" + "12:16" (the carrier's own clock) → "Nov 25, 12:16 PM". Without a time: the day alone. */
export function formatScan(date: string, time: string | null): string {
  const m = /^(\d{2}):(\d{2})/.exec(time || "");
  const d = new Date(`${date.slice(0, 10)}T${m ? `${m[1]}:${m[2]}` : "12:00"}:00Z`);
  if (Number.isNaN(d.getTime())) return [date, time].filter(Boolean).join(" ");
  return d.toLocaleString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: withYear(d, "UTC") ? "numeric" : undefined,
    hour: m ? "numeric" : undefined,
    minute: m ? "2-digit" : undefined,
  });
}

/** One timeline step: Eastern when the scan carries its own instant, the carrier's clock otherwise. */
export function formatStep(step: Pick<TimelineStep, "date" | "time" | "instant">, eastern: boolean): string {
  return (eastern && formatEt(step.instant)) || formatScan(step.date, step.time);
}

/** Every key scan carries its own instant → the whole timeline can be shown in Eastern time. */
export function timelineIsEastern(steps: TimelineStep[]): boolean {
  return steps.length > 0 && steps.every((s) => Boolean(s.instant));
}

export function money(amount: number | null | undefined): string | null {
  return typeof amount === "number" && Number.isFinite(amount) ? amount.toLocaleString("en-US", { style: "currency", currency: "USD" }) : null;
}

export function countdown(deadline: string, now = Date.now()): { label: string; overdue: boolean; soon: boolean } {
  const hours = (Date.parse(deadline) - now) / 3_600_000;
  if (!Number.isFinite(hours)) return { label: "Deadline unknown", overdue: false, soon: false };
  if (hours <= 0) return { label: `Overdue by ${Math.max(1, Math.round(-hours))} h`, overdue: true, soon: false };
  return { label: `${hours < 1 ? "Under 1" : Math.round(hours)} h left`, overdue: false, soon: hours < 6 };
}

export const TIMELINE_LABEL: Record<TimelineKind, string> = {
  label: "Label created",
  first_scan: "Carrier has the parcel",
  handoff: "Post office hand-off",
  attempt: "Delivery attempt",
  delay: "Delay reported",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  latest: "Latest scan",
};

const ACTION_LABEL: Record<string, string> = {
  clarify: "Ask the buyer",
  reassure: "Reassure the buyer",
  none: "Reply only",
  investigate: "Investigate first",
  no_refund: "No refund",
  full_refund: "Full refund",
  replacement: "Send a replacement",
  partial_refund: "Refund offer",
  redirect_amazon: "Refer to Amazon",
};

/** The engine's action code in plain English; an unknown code is shown as it is. */
export function actionLabel(action: string | null | undefined): string | null {
  if (!action) return null;
  return ACTION_LABEL[action] || action.replace(/_/g, " ");
}

const PAYER_LABEL: Record<string, string> = {
  none: "No money from us",
  us: "We pay",
  amazon: "Amazon pays",
  carrier: "Carrier pays",
  buyer: "Buyer pays",
};

export function payerLabel(who: string | null | undefined): string | null {
  return who ? PAYER_LABEL[who] || null : null;
}

export type Tone = "good" | "bad" | "warn" | "open" | "unknown";

export interface Verdict {
  tone: Tone;
  title: string;
  detail: string | null;
}

const join = (parts: Array<string | null | false | undefined>) => parts.filter(Boolean).join(" · ") || null;

/** Was the parcel handed to the carrier by Ship by? */
export function handoverVerdict(d: CardSummary["delivery"], shipBy: string | null): Verdict {
  const first = d.timeline.find((s) => s.kind === "first_scan");
  const scan = first ? `first scan ${formatStep(first, timelineIsEastern(d.timeline))}` : null;
  const by = shipBy ? `Ship by ${formatDay(shipBy, { weekday: false })}` : "Ship by unknown";
  if (!d.firstCarrierScan)
    return { tone: "unknown", title: "No carrier scan yet", detail: join([d.state === "no_label" ? "no label was bought" : d.state === "label_only" ? "label bought, the carrier has not scanned the parcel" : null, by]) };
  if (d.handedOverOnTime === "yes") return { tone: "good", title: "Handed to the carrier on time", detail: join([scan, by]) };
  if (d.handedOverOnTime === "no") return { tone: "bad", title: "Handed to the carrier late", detail: join([scan, by]) };
  return { tone: "unknown", title: "On-time hand-over not proven", detail: join([scan, by]) };
}

/** Was (or is) the delivery inside what was promised — the service's own date and Amazon's Deliver by? */
export function promiseVerdict(d: CardSummary["delivery"], deliverBy: string | null): Verdict {
  const service: PromiseState = d.withinServicePromise;
  const amazon: PromiseState = d.withinDeliverBy;
  const dates = join([
    d.promisedServiceDate ? `service promised ${formatDay(d.promisedServiceDate, { weekday: false })}` : "service promise date unknown",
    deliverBy ? `Deliver by ${formatDay(deliverBy, { weekday: false })}` : "Deliver by unknown",
  ]);
  if (d.state === "delivered") {
    if (amazon === "no") return { tone: "bad", title: service === "no" ? "Delivered late" : "Delivered after Amazon's Deliver by", detail: dates };
    if (service === "no") return { tone: "warn", title: "Delivered later than the service promised", detail: dates };
    if (amazon === "yes" && service === "yes") return { tone: "good", title: "Delivered within the promise", detail: dates };
    if (amazon === "yes") return { tone: "good", title: "Delivered within Amazon's Deliver by", detail: dates };
    if (service === "yes") return { tone: "good", title: "Delivered within the service promise", detail: dates };
    return { tone: "unknown", title: "Promise not checked — the dates are unknown", detail: dates };
  }
  if (amazon === "no") return { tone: "bad", title: "Past Amazon's Deliver by, not delivered", detail: dates };
  if (service === "no") return { tone: "warn", title: "Behind the service promise, not delivered", detail: dates };
  if (amazon === "pending" || service === "pending") return { tone: "open", title: "Not delivered yet — still inside the promise", detail: dates };
  return { tone: "unknown", title: "Not delivered — promise not checked", detail: dates };
}

/** "40 h in transit" when both scans carry a time; whole days otherwise; null when not known. */
export function transitLabel(d: CardSummary["delivery"]): string | null {
  const delivered = d.state === "delivered";
  if (delivered && typeof d.transitHours === "number") return `${d.transitHours} h in transit`;
  if (typeof d.daysInTransit === "number") {
    const days = `${d.daysInTransit} ${d.daysInTransit === 1 ? "day" : "days"}`;
    return delivered ? `${days} in transit` : `${days} with the carrier`;
  }
  return null;
}
