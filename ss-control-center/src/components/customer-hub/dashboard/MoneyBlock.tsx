"use client";

/**
 * The first thing on the dashboard: what the period cost and what was kept.
 * Left — lost, with what it is made of; right — saved. Every amount opens
 * the cases behind it.
 */
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import type { MoneyDecision } from "@/lib/customer-hub/complaint-types";
import type { HubDashboardData, MoneyPart, MoneySide } from "@/lib/customer-hub/hub-dashboard";
import type { HubHistoryFilter } from "@/lib/customer-hub/hub-history";
import { dayLabelYear, dollars, rangeLabel } from "./format";

/** One hue, stepped: the parts of the total from the largest claim on the eye down. */
const SHADE = ["bg-green-cream", "bg-green-cream/70", "bg-green-cream/45", "bg-green-cream/30", "bg-green-cream/20"];
const DECISIONS: string[] = ["full_refund", "partial_refund", "replacement", "declined", "amazon"];

function HeroLabel({ children }: { children: React.ReactNode }) {
  return <h3 className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-green-cream/70">{children}</h3>;
}

/** The change against the period before. `short` leaves the dates to the tooltip. */
function Change({ side, betterWhenUp, against, short }: { side: MoneySide; betterWhenUp: boolean; against: string; short?: boolean }) {
  if (side.previous === null) return null;
  const diff = side.total - side.previous;
  if (Math.abs(diff) < 0.5) return <span className="inline-flex h-6 items-center rounded-md bg-green-cream/12 px-2 text-[12px] text-green-cream/85">{short ? "no change" : `same as ${against}`}</span>;
  const up = diff > 0;
  const good = up === betterWhenUp;
  const Icon = up ? ArrowUp : ArrowDown;
  return (
    <span title={`${dollars(side.previous)} in ${against}`} className={cn("inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] font-semibold tabular", good ? "bg-green-soft text-green-ink" : "bg-danger-tint text-destructive")}>
      <Icon size={12} strokeWidth={2.75} aria-hidden />
      <span className="sr-only">{up ? "up" : "down"}</span>
      {dollars(Math.abs(diff))}
      <span className={cn("font-normal opacity-80", short && "sr-only")}>vs {against}</span>
    </span>
  );
}

const orders = (n: number, unit = "order") => `${n} ${unit}${n === 1 ? "" : "s"}`;

export function MoneyBlock({
  data,
  onOpenHistory,
  onOpenCase,
}: {
  data: HubDashboardData;
  onOpenHistory: (filter: HubHistoryFilter) => void;
  onOpenCase: (messageId: string) => void;
}) {
  const { money, period } = data;
  const against = rangeLabel(period.prevFrom, period.prevTo);
  // One order behind an amount → straight to that case; more → the list of them.
  const open = (part: MoneyPart) => {
    if (!DECISIONS.includes(part.key)) return undefined;
    return () => (part.messageIds.length === 1 ? onOpenCase(part.messageIds[0]) : onOpenHistory({ from: period.from, to: period.to, decision: part.key as MoneyDecision }));
  };
  const lostNotes = [
    money.claims.inPeriod === 0 ? `A-to-z claims and chargebacks are not in it: ${money.claims.lastRecordDay ? `no record since ${dayLabelYear(money.claims.lastRecordDay)}` : "none on record"}.` : null,
    money.lost.unpriced > 0 ? `${money.lost.unpriced} more without an amount on record.` : null,
  ].filter(Boolean);
  const formula = `A refund counts as the order total, a partial refund as 30% of it, a replacement as ${money.config.cogsPercent}% of the order plus a ${dollars(money.config.replacementLabelCost)} label. An estimate from the replies sent, not a payment ledger.`;

  return (
    <section aria-label="Money lost and saved" className="min-w-0 overflow-hidden rounded-[14px] bg-green text-green-cream">
      <div className="grid h-full md:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        {/* Lost */}
        <div className="flex min-w-0 flex-col px-5 pb-3.5 pt-4 sm:px-6">
          <HeroLabel>
            Promised or offered <span className="text-green-cream/45">· estimate · {rangeLabel(period.from, period.to)}</span>
          </HeroLabel>
          <div className="mt-2 flex flex-wrap items-end gap-x-3.5 gap-y-2">
            <span className="text-[56px] font-semibold leading-[0.9] tracking-[-0.035em]" title={formula}>
              {dollars(money.lost.total)}
            </span>
            <span className="pb-0.5">
              <Change side={money.lost} betterWhenUp={false} against={against} />
            </span>
          </div>

          {money.lost.parts.length > 0 ? (
            <>
              <div className="mt-3 flex h-2 gap-[2px] overflow-hidden rounded-full" aria-hidden>
                {money.lost.parts.map((p, i) => (
                  <span key={p.key} className={cn("h-full min-w-[6px]", SHADE[i] ?? SHADE[SHADE.length - 1])} style={{ flexGrow: p.amount, flexBasis: 0 }} />
                ))}
              </div>
              <ul className="-mx-2 mt-1 flex flex-wrap gap-x-1 gap-y-0.5">
                {money.lost.parts.map((p, i) => {
                  const go = open(p);
                  const body = (
                    <>
                      <span className="flex items-center gap-1.5 text-[12px] text-green-cream/75">
                        <i className={cn("size-2 shrink-0 rounded-[2px]", SHADE[i] ?? SHADE[SHADE.length - 1])} aria-hidden />
                        {p.label}
                      </span>
                      <span className="mt-0.5 flex items-baseline gap-1.5">
                        <span className="tabular text-[17px] font-semibold leading-tight">{dollars(p.amount)}</span>
                        <span className="text-[12px] text-green-cream/60">{orders(p.count, go ? "order" : "claim")}</span>
                      </span>
                    </>
                  );
                  return (
                    <li key={p.key} className="min-w-[100px] flex-1">
                      {go ? (
                        <button type="button" onClick={go} className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-green-cream/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-green-cream/60">
                          {body}
                        </button>
                      ) : (
                        <div className="px-2 py-1.5">{body}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : (
            <p className="mt-4 text-[13.5px] text-green-cream/80">No refund or replacement was promised in this period.</p>
          )}
          {lostNotes.length > 0 && <p className="mt-auto pt-1 text-[11.5px] leading-snug text-green-cream/55">{lostNotes.join(" ")}</p>}
        </div>

        {/* Saved */}
        <div className="flex min-w-0 flex-col border-t border-green-cream/15 px-5 pb-3.5 pt-4 sm:px-6 md:border-l md:border-t-0">
          <HeroLabel>Not paid · order value</HeroLabel>
          <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-2">
            <span className="text-[38px] font-semibold leading-[0.9] tracking-[-0.03em]">{dollars(money.saved.total)}</span>
            <span className="pb-px">
              <Change side={money.saved} betterWhenUp against={against} short />
            </span>
          </div>
          <p className="mt-1.5 text-[12.5px] text-green-cream/65">Orders answered without a payout — their value, not a proven saving</p>
          {money.saved.parts.length > 0 ? (
            <ul className="mt-2 border-t border-green-cream/15 pt-1 [&>li]:-mx-2">
              {money.saved.parts.map((p) => {
                const go = open(p);
                const body = (
                  <>
                    <span className="min-w-0 truncate text-[13px] text-green-cream/85">
                      {p.label} <span className="text-green-cream/55">· {p.count}</span>
                    </span>
                    <span className="tabular text-[14.5px] font-semibold">{dollars(p.amount)}</span>
                  </>
                );
                return (
                  <li key={p.key}>
                    {go ? (
                      <button type="button" onClick={go} className="flex w-full items-baseline justify-between gap-3 rounded-md px-2 py-1 text-left hover:bg-green-cream/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-green-cream/60">
                        {body}
                      </button>
                    ) : (
                      <div className="flex items-baseline justify-between gap-3 px-2 py-1">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2.5 border-t border-green-cream/15 pt-2.5 text-[12.5px] text-green-cream/65">No refund was declined or passed to Amazon in this period.</p>
          )}
          {money.saved.unpriced > 0 && <p className="mt-auto pt-2 text-[11.5px] text-green-cream/55">{money.saved.unpriced} more without an amount on record.</p>}
        </div>
      </div>
    </section>
  );
}
