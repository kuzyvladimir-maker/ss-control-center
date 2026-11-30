"use client";

/**
 * Customer Hub dashboard — the first thing the hub opens on.
 *
 * Money first (promises, offers and order value), then volume and speed against the period
 * before, then the three "work on mistakes" blocks. One screen on a desktop;
 * the lists scroll inside their own blocks. Every figure opens what it
 * counts: `onOpenHistory(filter)` for a list of messages, `onOpenCase(id)`
 * for a single case, `onOpenQueue(filter)` for the buyers waiting now. The
 * component never navigates by itself.
 *
 * Mount: <HubDashboard period={30} store="1" onOpenHistory={…} onOpenCase={…} />
 * It reads GET /api/customer-hub/dashboard once per period / store, and again
 * only when the page's own "Refresh view" fires — never on a timer.
 */
import { useEffect, useState } from "react";
import type { HubDashboardData } from "@/lib/customer-hub/hub-dashboard";
import type { HubHistoryFilter } from "@/lib/customer-hub/hub-history";
import { KpiStrip, type QueueNow } from "./KpiStrip";
import { MoneyBlock } from "./MoneyBlock";
import { PatternsBlock, ProductsBlock, TypesBlock } from "./MistakeBlocks";
import { TrendChart } from "./TrendChart";
import { BlockLabel, Panel } from "./parts";
import { rangeLabel } from "./format";

export type { HubHistoryFilter } from "@/lib/customer-hub/hub-history";

export interface HubDashboardProps {
  /** 7, 30 or 90 days; anything else is shown as 30. */
  period: number;
  /** "all" or a store index. */
  store: string;
  onOpenHistory: (filter: HubHistoryFilter) => void;
  onOpenCase: (messageId: string) => void;
  /**
   * The live queue numbers the page already has (mail-checked: `responseNeeded`
   * and `overSla` of /api/customer-hub/stats). When given, "Waiting now" shows
   * them, so it never differs from the queue tab; a null inside means the queue
   * is not verified at the moment. Without the prop the hub's own count is shown.
   */
  queue?: QueueNow | null;
  /** Opens the queue tab from "Waiting now". Without it the tile opens the History. */
  onOpenQueue?: (filter: "all" | "overdue") => void;
}

export function dashboardHasActivity(data: HubDashboardData): boolean {
  return data.volume.messages > 0 || data.money.hasEvents;
}

export default function HubDashboard({ period, store, onOpenHistory, onOpenCase, queue = null, onOpenQueue }: HubDashboardProps) {
  const key = `${period}|${store}`;
  const [loaded, setLoaded] = useState<{ key: string; data: HubDashboardData } | null>(null);
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const refresh = () => setTick((t) => t + 1);
    window.addEventListener("cs-mail-refresh", refresh);
    return () => window.removeEventListener("cs-mail-refresh", refresh);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ period: String(period), store });
    fetch(`/api/customer-hub/dashboard?${params.toString()}`, { cache: "no-store", signal: controller.signal })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
        return body as HubDashboardData;
      })
      .then((data) => {
        setLoaded({ key, data });
        setFailed(null);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setFailed({ key, message: e instanceof Error ? e.message : "Dashboard unavailable" });
      });
    return () => controller.abort();
  }, [key, period, store, tick]);

  const error = failed?.key === key ? failed.message : null;
  if (!loaded) {
    return error ? (
      <p role="alert" className="rounded-xl border border-danger/30 bg-danger-tint px-5 py-4 text-[14px] text-destructive">
        Dashboard unavailable: {error}
      </p>
    ) : (
      <div aria-busy className="rounded-[14px] bg-green px-6 py-5 text-[13.5px] text-green-cream/70 xl:h-[202px]">
        Loading the dashboard…
      </div>
    );
  }

  const { data } = loaded;
  // While another period loads, the previous one stays in place, dimmed — no jump.
  const stale = loaded.key !== key;
  const weekly = data.series.length > 0 && data.series[0].from !== data.series[0].to;

  return (
    <div className={stale ? "space-y-3 opacity-55 transition-opacity" : "space-y-3 transition-opacity"} aria-busy={stale}>
      {error && (
        <p role="alert" className="rounded-lg border border-danger/30 bg-danger-tint px-4 py-2 text-[13px] text-destructive">
          Could not refresh the dashboard: {error}. The figures below are the last ones loaded.
        </p>
      )}
      {data.truncated && (
        <p role="alert" className="rounded-lg border border-warn/30 bg-warn-tint px-4 py-2 text-[13px] text-warn-strong">
          The read limit was reached. The figures below may be incomplete.
        </p>
      )}

      {!dashboardHasActivity(data) ? (
        <Panel className="px-5 py-8 text-center">
          <p className="text-[15px] font-semibold text-ink">No buyer messages on record for {rangeLabel(data.period.from, data.period.to)}.</p>
          <p className="mt-1 text-[13px] text-ink-3">Nothing to count for this period — choose a longer one.</p>
        </Panel>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.62fr)_minmax(0,1fr)]">
            <MoneyBlock data={data} onOpenHistory={onOpenHistory} onOpenCase={onOpenCase} />
            <Panel label="Buyer messages over the period" className="flex min-w-0 flex-col px-4 pb-3 pt-3.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <BlockLabel>Messages per {weekly ? "week" : "day"}</BlockLabel>
                <div className="flex items-center gap-3 text-[11.5px] text-ink-3">
                  <span className="inline-flex items-center gap-1.5">
                    <i aria-hidden className="size-2 rounded-[2px] bg-green-mid" />
                    about a problem
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <i aria-hidden className="size-2 rounded-[2px] bg-silver" />
                    other
                  </span>
                </div>
              </div>
              <div className="mt-3 min-h-0 flex-1">
                <TrendChart series={data.series} firstDay={data.coverage.firstDay} onOpen={(b) => onOpenHistory({ from: b.from, to: b.to })} />
              </div>
            </Panel>
          </div>

          <KpiStrip data={data} queue={queue} onOpenHistory={onOpenHistory} onOpenQueue={onOpenQueue} />

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 xl:grid-cols-3">
            <TypesBlock data={data} onOpen={onOpenHistory} />
            <ProductsBlock data={data} onOpen={onOpenHistory} />
            <PatternsBlock data={data} onOpen={onOpenHistory} />
          </div>
        </>
      )}
    </div>
  );
}
