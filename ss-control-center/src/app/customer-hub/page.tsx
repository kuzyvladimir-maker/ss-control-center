"use client";

import { useEffect, useState } from "react";
import { ChevronDown, CreditCard, History, Inbox, LayoutDashboard, RefreshCw, Scale, Star } from "lucide-react";
import { type HubStatsData } from "@/components/customer-hub/HubStatsCards";
import StoreFilter from "@/components/customer-hub/StoreFilter";
import PeriodFilter from "@/components/customer-hub/PeriodFilter";
import HubDashboard, { type HubHistoryFilter } from "@/components/customer-hub/dashboard/HubDashboard";
import HubHistory from "@/components/customer-hub/history/HubHistory";
import CustomerHubTabs, { type HubTab } from "@/components/customer-hub/CustomerHubTabs";
import MessagesTab from "@/components/customer-hub/MessagesTab";
import MailInboxPanel from "@/components/customer-hub/MailInboxPanel";
import ExecutionPanel from "@/components/customer-hub/ExecutionPanel";
import type { QueueFilter } from "@/components/customer-hub/OpenCasesPanel";
import { openCaseInUrl, openHubTab, useHubTab, useSelectedCaseId } from "@/components/customer-hub/case-navigation";
import AtozTab from "@/components/customer-hub/AtozTab";
import ChargebacksTab from "@/components/customer-hub/ChargebacksTab";
import FeedbackTab from "@/components/customer-hub/FeedbackTab";
import WalmartCaseModal from "@/components/customer-hub/WalmartCaseModal";
import WalmartSyncButton from "@/components/customer-hub/WalmartSyncButton";
import { Btn, PageHead } from "@/components/kit";
import { cn } from "@/lib/utils";

const STATS_REFRESH_MS = 120_000;
/** The periods the dashboard counts. */
const DASHBOARD_PERIODS = [7, 30, 90] as const;

/**
 * A rarely needed block: one line until it is asked for, and then a window of
 * its own height with its own scroll — the page never grows by its length.
 */
function Fold({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  // Its content is loaded when it is first opened, not with the page.
  const [opened, setOpened] = useState(false);
  return (
    <details className="group rounded-xl border border-rule bg-surface" onToggle={(e) => e.currentTarget.open && setOpened(true)}>
      <summary className="flex cursor-pointer select-none list-none items-center justify-between gap-3 rounded-xl px-4 py-3 hover:bg-surface-tint sm:px-5 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="text-[13.5px] font-semibold text-ink">{title}</span>
          <span className="ml-2 text-[12.5px] text-ink-3">{hint}</span>
        </span>
        <ChevronDown size={16} className="shrink-0 text-ink-3 transition-transform group-open:rotate-180" />
      </summary>
      <div className="max-h-[620px] overflow-y-auto border-t border-rule p-3 sm:p-4">{opened ? children : null}</div>
    </details>
  );
}

export default function CustomerHubPage() {
  const [storeFilter, setStoreFilter] = useState("all");
  const [period, setPeriod] = useState(30);
  const [dashboardPeriod, setDashboardPeriod] = useState<(typeof DASHBOARD_PERIODS)[number]>(30);
  // What a click on a dashboard figure asks the History to show.
  const [historyFilter, setHistoryFilter] = useState<HubHistoryFilter | undefined>(undefined);
  // The section lives in the address: a link opens the hub where it points, Back works.
  const activeTab = useHubTab();
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");
  const [stats, setStats] = useState<HubStatsData | null>(null);
  const [syncedAt, setSyncedAt] = useState<string>("initial");
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  // An open case takes the screen: the header controls step aside until it is closed.
  const openCaseId = useSelectedCaseId();

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({
      period: String(period),
      store: storeFilter,
    });
    const refresh = () =>
      fetch(`/api/customer-hub/stats?${params.toString()}`, {
        cache: "no-store",
      })
        .then(async (r) => {
          const d = await r.json();
          if (!r.ok) throw Error(d.error || `HTTP ${r.status}`);
          return d;
        })
        .then((data) => {
          if (!active) return;
          setStats({
            responseNeeded: data.responseNeeded ?? null,
            overSla: data.overSla ?? null,
            dueUnder6h: data.dueUnder6h ?? null,
            urgentMessages: data.urgentMessages ?? null,
            activeAtoz: data.activeAtoz ?? null,
            activeChargebacks: data.activeChargebacks ?? null,
            newFeedback: data.newFeedback ?? null,
            queue: data.queue ?? null,
            metadata: data.metadata,
            errors: data.errors,
          });
        })
        .catch(() => {
          if (!active) return;
          setStats((prev) => ({
            responseNeeded: null,
            overSla: null,
            dueUnder6h: null,
            urgentMessages: null,
            activeAtoz: null,
            activeChargebacks: null,
            newFeedback: null,
            queue: prev?.queue ?? null,
            errors: { all: "Counters unavailable; refresh to retry" },
          }));
        });
    window.addEventListener("cs-mail-refresh", refresh);
    void refresh();
    const timer = setInterval(refresh, STATS_REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("cs-mail-refresh", refresh);
    };
  }, [period, storeFilter]);

  async function syncNow() {
    setSyncing(true);
    setRefreshError(null);
    setRefreshNotice(null);
    try {
      const r = await fetch(
        `/api/customer-hub/stats?period=${period}&store=${encodeURIComponent(storeFilter)}`,
        { cache: "no-store" }
      );
      const d = await r.json();
      if (!r.ok) throw Error(d.error || `HTTP ${r.status}`);
      window.dispatchEvent(new Event("cs-mail-refresh"));
      setSyncedAt(String(Date.now()));
      setRefreshNotice("Queue, KPIs, and cross-check refreshed.");
    } catch (e) {
      setRefreshError(e instanceof Error ? e.message : "Refresh failed");
    } finally {
      setSyncing(false);
    }
  }

  const waiting = typeof stats?.responseNeeded === "number" ? stats.responseNeeded : null;
  const tabs: HubTab[] = [
    { key: "dashboard", title: "Dashboard", icon: LayoutDashboard },
    { key: "cases", title: "Cases", icon: Inbox, count: stats ? stats.responseNeeded : undefined, urgent: (waiting ?? 0) > 0 },
    { key: "history", title: "History", icon: History },
    { key: "atoz", title: "A-to-Z claims", icon: Scale, count: stats?.activeAtoz ?? undefined, secondary: true },
    { key: "chargebacks", title: "Chargebacks", icon: CreditCard, count: stats?.activeChargebacks ?? undefined, secondary: true },
    { key: "feedback", title: "Feedback", icon: Star, count: stats?.newFeedback ?? undefined, secondary: true },
  ];

  // Each section brings only its own controls: the dashboard its period, the three
  // archives the old period and account pickers; Cases and History have theirs inside.
  const refreshButton = (
    <Btn icon={<RefreshCw size={13} />} onClick={syncNow} loading={syncing}>
      {syncing ? "Refreshing…" : "Refresh"}
    </Btn>
  );
  const headerActions = openCaseId ? undefined : activeTab === "dashboard" ? (
    <>
      <div role="group" aria-label="Period" className="inline-flex rounded-lg border border-rule bg-surface p-0.5">
        {DASHBOARD_PERIODS.map((days) => (
          <button
            key={days}
            type="button"
            aria-pressed={dashboardPeriod === days}
            onClick={() => setDashboardPeriod(days)}
            className={cn("h-7 rounded-md px-3 text-[12.5px] font-medium transition-colors", dashboardPeriod === days ? "bg-green text-green-cream" : "text-ink-2 hover:bg-bg-elev hover:text-ink")}
          >
            {days} days
          </button>
        ))}
      </div>
      {refreshButton}
    </>
  ) : activeTab === "atoz" || activeTab === "chargebacks" || activeTab === "feedback" ? (
    <>
      <PeriodFilter value={period} onChange={setPeriod} />
      <StoreFilter value={storeFilter} onChange={setStoreFilter} />
      {refreshButton}
      <WalmartSyncButton />
      <WalmartCaseModal />
    </>
  ) : undefined;

  const title =
    typeof stats?.responseNeeded === "number"
      ? `Customer Hub · ${stats.responseNeeded} awaiting reply`
      : "Customer Hub";

  return (
    <div className="space-y-4">
      <PageHead
        title={title}
        subtitle={<span>Amazon buyer messages · 24 hours to reply</span>}
        actions={headerActions}
      />

      {refreshError && (
        <p role="alert" className="text-sm text-destructive">
          {refreshError}
        </p>
      )}
      {refreshNotice && (
        <p role="status" className="text-sm text-ink-2">
          {refreshNotice}
        </p>
      )}

      <CustomerHubTabs tabs={tabs} activeTab={activeTab} onTabChange={(tab) => openHubTab(tab as Parameters<typeof openHubTab>[0])} />

      {activeTab === "dashboard" && (
        <HubDashboard
          period={dashboardPeriod}
          store={storeFilter}
          queue={stats ? { waiting: stats.responseNeeded, overdue: stats.overSla } : null}
          onOpenHistory={(filter) => {
            setHistoryFilter(filter);
            openHubTab("history");
          }}
          onOpenCase={(id) => openCaseInUrl(id)}
          onOpenQueue={(filter) => {
            setQueueFilter(filter === "overdue" ? "overdue" : "all");
            openHubTab("cases");
          }}
        />
      )}

      {activeTab === "cases" && <MessagesTab storeFilter={storeFilter} queueFilter={queueFilter} onQueueFilterChange={setQueueFilter} />}

      {activeTab === "history" && (
        <div className="space-y-3">
          <HubHistory initialFilter={historyFilter} store={storeFilter} onOpenCase={(id) => openCaseInUrl(id)} />
          <Fold title="Amazon mail, last 30 days" hint="the raw threads the queue is built from">
            <MailInboxPanel period={period} onOpenCase={(id) => openCaseInUrl(id)} />
          </Fold>
          <Fold title="Send journal" hint="technical record of every send instruction">
            <ExecutionPanel />
          </Fold>
        </div>
      )}

      {activeTab === "atoz" && <AtozTab key={`atoz-${period}-${storeFilter}-${syncedAt}`} period={period} store={storeFilter} />}
      {activeTab === "chargebacks" && <ChargebacksTab key={`cb-${period}-${storeFilter}-${syncedAt}`} period={period} store={storeFilter} />}
      {activeTab === "feedback" && <FeedbackTab key={syncedAt} />}
    </div>
  );
}
