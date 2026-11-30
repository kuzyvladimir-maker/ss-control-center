"use client";

/**
 * Sent promises and offers, recorded claim losses, and the value of orders
 * for which a refund was declined or passed to Amazon.
 */
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import type { HubDashboardData, MoneyMessages, MoneySide } from "@/lib/customer-hub/hub-dashboard";
import type { HistoryDecision, HubHistoryFilter } from "@/lib/customer-hub/hub-history";
import { dayLabelYear, dollars, dollarsExact, rangeLabel } from "./format";

/** Matching colours for the promise bar and the amounts beneath it. */
const SHADE = ["bg-green-cream", "bg-green-cream/70", "bg-green-cream/45", "bg-green-cream/30", "bg-green-cream/20"];

function HeroLabel({ children }: { children: React.ReactNode }) {
  return <h3 className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-green-cream/70">{children}</h3>;
}

/** The change against the period before. */
function Change({ side, against }: { side: MoneySide & { previous: number | null }; against: string }) {
  if (side.total === null || side.unpriced || side.previous === null) return null;
  const diff = side.total - side.previous;
  if (Math.abs(diff) < 0.5) return <span className="inline-flex h-6 items-center rounded-md bg-green-cream/12 px-2 text-[12px] text-green-cream/85">{`same as ${against}`}</span>;
  const up = diff > 0;
  const good = !up;
  const Icon = up ? ArrowUp : ArrowDown;
  return (
    <span title={`${dollars(side.previous)} in ${against}`} className={cn("inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] font-semibold tabular", good ? "bg-green-soft text-green-ink" : "bg-danger-tint text-destructive")}>
      <Icon size={12} strokeWidth={2.75} aria-hidden />
      <span className="sr-only">{up ? "up" : "down"}</span>
      {dollars(Math.abs(diff))}
      <span className="font-normal opacity-80 max-[1399px]:sr-only">vs {against}</span>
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
  const { promised, offered, declined, claimLosses } = money;
  const open = ({ messageFrom, messageTo, messageIds }: MoneyMessages, decision: HistoryDecision, focusLabel: string) => {
    if (!messageFrom || !messageTo) return undefined;
    return () => messageIds.length === 1 ? onOpenCase(messageIds[0]) : onOpenHistory({
      from: messageFrom, to: messageTo, messageIds, focusLabel, decision,
    });
  };
  const formula = `A refund counts as the order total, a partial refund as 30% of it, a replacement as ${money.config.cogsPercent}% of the order plus a ${dollars(money.config.replacementLabelCost)} label. Estimate from replies sent, not a payment ledger.`;
  const parts = [...promised.parts, ...claimLosses];
  const pricedPromises = promised.parts.filter((part) => part.amount !== null && part.amount > 0);
  const notes = [
    promised.unpriced ? `${promised.unpriced} promised ${promised.unpriced === 1 ? "amount" : "amounts"} unknown.` : null,
    money.claims.byRecordDate ? `${money.claims.byRecordDate} claim ${money.claims.byRecordDate === 1 ? "loss" : "losses"} counted by record date.` : null,
    !claimLosses.length && money.claims.lastRecordDay ? `Last claim record ${dayLabelYear(money.claims.lastRecordDay)}.` : null,
  ].filter(Boolean);
  const amountLabel = (amount: number | null) => amount === null ? "Amount unknown" : dollarsExact(amount);
  const offerRange = offered.low === null || offered.high === null ? null : `${dollarsExact(offered.low)}–${dollarsExact(offered.high)}`;

  return (
    <section aria-label="Money from customer service decisions and claims" className="min-w-0 overflow-hidden rounded-[14px] bg-green text-green-cream">
      <div className="grid h-full md:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col px-5 pb-3.5 pt-4 sm:px-6">
          <HeroLabel>
            Promised to buyers <span className="text-green-cream/45">· estimate · {rangeLabel(period.from, period.to)}</span>
          </HeroLabel>
          <div className="mt-2 flex flex-wrap items-end gap-x-3.5 gap-y-2">
            <span className={cn("font-semibold leading-[0.9] tracking-[-0.035em]", promised.total === null ? "text-[28px]" : "text-[48px] sm:text-[56px]")} title={formula}>
              {/* An estimate is not shown to the cent; the parts below keep their exact figures. */}
              {promised.total === null ? "Amount unknown" : dollars(promised.total)}
            </span>
            <span className="pb-0.5">
              <Change side={promised} against={against} />
            </span>
          </div>

          {pricedPromises.length > 0 && (
            <div className="mt-3 flex h-2 gap-[2px] overflow-hidden rounded-full" aria-hidden>
              {pricedPromises.map((p) => (
                <span key={p.key} className={cn("h-full min-w-[6px]", SHADE[parts.indexOf(p)])} style={{ flexGrow: p.amount ?? 0, flexBasis: 0 }} />
              ))}
            </div>
          )}
          {parts.length > 0 && (
            <ul className="-mx-2 mt-1 flex flex-wrap gap-x-1 gap-y-0.5">
              {parts.map((p, i) => {
                const go = p.key === "chargeback_lost" || p.key === "atoz_lost" ? undefined : open(p, p.key, p.label);
                const body = (
                  <>
                    <span className="flex items-center gap-1.5 text-[12px] text-green-cream/75">
                      <i className={cn("size-2 shrink-0 rounded-[2px]", SHADE[i] ?? SHADE[SHADE.length - 1])} aria-hidden />
                      {p.label}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5">
                      <span className="tabular text-[17px] font-semibold leading-tight">{amountLabel(p.amount)}</span>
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
          )}
          {offered.count > 0 && (
            <button type="button" onClick={open(offered, "offer", "Offers awaiting a choice")} className="mt-1 self-start rounded text-left text-[12px] leading-snug text-green-cream/85 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-green-cream/60">
              Offered, waiting for the buyer&apos;s choice · {orders(offered.count)} · <span className="whitespace-nowrap">{offerRange ?? "amount unknown"}</span>
              {offerRange && offered.unpriced > 0 && ` · ${offered.unpriced} without a known range`}
            </button>
          )}
          <p className="mt-auto pt-1 text-[11.5px] leading-snug text-green-cream/55" title={formula}>
            Estimate from replies sent, not a payment ledger. {notes.join(" ")}
          </p>
        </div>

        <div className="flex min-w-0 flex-col border-t border-green-cream/15 px-5 pb-3.5 pt-4 sm:px-6 md:border-l md:border-t-0">
          <HeroLabel>Declined or passed to Amazon</HeroLabel>
          <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-[38px] font-semibold leading-[0.9] tracking-[-0.03em]">{declined.count}</span>
            <span className="text-[14px] text-green-cream/75">{declined.count === 1 ? "order" : "orders"}</span>
          </div>
          <p className="mt-1.5 text-[12.5px] text-green-cream/75">
            Order value {declined.total === null ? "unknown" : dollarsExact(declined.total)} — not a proven saving
          </p>
          {declined.parts.length > 0 && (
            <ul className="mt-2 border-t border-green-cream/15 pt-1 [&>li]:-mx-2">
              {declined.parts.map((p) => {
                const go = p.key === "chargeback_lost" || p.key === "atoz_lost" ? undefined : open(p, p.key, p.label);
                const body = (
                  <>
                    <span className="min-w-0 text-[13px] text-green-cream/85">
                      {p.label} <span className="whitespace-nowrap text-green-cream/55">· {p.count}</span>
                    </span>
                    <span className="tabular text-[14.5px] font-semibold">{amountLabel(p.amount)}</span>
                  </>
                );
                return (
                  <li key={p.key}>
                    {go ? (
                      <button type="button" onClick={go} className="flex w-full flex-wrap items-baseline justify-between gap-x-3 rounded-md px-2 py-1 text-left hover:bg-green-cream/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-green-cream/60">
                        {body}
                      </button>
                    ) : (
                      <div className="flex items-baseline justify-between gap-3 px-2 py-1">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {declined.unpriced > 0 && <p className="mt-auto pt-2 text-[11.5px] text-green-cream/55">{orders(declined.unpriced)} without a value on record.</p>}
        </div>
      </div>
    </section>
  );
}
