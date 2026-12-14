"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useStoreFilter } from "@/lib/store-filter/StoreFilterContext";
import { useDashboardRead, useDashboardReader } from "@/lib/dashboard/use-dashboard-read";
import { ChannelMark } from "@/lib/channel-brands";
import { selectFulfilment, type FulfilmentOverview } from "@/lib/dashboard/fulfilment";
import { SalesCardsRow } from "@/components/dashboard/SalesCardsRow";
import { TikTokStoresHealthWidget } from "@/components/tiktok/TikTokStoresHealthWidget";
import {
  OrdersByHourChart,
  SalesByDayChart,
  salesSparks,
  type ChartsData,
} from "@/components/dashboard/DashboardCharts";
import {
  ShoppingCart,
  Truck,
  MessageSquare,
  HeartPulse,
  Receipt,
  Thermometer,
  RefreshCw,
  ArrowRight,
  AlertTriangle,
  Clock,
} from "lucide-react";
import {
  Btn,
  KpiCard,
  PageHead,
  Panel,
  PanelBody,
  PanelHeader,
  Sep,
  StatusChip,
  StoreAvatar,
  SyncChip,
  TypeTag,
  storeKeyFor,
} from "@/components/kit";

interface DashboardData {
  snapshotAt?: string;
  orders: {
    total30d: number;
    awaitingShipment: number;
    shippedToday: number;
    store1: number;
    store2: number;
  };
  customerService: {
    openCases: number | null;
    state?: string;
    lastSuccessfulCheckAt?: string | null;
    source?: string | null;
    rows?: Array<{ messageId: string | null; order: string | null; receivedAt: string; overSla: boolean }>;
    screen?: { state: string; lastScanAt: string | null } | null;
    // Last verified Seller Central screen read, sent while the live check
    // is stale — shown "as of …", never as the current count.
    lastKnown?: {
      observedAt: string | null;
      responseNeeded: number | null;
      overSla: number | null;
      threads: Array<{ order: string; buyer: string; overSla: boolean | null }>;
      failure: { observedAt: string; reason: string } | null;
    } | null;
    mail24h?: number;
  };
  claims: { active: number };
  ordersByStore?: Array<{ storeIndex: number; count: number; lastOrderAt: string | null }>;
  customerHub?: { lastAmazonMessageAt: string | null; stale: boolean };
  health: {
    issues: number;
    deactivated?: number;
    lastSnapshotAt?: string | null;
    stale?: boolean;
  };
  labelsBoughtToday?: number;
  procurement: { ordersToBuy: number; error?: string | null };
  frozen: { incidents30d: number; riskElevated?: number; riskLow?: number };
  // Plain-English broken-feed notices from /api/dashboard/summary.
  dataIssues?: string[];
  adjustments: {
    monthlyTotal: number;
    charged30d?: { amount: number; count: number };
  };
  walmart?: {
    ordersTotal30d: number;
    ordersToday: number;
    returnsPending: number;
    refundsLast7d: number;
    healthIssues: number;
    healthStatus: "no-data" | "healthy" | "warning" | "critical";
  } | null;
  syncedAt: string;
  sync?: {
    ordersStale: boolean;
    ordersLastAttemptAt: string | null;
    ordersLastError: string | null;
  };
  error?: string;
}

function formatTime(date: string | null | undefined): string {
  if (!date) return "—";
  const d = new Date(date + "T12:00:00Z");
  if (isNaN(d.getTime())) return "—";
  // The API sends the same Pacific calendar date as Shipping Labels.
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

function asOfET(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
}

function shortDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

export default function DashboardPage() {
  const {
    selectedStoreIds,
    isLoading: filterLoading,
    hasWalmart,
    hasAmazon,
    hasTikTok,
    isAllSelected,
    error: storeError,
    toQueryString,
  } = useStoreFilter();

  const router = useRouter();
  const reader = useDashboardReader();
  const [syncing, setSyncing] = useState(false);
  const [salesRefresh, setSalesRefresh] = useState(0);
  const [manualRefresh, setManualRefresh] = useState(0);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(id);
  }, []);

  // Every new session initially selects all active stores. Those API calls
  // can start alongside the directory read. Explicitly clearing the selection
  // disables them; a response for a previous selection cannot paint this one.
  const enabled = !storeError && (filterLoading || selectedStoreIds.length > 0);
  const qs = toQueryString();
  const suffix = qs ? `?${qs}` : "";
  const summary = useDashboardRead<DashboardData>(enabled ? `/api/dashboard/summary${suffix}` : null, { refresh: salesRefresh });
  const chartRead = useDashboardRead<ChartsData>(enabled ? `/api/dashboard/charts${suffix}` : null, { refresh: salesRefresh });
  const overview = useDashboardRead<FulfilmentOverview>(
    enabled ? "/api/shipping/dashboard?view=overview" : null, { refresh: manualRefresh },
  );
  const data = summary.data;
  const charts = chartRead.data ?? null;
  const chartsError = chartRead.data ? null : chartRead.error ?? null;
  const queue = overview.data && selectFulfilment(overview.data, filterLoading || isAllSelected ? null : selectedStoreIds);
  const orders = queue?.rows ?? [];
  const caseQueue = data?.customerService;
  const queueOutOfScope = caseQueue?.state === "out_of_scope";
  const queueVerified = caseQueue?.openCases != null;
  const cases = hasAmazon || filterLoading ? caseQueue?.rows ?? [] : [];

  // The upstream sync is global. Changing stores or reading a fresh snapshot
  // must not launch it again. Keep it behind the first summary and skip it on
  // an already-current orders feed. Subscribers only update the current view.
  const quick = useRef<Promise<boolean> | null>(null);
  const refreshed = useRef(false);
  const syncedAt = data?.syncedAt;
  const summaryFailed = !!summary.error;
  useEffect(() => {
    if (!enabled || (!syncedAt && !summaryFailed) || refreshed.current) return;
    let active = true;
    function whenVisible() {
      if (document.visibilityState !== "visible" || refreshed.current) return;
      const last = Date.parse(syncedAt ?? "") || 0;
      if (!quick.current) {
        if (Date.now() - last < 60_000) {
          refreshed.current = true;
          return;
        }
        quick.current = fetch("/api/sync/quick", { method: "POST" })
          .then(async r => {
            if (!r.ok) return false;
            const result = await r.json();
            const changed = (result.skipped === false && result.results?.some((r: {success?: boolean}) => r.success)) ||
              (result.reason === "recently-synced" && Date.parse(result.syncedAt) > last);
            if (changed) reader?.invalidateAnalytics();
            return changed;
          }).catch(() => false);
      }
      quick.current.then(changed => {
        if (!active || refreshed.current) return;
        refreshed.current = true;
        if (changed) setSalesRefresh(n => n + 1);
      });
    }
    whenVisible();
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [enabled, syncedAt, summaryFailed, reader]);

  // Result of the last manual Refresh — shown under the header so a failed
  // sync is visible (it used to be swallowed silently).
  const [syncNote, setSyncNote] = useState<string | null>(null);

  async function syncNow() {
    if (syncing) return;
    refreshed.current = true;
    setSyncing(true);
    setSyncNote(null);
    try {
      const res = await fetch("/api/sync", { method: "POST" });
      const j = await res.json().catch(() => null);
      // /api/sync returns `results` as a map: { orders_store1: {...}, ... }.
      const results: Array<{ success?: boolean; ok?: boolean; error?: string }> =
        j?.results && typeof j.results === "object" ? Object.values(j.results) : [];
      const failed = results.filter((r) => r.success === false || r.ok === false || r.error);
      if (!res.ok) setSyncNote(`Refresh failed (HTTP ${res.status}).`);
      else if (failed.length > 0)
        setSyncNote(`Refresh finished with ${failed.length} failed step(s): ${failed
          .map((f) => f.error)
          .filter(Boolean)
          .slice(0, 2)
          .join("; ")
          .slice(0, 220)}`);
      else setSyncNote("Refresh complete.");
    } catch {
      setSyncNote("Refresh failed — request timed out or network error.");
    }
    reader?.invalidateAnalytics();
    setSalesRefresh(n => n + 1);
    setManualRefresh(n => n + 1);
    setSyncing(false);
  }

  const dateString = now
    ? now.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
        timeZone: "America/New_York",
      })
    : "";
  const timeString = now
    ? now.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "America/New_York",
      })
    : "";
  const snapshot = data?.snapshotAt;
  const weekString = now ? `W${getWeek(now)}` : "";

  const totalToShip = queue?.count ?? data?.orders.awaitingShipment;
  // Labels bought today via Shipping Labels (ShippingPlanItem → bought).
  const labelsToday = data?.labelsBoughtToday;
  const shippingTotal = labelsToday != null && totalToShip != null ? labelsToday + totalToShip : null;
  const noStoresSelected =
    !storeError && !filterLoading && selectedStoreIds.length === 0;

  return (
    <div className="space-y-5">
      <PageHead
        title="Dashboard"
        syncChip={
          data?.syncedAt && (
            <SyncChip when={data.syncedAt} stale={data.sync?.ordersStale} />
          )
        }
        subtitle={
          <>
            <span>{dateString}</span>
            <Sep />
            <span>{timeString} ET</span>
            <Sep />
            <span className="rounded bg-bg-elev px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-wider text-ink-2">
              {weekString}
            </span>
            {snapshot && now.getTime() - Date.parse(snapshot) > 60_000 && (
              <span>Summary as of {asOfET(snapshot)} ET</span>
            )}
          </>
        }
        actions={
          <>
            <Btn icon={<RefreshCw size={13} />} onClick={syncNow} loading={syncing}>
              {syncing ? "Syncing…" : "Refresh"}
            </Btn>
            <Link href="/shipping">
              <Btn variant="primary" icon={<ArrowRight size={13} />}>
                Open shipping
              </Btn>
            </Link>
          </>
        }
      />

      {([{ label: "Summary", read: summary }, { label: "Charts", read: chartRead }, { label: "Awaiting orders", read: overview }]).map(({label, read}) => {
        if (!read.error || !read.lastGoodAt) return null;
        return <p key={label} role="status" className="text-xs text-ink-3">{label} update unavailable · showing {asOfET(new Date(read.lastGoodAt).toISOString())} ET</p>;
      })}
      {storeError && <p role="alert">Could not load the store list. Reload the page to retry.</p>}
      {noStoresSelected && (
        <Panel>
          <PanelBody>
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
              <div className="text-[14px] font-medium text-ink">
                Select at least one store to view dashboard data.
              </div>
              <div className="text-[12px] text-ink-3">
                Use the store selector in the sidebar to choose which stores to include.
              </div>
            </div>
          </PanelBody>
        </Panel>
      )}

      {!noStoresSelected && !storeError && (
      <>
      {syncNote && (
        <div className="rounded-md border border-rule bg-surface px-4 py-2 text-[12px] text-ink-2">
          {syncNote}
        </div>
      )}

      {summary.error && !data && <p role="status" className="text-sm text-ink-2">Dashboard summary is unavailable. Use Refresh to retry.</p>}
      {/* Broken data feeds — one banner instead of tiles silently reading 0. */}
      {(data?.dataIssues?.length ?? 0) > 0 && (
        <div
          className="rounded-lg border px-4 py-3"
          style={{ background: "var(--warn-tint)", borderColor: "var(--warn)" }}
        >
          <div
            className="mb-1 flex items-center gap-2 text-[12px] font-semibold"
            style={{ color: "var(--warn-strong)" }}
          >
            <AlertTriangle size={14} />
            Data feeds need attention
          </div>
          <ul className="space-y-0.5 text-[12px] text-ink-2">
            {data?.dataIssues?.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </div>
      )}
      {/* Sales row — 5-period gross revenue. Lives ABOVE the operations KPI row;
          see docs/SALES_CARDS_DASHBOARD_SPEC_v1_0.md */}
      <SalesCardsRow now={now.getTime()} refreshKey={salesRefresh} sparks={salesSparks(charts)} />

      {/* Charts — real store data from /api/dashboard/charts. */}
      {(filterLoading || selectedStoreIds.some(id => id !== "nan-health")) && <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
        <SalesByDayChart data={charts} error={chartsError} />
        <OrdersByHourChart data={charts} error={chartsError} />
      </div>}

      {/* Operations KPI row — one tile per module, every tile clickable
          → opens the corresponding section so the operator can drill in
          from any number. Six columns at lg: Shipping, Procurement,
          Customer hub, Account Health, Frozen, Adjustments. Two rows on
          smaller screens (sm:grid-cols-2 / md:grid-cols-3). */}
      <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6">
        <KpiCard
          href="/shipping"
          label="Awaiting ship"
          value={totalToShip ?? "—"}
          icon={<Truck size={14} />}
          chips={labelsToday != null ? [{ label: `${labelsToday} labels today`, variant: "ok" }] : undefined}
        />
        <KpiCard
          href="/procurement"
          label={data?.procurement.error ? "To buy (Veeqo key rejected)" : "To buy"}
          value={data?.procurement.error ? "—" : data?.procurement.ordersToBuy ?? "—"}
          icon={<ShoppingCart size={14} />}
          iconVariant={
            (data?.procurement.ordersToBuy ?? 0) > 0 ? "warn" : "default"
          }
          trend={data ? {
            value: `${data.orders.total30d} orders 30d`,
            // Every Amazon store with orders in the window (was hard-coded
            // S1/S2, which hid store3's 84 orders).
            subText:
              (data?.ordersByStore ?? [])
                .map((r) => `S${r.storeIndex} ${r.count}`)
                .join(" · ") || undefined,
          } : undefined}
        />
        <KpiCard
          href="/customer-hub?tab=cases"
          label="Cases open"
          // Current Hub queue, or a dated screen count when both primary sources are unavailable.
          value={
            caseQueue?.openCases ?? "—"
          }
          icon={<MessageSquare size={14} />}
          iconVariant={
            data?.customerService.openCases == null ||
            (data?.customerService.openCases ?? 0) > 0
              ? "warn"
              : "default"
          }
          chips={[
            ...(caseQueue?.state === "hub_only" ? [{ label: "Hub intake", variant: "neutral" as const }] : []),
            ...(data && data.customerService.openCases == null
              ? [
                  {
                    label: queueOutOfScope ? "Outside selected stores" : data.customerService.lastKnown?.observedAt
                      ? `Last screen: ${data.customerService.lastKnown.responseNeeded ?? "—"} · ${asOfET(data.customerService.lastKnown.observedAt)} ET`
                      : "Queue unavailable",
                    variant: queueOutOfScope ? "neutral" as const : "urgent" as const,
                  },
                ]
              : []),
            ...((data?.claims.active ?? 0) > 0
              ? [{ label: `${data?.claims.active} A-to-Z active`, variant: "urgent" as const }]
              : []),
          ]}
        />
        <KpiCard
          href="/account-health"
          label="Health issues"
          value={data ? data.health.issues + (data.walmart?.healthIssues ?? 0) : "—"}
          icon={<HeartPulse size={14} />}
          iconVariant={
            (data?.health.issues ?? 0) + (data?.walmart?.healthIssues ?? 0) > 0
              ? "danger"
              : data?.health.stale
                ? "warn"
                : "default"
          }
          chips={
            (data?.health.deactivated ?? 0) > 0
              ? [{ label: `${data?.health.deactivated} deactivated`, variant: "urgent" }]
              : data?.health.stale
              ? [
                  {
                    label: data.health.lastSnapshotAt
                      ? `Stale · since ${shortDay(data.health.lastSnapshotAt)}`
                      : "No data",
                    variant: "urgent",
                  },
                ]
              : data?.health.lastSnapshotAt
                ? [{ label: `AHR < 200 · ${shortDay(data.health.lastSnapshotAt)}`, variant: "neutral" }]
                : undefined
          }
        />
        {/* Frozen — nightly weather-risk forecast for frozen orders shipping
            today or later (FrozenRiskAlert, written by
            /api/cron/frozen-analysis). Replaces the complaint-log count,
            which nothing populates automatically and read 0 forever. */}
        <KpiCard
          href="/frozen-analytics"
          label="Frozen at risk"
          // Weekly count of frozen orders flagged medium+ (12 weeks).
          sparkline={
            charts && charts.feed.frozenRows > 0
              ? charts.weekly.frozen.map((w) => w.elevated)
              : undefined
          }
          // Same number as the "Today's risk" badge on /frozen-analytics:
          // pending alerts, low and above, ship date today or later.
          value={data ? (data.frozen.riskElevated ?? 0) + (data.frozen.riskLow ?? 0) : "—"}
          icon={<Thermometer size={14} />}
          iconVariant={
            (data?.frozen.riskElevated ?? 0) > 0 ? "warn" : "default"
          }
          chips={[
            ...((data?.frozen.riskElevated ?? 0) > 0
              ? [{ label: `${data?.frozen.riskElevated} medium+`, variant: "urgent" as const }]
              : (data?.frozen.riskLow ?? 0) > 0
                ? [{ label: "all low", variant: "neutral" as const }]
                : []),
            ...((data?.frozen.incidents30d ?? 0) > 0
              ? [{ label: `${data?.frozen.incidents30d} incidents 30d`, variant: "urgent" as const }]
              : []),
          ]}
        />
        {/* Same number as the "Charged" figure on /adjustments for its
            "30 days" period (Amazon board accounts, by charge date). */}
        <KpiCard
          href="/adjustments?period=30d"
          label="Adjustments 30d"
          // Charged per week, 12 weeks (same accounts as the tile).
          sparkline={
            charts && charts.feed.adjustmentRows > 0
              ? charts.weekly.adjustments.map((w) => w.amount)
              : undefined
          }
          value={data?.adjustments.charged30d ? `$${Math.round(data.adjustments.charged30d.amount).toLocaleString("en-US")}` : "—"}
          icon={<Receipt size={14} />}
          iconVariant={(data?.adjustments.charged30d?.amount ?? 0) > 0 ? "warn" : "default"}
          trend={
            (data?.adjustments.charged30d?.count ?? 0) > 0
              ? {
                  value: `${data?.adjustments.charged30d?.count} charges`,
                  positive: false,
                  subText: "dispute via Adjustments",
                }
              : undefined
          }
        />
      </div>

      {/* Walmart row — gated by both data presence AND at least one
          Walmart store being selected in the global filter. Hides
          entirely (no "—" placeholders) when Walmart is deselected. */}
      {data?.walmart && hasWalmart && (
        <div className="grid gap-3 sm:grid-cols-4">
          <KpiCard
            href="/shipping"
            label="Walmart 30d"
            value={data.walmart.ordersTotal30d}
            icon={<StoreAvatar store="walmart" size="sm" />}
            trend={{ value: `${data.walmart.ordersToday} today` }}
          />
          <KpiCard
            href="/customer-hub"
            label="Walmart returns"
            value={data.walmart.returnsPending}
            icon={<Receipt size={14} />}
            iconVariant={data.walmart.returnsPending > 0 ? "warn" : "default"}
          />
          <KpiCard
            href="/adjustments"
            label="Walmart refunds 7d"
            value={`$${data.walmart.refundsLast7d.toFixed(0)}`}
            icon={<Receipt size={14} />}
          />
          <KpiCard
            href="/account-health"
            label="Walmart health"
            value={
              data.walmart.healthStatus === "no-data"
                ? "—"
                : data.walmart.healthStatus === "healthy"
                  ? "✓"
                  : data.walmart.healthIssues
            }
            icon={<HeartPulse size={14} />}
            iconVariant={
              data.walmart.healthStatus === "critical"
                ? "danger"
                : data.walmart.healthStatus === "warning"
                  ? "warn"
                  : "default"
            }
          />
        </div>
      )}

      {/* TikTok Shop store health & sync status (Salutem Vita + Sirius TikTok) */}
      {(hasTikTok || filterLoading) && (
        <TikTokStoresHealthWidget compact refreshKey={manualRefresh} />
      )}

      {/* Main grid */}
      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        {/* Today's orders */}
        <Panel>
          <PanelHeader
            title="Awaiting fulfilment"
            count={totalToShip}
            right={
              <Link
                href="/shipping"
                className="text-[12px] font-medium text-green hover:text-green-deep"
              >
                Open plan →
              </Link>
            }
          />
          <PanelBody className="p-0">
            {!queue ? (
              <div className="flex items-center justify-center py-8 text-[12px] text-ink-3">
                {overview.error ? "Awaiting orders are unavailable." : "Loading orders…"}
              </div>
            ) : orders.length === 0 ? (
              <div className="px-4 py-6 text-center text-[12px] text-ink-3">
                No awaiting orders. Veeqo has nothing in queue.
              </div>
            ) : (
              <>
                {/* DESKTOP table (≥ md) */}
                <div className="hidden md:block">
                  <table className="w-full text-[12.5px]">
                    <thead className="border-b border-rule">
                      <tr className="text-[10.5px] font-mono uppercase tracking-[0.1em] text-ink-3">
                        <th className="px-4 py-2.5 text-left font-medium">Order</th>
                        <th className="px-4 py-2.5 text-left font-medium">Store</th>
                        <th className="px-4 py-2.5 text-left font-medium">Product</th>
                        <th className="px-4 py-2.5 text-left font-medium">Type</th>
                        <th className="px-4 py-2.5 text-left font-medium">Ship by</th>
                        <th className="px-4 py-2.5 text-left font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orders.map((o) => (
                        <tr
                          key={o.veeqoId}
                          onClick={() => router.push(`/shipping?q=${encodeURIComponent(o.id)}`)}
                          title="Open this order in Shipping Labels"
                          className="cursor-pointer border-b border-rule last:border-0 hover:bg-surface-tint"
                        >
                          <td className="px-4 py-2.5 font-mono text-[12px] text-ink">
                            {o.id}
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="flex items-center gap-2">
                              {["still-frozen", "nan-health", "tiktok", "tiktok-sirius"].includes(o.storeId) || o.marketplace === "Amazon"
                            ? <ChannelMark channel={o.marketplace === "Amazon" ? "amazon" : o.storeId.startsWith("tiktok") ? "tiktok" : o.storeId} />
                            : <StoreAvatar store={storeKeyFor(o)} size="sm" />}
                              <div className="leading-tight">
                                <div className="text-ink">{o.storeName ?? "—"}</div>
                                <div className="text-[10px] font-mono uppercase tracking-wider text-ink-3">
                                  {o.marketplace}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-ink-2 truncate max-w-[280px]">
                            {o.productName ?? "—"}
                          </td>
                          <td className="px-4 py-2.5">
                            <TypeTag type={o.productType} />
                          </td>
                          <td className="px-4 py-2.5 text-ink-2 tabular">
                            {formatTime(o.shipBy)}
                          </td>
                          <td className="px-4 py-2.5">
                            <StatusChip
                              variant={o.status === "Shipped" ? "delivered" : "ready"}
                            >
                              {o.status}
                            </StatusChip>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* MOBILE cards (< md) */}
                <div className="md:hidden divide-y divide-rule">
                  {orders.map((o) => (
                    <Link
                      key={o.veeqoId}
                      href={`/shipping?q=${encodeURIComponent(o.id)}`}
                      className="block px-4 py-3"
                    >
                      {/* HEAD: order id + status */}
                      <div className="flex items-start justify-between gap-2 mb-1.5">
                        <span className="font-mono text-[13px] text-ink truncate">
                          {o.id}
                        </span>
                        <StatusChip
                          variant={
                            o.status === "Shipped" ? "delivered" : "ready"
                          }
                        >
                          {o.status}
                        </StatusChip>
                      </div>

                      {/* SUB: store with avatar */}
                      <div className="flex items-center gap-2 mb-1.5">
                        {["still-frozen", "nan-health", "tiktok", "tiktok-sirius"].includes(o.storeId) || o.marketplace === "Amazon"
                            ? <ChannelMark channel={o.marketplace === "Amazon" ? "amazon" : o.storeId.startsWith("tiktok") ? "tiktok" : o.storeId} />
                            : <StoreAvatar store={storeKeyFor(o)} size="sm" />}
                        <div className="min-w-0 flex-1 leading-tight">
                          <div className="text-[12px] text-ink truncate">
                            {o.storeName ?? "—"}
                          </div>
                          <div className="text-[10px] font-mono uppercase tracking-wider text-ink-3">
                            {o.marketplace}
                          </div>
                        </div>
                      </div>

                      {/* BODY: product */}
                      <div className="text-[12px] text-ink-2 truncate mb-1.5">
                        {o.productName ?? "—"}
                      </div>

                      {/* FOOTER: type + ship-by */}
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <TypeTag type={o.productType} />
                        <span className="text-ink-3 tabular">
                          {formatTime(o.shipBy)}
                        </span>
                      </div>
                    </Link>
                  ))}
                </div>
              </>
            )}
          </PanelBody>
        </Panel>

        {/* Right column */}
        <div className="space-y-4">
          {/* Shipping progress */}
          <Link href="/shipping" className="block">
          <Panel className="bg-green-soft border-green-soft2 transition-colors hover:border-green-mid/40">
            <PanelBody>
              <div className="text-[10.5px] font-mono uppercase tracking-[0.14em] text-green-ink/70">
                Shipping progress
              </div>
              <div className="mt-2 flex items-baseline gap-1">
                <span className="text-[34px] font-semibold leading-none tabular text-green-ink">
                  {labelsToday ?? "—"}
                </span>
                <span className="text-[14px] text-green-ink/60 tabular">
                  / {shippingTotal ?? "—"}
                </span>
              </div>
              <div className="text-[11.5px] text-green-ink/70 mt-1">
                labels purchased today
              </div>
              <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-green/20">
                <div
                  className="h-full rounded-full bg-green"
                  style={{
                    width: `${
                      shippingTotal != null && shippingTotal > 0 && labelsToday != null
                        ? Math.round(
                            (labelsToday / shippingTotal) * 100
                          )
                        : 0
                    }%`,
                  }}
                />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 text-[11.5px]">
                <div>
                  <div className="text-green-ink/60">Awaiting</div>
                  <div className="text-green-ink font-semibold tabular">
                    {totalToShip ?? "—"}
                  </div>
                </div>
                <div>
                  <div className="text-green-ink/60">Labels today</div>
                  <div className="text-green-ink font-semibold tabular">
                    {labelsToday ?? "—"}
                  </div>
                </div>
              </div>
            </PanelBody>
          </Panel>
          </Link>

          {/* Customer queue */}
          <Panel>
            <PanelHeader
              title="Customer queue"
              count={hasAmazon ? caseQueue?.openCases ?? undefined : undefined}
              right={
                <Link
                  href="/customer-hub?tab=cases"
                  className="text-[12px] font-medium text-green hover:text-green-deep"
                >
                  Open →
                </Link>
              }
            />
            <PanelBody className="p-0">
              {hasAmazon && caseQueue && !queueOutOfScope && (
                <Link href="/customer-hub?tab=cases" className="block border-b border-rule px-4 py-2 text-[11px] text-ink-3">
                  {queueVerified ? (caseQueue.state === "hub_only" ? "Hub intake" : "Amazon mail") : "Reply queue unverified"}
                  {caseQueue.lastSuccessfulCheckAt && ` · ${asOfET(caseQueue.lastSuccessfulCheckAt)} ET`}
                </Link>
              )}
              {cases.length === 0 ? (
                <div className="px-4 py-6 text-center text-[12px] text-ink-3">
                  {!data ? summary.error ? "Customer queue is unavailable." : "Loading customer queue…" :
                    !hasAmazon ? "No Amazon store selected." : queueOutOfScope ? "No reply queue for the selected stores." :
                    queueVerified ? "No cases awaiting a reply." : "Current reply queue is unavailable."}
                </div>
              ) : (
                <div>
                  {cases.map((c, index) => (
                    <Link
                      key={c.messageId ?? `mail-${c.receivedAt}-${index}`}
                      href={c.messageId ? `/customer-hub?message=${encodeURIComponent(c.messageId)}` : "/customer-hub?tab=cases"}
                      className="flex items-start gap-3 border-b border-rule px-4 py-3 last:border-0 hover:bg-surface-tint"
                    >
                      <div
                        className="grid h-7 w-7 place-items-center rounded-md"
                        style={{
                          background:
                            c.overSla
                              ? "var(--warn-tint)"
                              : "var(--green-soft)",
                          color:
                            c.overSla
                              ? "var(--warn-strong)"
                              : "var(--green-ink)",
                        }}
                      >
                        {c.overSla ? (
                          <AlertTriangle size={13} />
                        ) : (
                          <Clock size={13} />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <div className="truncate text-[12.5px] font-medium text-ink">
                            {c.overSla ? "Reply overdue" : "Buyer message"}
                          </div>
                          <div className="text-[10.5px] font-mono text-ink-3">
                            {timeAgo(c.receivedAt)}
                          </div>
                        </div>
                        <div className="text-[11px] text-ink-3 truncate">
                          Amazon{c.order && ` · ${c.order}`}
                        </div>
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </PanelBody>
          </Panel>
        </div>
      </div>
      </>
      )}
    </div>
  );
}

function getWeek(d: Date): number {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}
