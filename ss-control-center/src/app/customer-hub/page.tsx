"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import HubStatsCards, {
  type HubStatsData,
} from "@/components/customer-hub/HubStatsCards";
import StoreFilter from "@/components/customer-hub/StoreFilter";
import PeriodFilter from "@/components/customer-hub/PeriodFilter";
import LossesDashboard from "@/components/customer-hub/LossesDashboard";
import CustomerHubTabs from "@/components/customer-hub/CustomerHubTabs";
import MessagesTab from "@/components/customer-hub/MessagesTab";
import type { QueueFilter } from "@/components/customer-hub/OpenCasesPanel";
import { useSelectedCaseId } from "@/components/customer-hub/case-navigation";
import AtozTab from "@/components/customer-hub/AtozTab";
import ChargebacksTab from "@/components/customer-hub/ChargebacksTab";
import FeedbackTab from "@/components/customer-hub/FeedbackTab";
import WalmartCaseModal from "@/components/customer-hub/WalmartCaseModal";
import WalmartSyncButton from "@/components/customer-hub/WalmartSyncButton";
import { Btn, PageHead, Sep } from "@/components/kit";

const STATS_REFRESH_MS = 120_000;

function readInitialTab(): string {
  if (typeof window === "undefined") return "messages";
  const sp = new URLSearchParams(window.location.search);
  if (sp.get("message")) return "messages";
  const t = sp.get("tab");
  if (t && ["messages", "atoz", "chargebacks", "feedback"].includes(t)) {
    return t;
  }
  return "messages";
}

export default function CustomerHubPage() {
  const [storeFilter, setStoreFilter] = useState("all");
  const [period, setPeriod] = useState(30);
  const [activeTab, setActiveTab] = useState<string>(readInitialTab);
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");
  const [stats, setStats] = useState<HubStatsData | null>(null);
  const [syncedAt, setSyncedAt] = useState<string>("initial");
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  // An open case takes the screen: the overview tiles step aside until it is closed.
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

  const handleQueueFilterSelect = (filter: QueueFilter) => {
    setActiveTab("messages");
    setQueueFilter(filter);
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      window.requestAnimationFrame(() => {
        document
          .getElementById("open-cases-panel")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  };

  const title =
    typeof stats?.responseNeeded === "number"
      ? `Customer Hub · ${stats.responseNeeded} awaiting reply`
      : "Customer Hub";

  return (
    <div className="space-y-5">
      <PageHead
        title={title}
        subtitle={
          <>
            <span>Amazon 24-hour buyer messaging</span>
            <Sep />
            <span className="font-mono text-[10.5px] uppercase tracking-wider text-ink-3">
              Mail-driven queue · Seller Central cross-check
            </span>
          </>
        }
        actions={
          <>
            <PeriodFilter value={period} onChange={setPeriod} />
            <StoreFilter value={storeFilter} onChange={setStoreFilter} />
            <Btn
              icon={<RefreshCw size={13} />}
              onClick={syncNow}
              loading={syncing}
            >
              {syncing ? "Refreshing…" : "Refresh view"}
            </Btn>
            <WalmartSyncButton />
            <WalmartCaseModal />
          </>
        }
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

      {/* KPI tiles: 3 live queue drill-down tiles + 3 plain no-source tiles */}
      {!openCaseId && (
      <HubStatsCards
        period={period}
        store={storeFilter}
        stats={stats}
        activeTab={activeTab}
        activeQueueFilter={queueFilter}
        onQueueFilterSelect={handleQueueFilterSelect}
        onCardClick={(tab: string, history?: boolean) => {
          setActiveTab(tab);
          if (history) setPeriod(365);
        }}
      />
      )}

      {/* Tabs — Messages opens with OpenCasesPanel as primary block */}
      <CustomerHubTabs
        activeTab={activeTab}
        onTabChange={setActiveTab}
        counts={{
          messages: stats ? stats.responseNeeded : undefined,
          atoz: stats?.activeAtoz ?? null,
          chargebacks: stats?.activeChargebacks ?? null,
          feedback: stats?.newFeedback ?? null,
        }}
        messagesContent={
          <MessagesTab
            period={period}
            storeFilter={storeFilter}
            queueFilter={queueFilter}
            onQueueFilterChange={setQueueFilter}
          />
        }
        atozContent={
          <AtozTab
            key={`atoz-${period}-${storeFilter}-${syncedAt}`}
            period={period}
            store={storeFilter}
          />
        }
        chargebacksContent={
          <ChargebacksTab
            key={`cb-${period}-${storeFilter}-${syncedAt}`}
            period={period}
            store={storeFilter}
          />
        }
        feedbackContent={<FeedbackTab key={syncedAt} />}
      />

      {/* Collapsible historical losses summary */}
      <LossesDashboard
        key={`${period}-${storeFilter}-${syncedAt}`}
        period={period}
        store={storeFilter}
      />
    </div>
  );
}
