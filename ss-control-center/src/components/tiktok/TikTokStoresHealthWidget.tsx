"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { ChannelMark } from "@/lib/channel-brands";
import {
  classifyTikTokStoreHealth,
  type TikTokStoreHealth,
} from "@/lib/shipping/tiktok-sync";
import { cn } from "@/lib/utils";

interface TikTokStoresPayload {
  stores: TikTokStoreHealth[];
  fetchedAt?: string;
}

interface TikTokStoresHealthWidgetProps {
  /** Compact strip for /shipping and Dashboard home. */
  compact?: boolean;
  /** Show the recent synced/awaiting orders list under each store card. */
  showRecentOrders?: boolean;
  /** Increment to force a reload from parent page Refresh buttons. */
  refreshKey?: number;
  className?: string;
}

function formatAccessExpiry(hours: number | null): string {
  if (hours === null) return "—";
  if (hours <= 0) return "Expired";
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatRefreshExpiry(days: number | null): string {
  if (days === null) return "—";
  if (days <= 0) return "Expired";
  if (days >= 365) return `${Math.floor(days / 365)}y+`;
  return `${Math.round(days)}d`;
}

export function TikTokStoresHealthWidget({
  compact = false,
  showRecentOrders = false,
  refreshKey = 0,
  className,
}: TikTokStoresHealthWidgetProps) {
  const [data, setData] = useState<TikTokStoresPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/shipping/tiktok-stores", {
        cache: "no-store",
        signal,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          (body && typeof body.error === "string" && body.error) ||
            `TikTok store health unavailable (HTTP ${res.status})`,
        );
      }
      setData(body as TikTokStoresPayload);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : "TikTok store health unavailable");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshKey]);

  const stores = data?.stores ?? [];

  return (
    <section
      aria-label="TikTok Shop store health"
      className={cn(
        "rounded-lg border border-rule bg-surface",
        compact ? "px-3.5 py-2.5" : "p-4",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ChannelMark channel="tiktok" />
          <h2 className={cn("font-semibold text-ink", compact ? "text-[12.5px]" : "text-[14px]")}>
            TikTok Shop Sync &amp; Store Health
          </h2>
          {stores.length > 0 && (
            <span className="rounded bg-bg-elev px-1.5 py-0.5 font-mono text-[10px] text-ink-3 tabular">
              {stores.length} stores
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded border border-rule bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-2 hover:bg-surface-tint hover:text-ink disabled:opacity-50"
        >
          {loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
          Refresh
        </button>
      </div>

      {loading && !data && (
        <div className="mt-2.5 flex items-center gap-1.5 text-[12px] text-ink-3">
          <Loader2 size={12} className="animate-spin" />
          Loading TikTok Shop store health…
        </div>
      )}

      {!loading && error && !data && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded border border-warn-strong/40 bg-warn-tint px-3 py-2 text-[12px] text-warn-strong">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle size={13} />
            {error}
          </span>
          <button
            type="button"
            onClick={() => void load()}
            className="rounded border border-warn-strong/40 bg-surface px-2 py-0.5 text-[11px] font-medium text-ink hover:bg-surface-tint"
          >
            Retry
          </button>
        </div>
      )}

      {stores.length > 0 && (
        <div className={cn("mt-2.5 grid gap-2.5 sm:grid-cols-2", !compact && "gap-3.5")}>
          {stores.map((store) => {
            const assessment = classifyTikTokStoreHealth(store);
            const borderTone =
              assessment.severity === "error"
                ? "border-danger/45 bg-danger-tint/30"
                : assessment.severity === "warn"
                  ? "border-warn-strong/45 bg-warn-tint/40"
                  : "border-rule bg-surface-tint/50";

            return (
              <div
                key={store.store}
                className={cn("rounded-md border px-3 py-2.5", borderTone)}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12.5px] font-semibold text-ink">
                        {store.label}
                      </span>
                      <span className="rounded bg-bg-elev px-1.5 py-0.5 font-mono text-[10px] text-ink-3 tabular">
                        ch #{store.channelId}
                      </span>
                    </div>
                    {store.token.shopId && !compact && (
                      <div className="mt-0.5 font-mono text-[10.5px] text-ink-3">
                        Shop ID {store.token.shopId}
                      </div>
                    )}
                  </div>

                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
                      assessment.severity === "error"
                        ? "border-danger/40 bg-danger-tint text-danger"
                        : assessment.severity === "warn"
                          ? "border-warn-strong/40 bg-warn-tint text-warn-strong"
                          : "border-green/40 bg-green-soft/40 text-green-ink",
                    )}
                  >
                    {assessment.severity === "error" ? (
                      <ShieldAlert size={11} />
                    ) : assessment.severity === "warn" ? (
                      <AlertTriangle size={11} />
                    ) : (
                      <CheckCircle2 size={11} />
                    )}
                    {assessment.severity === "error"
                      ? "Action needed"
                      : assessment.severity === "warn"
                        ? "Attention"
                        : "Healthy"}
                  </span>
                </div>

                {/* Token health + sync counts */}
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-ink-2 tabular">
                  <span className="inline-flex items-center gap-1">
                    <KeyRound size={11} className="text-ink-3" />
                    Token:{" "}
                    <strong className={store.token.present ? "text-ink" : "text-danger"}>
                      {store.token.error
                        ? store.token.error
                        : store.token.present
                          ? `OK · access ${formatAccessExpiry(store.token.accessExpiresInHours)} · refresh ${formatRefreshExpiry(store.token.refreshExpiresInDays)}`
                          : "Missing"}
                    </strong>
                  </span>
                </div>

                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] tabular">
                  <span className="rounded border border-rule bg-surface px-1.5 py-0.5 text-ink-2">
                    Imported <strong className="text-ink">{store.counts.created}</strong>
                  </span>
                  <span className="rounded border border-green/30 bg-green-soft/25 px-1.5 py-0.5 text-green-ink">
                    Synced <strong>{store.counts.pushed}</strong>
                  </span>
                  <span
                    className={cn(
                      "rounded border px-1.5 py-0.5",
                      store.counts.awaitingTracking > 0
                        ? "border-rule bg-surface text-ink"
                        : "border-rule bg-surface text-ink-3",
                    )}
                  >
                    Awaiting tracking <strong>{store.counts.awaitingTracking}</strong>
                  </span>
                  {store.counts.holds > 0 && (
                    <span className="rounded border border-warn-strong/40 bg-warn-tint px-1.5 py-0.5 font-medium text-warn-strong">
                      Holds {store.counts.holds}
                    </span>
                  )}
                  {store.counts.rejected > 0 && (
                    <span className="rounded border border-danger/40 bg-danger-tint px-1.5 py-0.5 font-medium text-danger">
                      Rejected {store.counts.rejected}
                    </span>
                  )}
                  {store.counts.cancelled > 0 && (
                    <span className="rounded border border-rule bg-surface px-1.5 py-0.5 text-ink-3">
                      Cancelled {store.counts.cancelled}
                    </span>
                  )}
                </div>

                {assessment.alerts.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {assessment.alerts.map((alert) => (
                      <span
                        key={alert}
                        className={cn(
                          "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                          assessment.severity === "error"
                            ? "bg-danger-tint text-danger"
                            : "bg-warn-tint text-warn-strong",
                        )}
                      >
                        <AlertTriangle size={10} />
                        {alert}
                      </span>
                    ))}
                  </div>
                )}

                {showRecentOrders && store.recentOrders.length > 0 && (
                  <div className="mt-2.5 border-t border-rule pt-2">
                    <div className="mb-1 text-[10px] font-mono uppercase tracking-wider text-ink-3">
                      Recent synced orders
                    </div>
                    <div className="space-y-1">
                      {store.recentOrders.slice(0, 5).map((ord) => (
                        <div
                          key={ord.tiktokOrderId}
                          className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]"
                        >
                          <Link
                            href={`/shipping?q=${encodeURIComponent(ord.tiktokOrderId)}`}
                            className="font-mono text-ink hover:underline"
                          >
                            {ord.tiktokOrderId}
                          </Link>
                          <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-2">
                            {ord.pushedTracking ? (
                              <span className="inline-flex items-center gap-1 text-green-ink">
                                <CheckCircle2 size={11} />
                                {ord.pushedCarrier ? `${ord.pushedCarrier} synced` : "Synced"}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-ink-3">
                                <Clock size={11} />
                                {ord.state === "cancelled" ? "Cancelled" : "Awaiting tracking"}
                              </span>
                            )}
                            {ord.watchdogAlertedAt && (
                              <span className="rounded bg-warn-tint px-1 py-0.5 text-[10px] text-warn-strong">
                                Watchdog
                              </span>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
