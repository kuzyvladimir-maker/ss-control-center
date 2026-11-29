"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Clock,
  CreditCard,
  MessageSquare,
  Scale,
  Star,
} from "lucide-react";
import { KpiCard } from "@/components/kit";
import type { QueueFilter } from "./OpenCasesPanel";

export interface HubStatsData {
  responseNeeded: number | null;
  overSla: number | null;
  dueUnder6h: number | null;
  urgentMessages: number | null;
  activeAtoz: number | null;
  activeChargebacks: number | null;
  newFeedback: number | null;
  queue?: { stale?: boolean; reason?: string | null } | null;
  errors?: Record<string, string>;
  metadata?: Record<
    string,
    {
      storedTotal: number | null;
      latestStoredAt?: string | null;
      definition: string;
    } | null
  >;
}

interface HubStatsCardsProps {
  period?: number;
  store?: string;
  stats?: HubStatsData | null;
  activeTab?: string;
  activeQueueFilter?: QueueFilter;
  onQueueFilterSelect?: (filter: QueueFilter) => void;
  onCardClick?: (tabKey: string, history?: boolean) => void;
}

const REFRESH_INTERVAL_MS = 120_000;

export default function HubStatsCards({
  period = 30,
  store = "all",
  stats: externalStats,
  activeTab = "messages",
  activeQueueFilter = "all",
  onQueueFilterSelect,
  onCardClick,
}: HubStatsCardsProps) {
  const [fetchedStats, setFetchedStats] = useState<HubStatsData | null>(null);

  useEffect(() => {
    if (externalStats !== undefined) return;
    let active = true;
    const params = new URLSearchParams({
      period: String(period),
      store,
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
          setFetchedStats({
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
          setFetchedStats({
            responseNeeded: null,
            overSla: null,
            dueUnder6h: null,
            urgentMessages: null,
            activeAtoz: null,
            activeChargebacks: null,
            newFeedback: null,
            errors: { all: "Counters unavailable; refresh to retry" },
          });
        });
    window.addEventListener("cs-mail-refresh", refresh);
    void refresh();
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("cs-mail-refresh", refresh);
    };
  }, [period, store, externalStats]);

  const s = externalStats !== undefined ? externalStats : fetchedStats;
  const loading = s === null;
  const stale = Boolean(s?.queue?.stale);

  const renderQueueValue = (
    value: number | null | undefined,
    staleTone: "danger" | "warn" = "danger"
  ) => {
    if (typeof value === "number") return value;
    if (loading) {
      return (
        <span className="text-base font-medium tracking-normal text-ink-3">
          Loading…
        </span>
      );
    }
    return (
      <span
        className={`text-base font-semibold tracking-normal ${
          staleTone === "danger" ? "text-destructive" : "text-warn-strong"
        }`}
      >
        {stale ? "Stale source" : "Unavailable"}
      </span>
    );
  };

  const renderNoSourceValue = (value: number | null | undefined) => {
    if (typeof value === "number") return value;
    return (
      <span className="text-sm font-medium tracking-normal text-ink-3">
        No data source
      </span>
    );
  };

  const archiveChipLabel = (
    key: "atoz" | "chargebacks" | "feedback",
    fallback: string
  ) => {
    const total = s?.metadata?.[key]?.storedTotal;
    if (typeof total === "number" && total > 0) {
      return `Archive (${total} saved) · open tab`;
    }
    return fallback;
  };

  const queueTiles = [
    {
      key: "all" as const,
      label: "Awaiting reply",
      value: renderQueueValue(s?.responseNeeded, "danger"),
      icon: <MessageSquare size={14} />,
      iconVariant:
        (s?.responseNeeded ?? 0) > 0 ? ("warn" as const) : ("default" as const),
      chips:
        typeof s?.responseNeeded === "number"
          ? (s.urgentMessages ?? 0) > 0
            ? [{ label: `${s.urgentMessages} urgent`, variant: "urgent" as const }]
            : [{ label: "View open cases", variant: "ok" as const }]
          : stale
            ? [{ label: "Mail check needed", variant: "urgent" as const }]
            : undefined,
    },
    {
      key: "overdue" as const,
      label: "Overdue",
      value: renderQueueValue(s?.overSla, "danger"),
      icon: <AlertTriangle size={14} />,
      iconVariant:
        (s?.overSla ?? 0) > 0 ? ("danger" as const) : ("default" as const),
      chips:
        typeof s?.overSla === "number"
          ? s.overSla > 0
            ? [{ label: "Past 24h Amazon limit", variant: "urgent" as const }]
            : [{ label: "Within 24h SLA", variant: "ok" as const }]
          : undefined,
    },
    {
      key: "due_under_6h" as const,
      label: "Due in under 6 h",
      value: renderQueueValue(s?.dueUnder6h, "warn"),
      icon: <Clock size={14} />,
      iconVariant:
        (s?.dueUnder6h ?? 0) > 0 ? ("warn" as const) : ("default" as const),
      chips:
        typeof s?.dueUnder6h === "number"
          ? s.dueUnder6h > 0
            ? [{ label: "Filter due soon", variant: "urgent" as const }]
            : [{ label: "None due < 6 h", variant: "neutral" as const }]
          : undefined,
    },
  ];

  const manualTiles = [
    {
      key: "atoz" as const,
      label: "A-to-Z claims",
      value: renderNoSourceValue(s?.activeAtoz),
      icon: <Scale size={14} />,
      hasHistory: (s?.metadata?.atoz?.storedTotal ?? 0) > 0,
      chips: [
        {
          label: archiveChipLabel("atoz", "No live feed · manual records"),
          variant: "neutral" as const,
        },
      ],
    },
    {
      key: "chargebacks" as const,
      label: "Chargebacks",
      value: renderNoSourceValue(s?.activeChargebacks),
      icon: <CreditCard size={14} />,
      hasHistory: (s?.metadata?.chargebacks?.storedTotal ?? 0) > 0,
      chips: [
        {
          label: archiveChipLabel("chargebacks", "No live feed · archive only"),
          variant: "neutral" as const,
        },
      ],
    },
    {
      key: "feedback" as const,
      label: "Feedback",
      value: renderNoSourceValue(s?.newFeedback),
      icon: <Star size={14} />,
      hasHistory: false,
      chips: [
        {
          label: archiveChipLabel("feedback", "No live feed · manual records"),
          variant: "neutral" as const,
        },
      ],
    },
  ];

  return (
    <div className="space-y-3">
      {Object.values(s?.errors || {}).map((e) => (
        <p key={e} role="alert" className="text-sm text-destructive">
          {e}
        </p>
      ))}

      {/* Primary Amazon 24-hour queue KPIs */}
      <div className="grid gap-3 sm:grid-cols-3">
        {queueTiles.map((tile) => (
          <KpiCard
            key={tile.key}
            label={tile.label}
            value={tile.value}
            icon={tile.icon}
            iconVariant={tile.iconVariant}
            chips={tile.chips}
            active={
              activeTab === "messages" && activeQueueFilter === tile.key
            }
            onClick={() => {
              if (onQueueFilterSelect) {
                onQueueFilterSelect(tile.key);
              } else {
                onCardClick?.("messages");
              }
            }}
          />
        ))}
      </div>

      {/* Secondary tabs with no live Seller Central data source */}
      <div className="grid gap-3 sm:grid-cols-3">
        {manualTiles.map((tile) => (
          <KpiCard
            key={tile.key}
            label={tile.label}
            value={tile.value}
            icon={tile.icon}
            iconVariant="default"
            chips={tile.chips}
            active={activeTab === tile.key}
            onClick={() => onCardClick?.(tile.key, tile.hasHistory)}
          />
        ))}
      </div>
    </div>
  );
}
