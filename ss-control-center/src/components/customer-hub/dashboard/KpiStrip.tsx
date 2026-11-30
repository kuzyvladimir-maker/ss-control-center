"use client";

/**
 * Volume and speed in one band: how much came in, how many of those were
 * about a problem, how fast we answered, who waits now. Each cell opens what
 * it counts. Arrows compare with the period before.
 */
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { HubDashboardData } from "@/lib/customer-hub/hub-dashboard";
import type { HubHistoryFilter } from "@/lib/customer-hub/hub-history";
import { Delta } from "./parts";
import { hoursLabel, percent, rangeLabel } from "./format";

function Cell({ label, value, unit, foot, onClick, title, className }: { label: string; value: ReactNode; unit?: string; foot: ReactNode; onClick?: () => void; title?: string; className?: string }) {
  const body = (
    <>
      <span className="block text-[12px] leading-tight text-ink-2">{label}</span>
      <span className="mt-1.5 flex items-baseline gap-1">
        <span className="text-[28px] font-semibold leading-none tracking-[-0.025em] text-ink">{value}</span>
        {unit && <span className="text-[14px] font-medium text-ink-2">{unit}</span>}
      </span>
      <span className="mt-2 flex min-h-[16px] w-full flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-tight text-ink-3">{foot}</span>
    </>
  );
  const cls = cn("relative flex min-w-0 flex-col items-start justify-start bg-surface px-4 pb-3 pt-2.5 text-left", className);
  return onClick ? (
    <button type="button" onClick={onClick} title={title} className={cn(cls, "transition-colors hover:bg-surface-tint focus:outline-none focus-visible:bg-surface-tint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-green-soft2")}>
      {body}
    </button>
  ) : (
    <div title={title} className={cls}>
      {body}
    </div>
  );
}

export interface QueueNow {
  waiting: number | null;
  overdue: number | null;
}

export function KpiStrip({
  data,
  queue,
  onOpenHistory,
  onOpenQueue,
}: {
  data: HubDashboardData;
  /** Live queue numbers from the page; null = the hub's own count from the data. */
  queue: QueueNow | null;
  onOpenHistory: (filter: HubHistoryFilter) => void;
  onOpenQueue?: (filter: "all" | "overdue") => void;
}) {
  const { volume, speed, period } = data;
  const range = { from: period.from, to: period.to };
  const against = `Arrows compare with ${rangeLabel(period.prevFrom, period.prevTo)}`;
  const count = (n: number) => String(Math.round(n));
  const waiting = queue ? queue.waiting : data.queue.waiting;
  const overdue = queue ? queue.overdue : data.queue.overdue;
  const reply = speed.medianReplyHours === null ? null : hoursLabel(speed.medianReplyHours, true).split(" ");
  const share = speed.share24h ?? 0;
  const known = speed.replies - speed.unknownTiming;
  const unknown = speed.unknownTiming > 0 ? `${speed.unknownTiming} with unknown timing` : null;
  const meter = share >= 0.9 ? { fill: "bg-green-mid", track: "bg-green-soft2/70" } : share >= 0.7 ? { fill: "bg-warn", track: "bg-warn-tint" } : { fill: "bg-danger", track: "bg-danger-tint" };

  return (
    <section aria-label="Volume and speed" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-rule bg-rule md:grid-cols-3 xl:grid-cols-5">
      <Cell
        label="Buyer messages"
        value={volume.messages}
        title={against}
        onClick={() => onOpenHistory(range)}
        foot={
          <>
            <Delta value={volume.messages} previous={volume.prevMessages} format={count} />
            <span>
              from {volume.cases} order{volume.cases === 1 ? "" : "s"}
            </span>
          </>
        }
      />
      <Cell
        label="Orders with a complaint"
        value={volume.complaints}
        title={against}
        onClick={() => onOpenHistory({ ...range, type: "problem" })}
        foot={
          <>
            <Delta value={volume.complaints} previous={volume.prevComplaints} format={count} direction="up-bad" />
            {volume.cases > 0 && <span>{percent(volume.complaints / volume.cases)} of orders that wrote</span>}
          </>
        }
      />
      {/* The median uses replies with a measured wait. */}
      {reply ? (
        <Cell
          label="Median time to reply"
          value={reply[0]}
          unit={reply[1]}
          title={against}
          onClick={() => onOpenHistory({ ...range, messageIds: speed.timedReplyMessageIds, focusLabel: "Replies with a known wait" })}
          foot={
            <>
              {speed.prevMedianReplyHours !== null && <Delta value={speed.medianReplyHours as number} previous={speed.prevMedianReplyHours} format={hoursLabel} direction="up-bad" />}
              <span>
                {known} timed repl{known === 1 ? "y" : "ies"}
              </span>
              {unknown && <span>{unknown}</span>}
            </>
          }
        />
      ) : (
        <Cell label="Median time to reply" value={<span className="text-ink-4">—</span>} foot={unknown ?? "no reply on record yet"} />
      )}
      {speed.share24h !== null ? (
        <Cell
          label="Answered within 24 h"
          value={Math.round(speed.share24h * 100)}
          unit="%"
          title={`${against}. Replies with known timing and overdue open orders. Amazon expects a reply within 24 hours.`}
          onClick={() => onOpenHistory({ ...range, messageIds: speed.dueMessageIds, focusLabel: "Timed replies and overdue open orders" })}
          foot={
            <>
              {speed.prevShare24h !== null && <Delta value={speed.share24h * 100} previous={speed.prevShare24h * 100} format={(v) => `${Math.round(v)} pts`} direction="up-good" />}
              <span>
                {speed.within24h} of {speed.due}
              </span>
              {/* A meter along the cell's foot; the track is a lighter step of the fill's own colour. */}
              <span aria-hidden className={cn("absolute inset-x-0 bottom-0 h-[3px]", meter.track)}>
                <span className={cn("block h-full", meter.fill)} style={{ width: `${Math.max(2, speed.share24h * 100)}%` }} />
              </span>
            </>
          }
        />
      ) : (
        <Cell label="Answered within 24 h" value={<span className="text-ink-4">—</span>} foot="nothing was due yet" />
      )}
      <Cell
        className="col-span-2 xl:col-span-1"
        label="Waiting now"
        value={waiting === null ? <span className="text-ink-4">—</span> : waiting}
        onClick={onOpenQueue ? () => onOpenQueue(overdue ? "overdue" : "all") : () => onOpenHistory({ state: "waiting" })}
        foot={
          waiting === null ? (
            "queue not verified right now"
          ) : overdue ? (
            <span className="inline-flex items-center rounded bg-danger-tint px-1.5 py-px font-semibold text-destructive">{overdue} past 24 h</span>
          ) : waiting ? (
            "all inside 24 h"
          ) : (
            "nobody is waiting"
          )
        }
      />
    </section>
  );
}
