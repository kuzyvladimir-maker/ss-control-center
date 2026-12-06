"use client";

import { useDashboardRead } from "@/lib/dashboard/use-dashboard-read";
import Link from "next/link";
import { TrendingUp, TrendingDown, Minus } from "lucide-react";
import { useStoreFilter } from "@/lib/store-filter/StoreFilterContext";
import { ChannelMark, channelLabel } from "@/lib/channel-brands";
import { cn } from "@/lib/utils";

interface Comparison {
  vs: string;
  baseline: number;
  percent: number | null;
}

interface Period {
  value: number;
  comparison: Comparison | null;
  count?: number;
}

interface ForecastPeriod extends Period {
  meta?: {
    daysPassed: number;
    daysInMonth: number;
    method: string;
    reason?: string;
  };
}

interface BreakdownPeriods {
  today: Period;
  yesterday: Period;
  mtd: Period;
  lastMonth: Period;
  forecast: ForecastPeriod;
}

interface SalesResponse {
  today: Period;
  yesterday: Period;
  mtd: Period;
  lastMonth: Period;
  forecast: ForecastPeriod;
  /** Same period shapes, computed per-source so each card can show
   *  Amazon vs Walmart at a glance (the dashboard's "where's the
   *  money coming from today" question). null when that source had
   *  no orders in the lookback window. */
  breakdown?: {
    "still-frozen"?: BreakdownPeriods | null;
    tiktok?: BreakdownPeriods | null;
    amazon: BreakdownPeriods | null;
    walmart: BreakdownPeriods | null;
  };
  meta: {
    tz: string;
    asOf: string;
    storeIdsApplied: string[];
    partialLastMonth?: boolean;
    unavailableChannels?: string[];
  };
}

/**
 * Five-period sales summary row on the Dashboard. Subscribes to the global
 * store filter so toggles in the sidebar refetch live. Hidden entirely when
 * the user has unselected every store (the parent shows an EmptyState then).
 */
export function SalesCardsRow({
  refreshKey = 0,
  now,
  sparks = null,
}: {
  now: number;
  /** Bumped by the Dashboard when its on-load orders sync lands → refetch. */
  refreshKey?: number;
  /** Sparkline series from /api/dashboard/charts (null = not loaded). */
  sparks?: { daily14: number[]; mtd: number[]; months: number[] } | null;
}) {
  const {
    selectedStoreIds,
    selectedStores,
    isLoading: storeLoading,
    toQueryString,
    allStores,
  } = useStoreFilter();
  const enabled = storeLoading || selectedStoreIds.length > 0;
  const query = toQueryString();
  const qs = query ? `?${query}` : "";
  const { data, error } = useDashboardRead<SalesResponse>(
    enabled ? `/api/dashboard/sales${qs}` : null, { refresh: refreshKey },
  );

  // Hide entirely when the user has unselected everything — Dashboard
  // already shows an empty-state panel in that branch.
  if (
    !storeLoading &&
    allStores.length > 0 &&
    selectedStoreIds.length === 0
  ) {
    return null;
  }

  // Error first: a failed first load leaves `data` null, and checking the
  // skeleton first made it pulse forever instead of showing the error.
  if (error && !data) {
    return (
      <div className="rounded-md border border-rule bg-surface-tint px-4 py-3 text-[12px] text-ink-3">
        Failed to load sales summary: {error}
      </div>
    );
  }

  if (!data) return <SalesCardsSkeleton />;

  // Each sales card is a Link to /analytics scoped to that period. The
  // analytics page reads `?period=` to scope its tables and charts to
  // the same window the dashboard card summarised — letting the operator
  // drill from a headline number into the underlying orders.
  const channels = [...new Set(selectedStores.map(s => s.channel === "Shopify" ? s.id : s.channel.toLowerCase()))];
  const ownChannels = channels.filter(key => key !== "nan-health");
  const unavailable = new Set(data.meta.unavailableChannels ?? []);
  const tiktokUnavailable = unavailable.has("tiktok");
  const tiktokOnlyUnavailable = tiktokUnavailable && ownChannels.length === 1 && ownChannels[0] === "tiktok";
  function detail(period: string, keys = ownChannels) {
    const params = new URLSearchParams({ period, channels: keys.join(","), storeIds: selectedStoreIds.join(",") });
    return `/analytics?${params}`;
  }
  return (
    <>
      <section aria-label="Sales channels">
        <h2 className="mb-2 text-sm font-semibold text-ink">Sales channels</h2>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {channels.map(key => {
            const period = data.breakdown?.[key as keyof NonNullable<SalesResponse["breakdown"]>]?.lastMonth;
            const fulfilment = key === "nan-health";
            const channelUnavailable = unavailable.has(key);
            return (
              <Link key={key} href={detail("lastMonth", [key])}
                className="flex min-w-0 items-center gap-3 rounded-lg border border-rule bg-surface px-4 py-3 hover:border-silver-line">
                <ChannelMark channel={key} />
                <span className="min-w-0">
                  <span className="block font-semibold text-ink">{channelLabel(key)}</span>
                  <span className="block text-xs text-ink-3">{fulfilment ? "Client fulfilment · view orders" :
                    channelUnavailable ? "Sales temporarily unavailable" :
                    `${formatMoney(period?.value ?? 0)} · ${period?.count ?? 0} orders · last month${key === "still-frozen" && data.meta.partialLastMonth ? " (partial)" : ""}`}</span>
                </span>
              </Link>
            );
          })}
        </div>
      </section>
      {ownChannels.length > 0 && tiktokOnlyUnavailable && (
        <div role="status" className="rounded-md border border-rule bg-surface-tint px-4 py-3 text-[12px] text-ink-3">
          TikTok Shop sales are temporarily unavailable. Refresh to retry.
        </div>
      )}
      {ownChannels.length > 0 && !tiktokOnlyUnavailable && <>
      <p className="text-xs text-ink-3">
        Gross order totals in USD, including shipping, before refunds. Cancelled and unpaid orders excluded. Dates in New York time.
        {tiktokUnavailable ? " TikTok Shop sales are temporarily unavailable — combined totals and comparisons are partial." : ""}
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <SalesCard
          title="Sales today"
          href={detail("today")}
          value={data.today.value}
          count={data.today.count}
          breakdown={data.breakdown} period="today"
          comparison={data.today.comparison}
          comparisonLabel="vs yesterday same time"
          sparkline={sparks?.daily14}
          sparklineTitle="Daily sales, last 14 full days"
        />
        <SalesCard
          title="Sales yesterday"
          href={detail("yesterday")}
          value={data.yesterday.value}
          count={data.yesterday.count}
          breakdown={data.breakdown} period="yesterday"
          comparison={data.yesterday.comparison}
          comparisonLabel="vs last week"
        />
        <SalesCard
          title="Month to date"
          href={detail("mtd")}
          value={data.mtd.value}
          count={data.mtd.count}
          breakdown={data.breakdown} period="mtd"
          comparison={data.meta.partialLastMonth ? null : data.mtd.comparison}
          comparisonLabel="vs last mo. same period"
          sparkline={sparks?.mtd}
          sparklineTitle="Running total this month"
        />
        <SalesCard
          title={data.meta.partialLastMonth ? "Last month (partial)" : "Last month"}
          href={detail("lastMonth")}
          value={data.lastMonth.value}
          count={data.lastMonth.count}
          breakdown={data.breakdown} period="lastMonth"
          comparison={null}
        />
        <SalesCard
          title="Forecast"
          href={detail("forecast")}
          value={data.forecast.value}
          comparison={data.meta.partialLastMonth ? null : data.forecast.comparison}
          comparisonLabel="vs last month"
          forecastReason={data.forecast.meta?.reason}
          isForecast
          sparkline={sparks?.months}
          sparklineTitle="Monthly sales, last 5 full months"
          sparkBars
        />
      </div>
      </>}
      {(error || now - Date.parse(data.meta.asOf) > 60_000) && (
        <p className="mt-1 text-[11px] text-ink-3">{error ? "Sales update unavailable · as of" : "Sales as of"} {new Date(data.meta.asOf).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} ET</p>
      )}
    </>
  );
}

function SalesCard({
  title,
  value,
  count,
  breakdown,
  period,
  comparison,
  comparisonLabel,
  forecastReason,
  isForecast,
  href,
  sparkline,
  sparklineTitle,
  sparkBars,
}: {
  sparkline?: number[];
  sparklineTitle?: string;
  /** Render as mini bars (discrete periods) instead of a line. */
  sparkBars?: boolean;
  title: string;
  value: number | null;
  /** Total non-cancelled order count for this period (combined channels). */
  count?: number;
  breakdown?: SalesResponse["breakdown"];
  period?: "today" | "yesterday" | "mtd" | "lastMonth";
  comparison: Comparison | null;
  comparisonLabel?: string;
  forecastReason?: string;
  isForecast?: boolean;
  /** Drilldown destination — clicking the card navigates here. Without
   *  it the card renders as a plain div. */
  href?: string;
}) {
  const formatted = value === null ? "—" : formatMoney(value);
  const percent = comparison?.percent ?? null;

  // Salutem rule: down → amber, never red. Up → green. None → neutral grey.
  const direction =
    percent === null ? "neutral" : percent >= 0 ? "up" : "down";
  const TrendIcon =
    direction === "up"
      ? TrendingUp
      : direction === "down"
        ? TrendingDown
        : Minus;

  const Wrapper = href ? Link : "div";
  const wrapperProps: Record<string, unknown> = href ? { href } : {};

  return (
    <Wrapper
      {...(wrapperProps as { href: string })}
      className={cn(
        "block rounded-lg border border-rule bg-surface p-4 transition-colors",
        isForecast && "bg-surface-tint",
        href &&
          "cursor-pointer hover:border-green-mid/40 hover:bg-bg-elev/40"
      )}
    >
      <div className="text-[10.5px] font-mono uppercase tracking-[0.14em] text-ink-3">
        {title}
      </div>
      <div className="mt-2 flex items-baseline justify-between gap-2">
        <div className="text-[24px] font-semibold leading-none text-ink tabular">
          {formatted}
        </div>
        {typeof count === "number" && count > 0 && (
          <div className="text-[11.5px] tabular text-ink-3">
            <span className="font-medium text-ink-2">{count}</span> order{count === 1 ? "" : "s"}
          </div>
        )}
      </div>
      {period && breakdown && (
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] tabular text-ink-3">
          {Object.entries(breakdown).map(([key, periods]) => {
            const metric = periods?.[period];
            return metric && (metric.count ?? 0) > 0 && (
              <span key={key} title={channelLabel(key)} className="inline-flex items-center gap-1">
                <ChannelMark channel={key} /> {formatMoney(metric.value)} ({metric.count})
              </span>
            );
          })}
        </div>
      )}
      {comparison && percent !== null && (
        <div className="mt-2 flex items-baseline gap-1 text-[11.5px]">
          <TrendIcon
            size={12}
            className={cn(
              "self-center",
              direction === "up" && "text-green",
              direction === "down" && "text-warn-strong",
              direction === "neutral" && "text-ink-3"
            )}
          />
          <span
            className={cn(
              "tabular font-medium",
              direction === "up" && "text-green",
              direction === "down" && "text-warn-strong",
              direction === "neutral" && "text-ink-3"
            )}
          >
            {percent >= 0 ? "+" : ""}
            {percent.toFixed(1)}%
          </span>
          <span className="text-ink-3">{comparisonLabel}</span>
        </div>
      )}
      {comparison && percent === null && comparisonLabel && (
        <div className="mt-2 text-[11.5px] text-ink-3">
          {comparisonLabel} <span className="text-ink-3">(no data)</span>
        </div>
      )}
      {!comparison && forecastReason && (
        <div className="mt-2 text-[11.5px] text-ink-3">{forecastReason}</div>
      )}
      {sparkline && sparkline.length >= 2 && (
        <MiniSpark values={sparkline} bars={sparkBars} title={sparklineTitle} />
      )}
    </Wrapper>
  );
}

function MiniSpark({ values, bars, title }: { values: number[]; bars?: boolean; title?: string }) {
  const w = 200;
  const h = 26;
  const max = Math.max(...values, 1);
  const y = (v: number) => h - 2 - (v / max) * (h - 5);
  if (bars) {
    const slot = w / values.length;
    return (
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="mt-2.5 h-6 w-full" role="img" aria-label={title}>
        <title>{title}</title>
        {values.map((v, i) => (
          <rect key={i} x={i * slot + 2} y={y(v)} width={slot - 4} height={h - y(v)} rx="2" fill="var(--green-light)" />
        ))}
      </svg>
    );
  }
  const step = w / (values.length - 1);
  const pts = values.map((v, i) => `${i * step},${y(v)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="mt-2.5 h-6 w-full" role="img" aria-label={title}>
      <title>{title}</title>
      <polyline points={`${pts} ${w},${h} 0,${h}`} fill="var(--green-soft)" stroke="none" />
      <polyline points={pts} fill="none" stroke="var(--green)" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function formatMoney(value: number): string {
  if (value >= 1_000_000) {
    return `$${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 10_000) {
    return `$${Math.round(value).toLocaleString("en-US")}`;
  }
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function SalesCardsSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {Array.from({ length: 5 }).map((_, i) => (
        <div
          key={i}
          className="h-[96px] animate-pulse rounded-lg border border-rule bg-surface-tint"
        />
      ))}
    </div>
  );
}
