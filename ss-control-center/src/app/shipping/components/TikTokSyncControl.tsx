"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, Send } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  resolveTikTokSyncDisplay,
  type TikTokTrackingSyncStatus,
} from "@/lib/shipping/tiktok-sync";

interface TikTokSyncControlProps {
  orderNumber: string;
  compact?: boolean;
}

export function TikTokSyncControl({ orderNumber, compact = false }: TikTokSyncControlProps) {
  const [status, setStatus] = useState<TikTokTrackingSyncStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/shipping/tiktok-sync?orderNumber=${encodeURIComponent(orderNumber)}`,
          { cache: "no-store", signal },
        );
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            (data && typeof data.error === "string" && data.error) ||
              `Status check failed (HTTP ${res.status})`,
          );
        }
        setStatus(data as TikTokTrackingSyncStatus);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : "Could not check TikTok Shop sync");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [orderNumber],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [loadStatus]);

  const handleSync = useCallback(
    async (mode: "push_now" | "reconcile_only") => {
      setSyncing(true);
      setError(null);
      try {
        const payload =
          mode === "reconcile_only"
            ? { orderNumber, push: false, ignoreGrace: false, reconcileOnly: true }
            : { orderNumber, push: true, ignoreGrace: true, reconcileOnly: false };
        const res = await fetch("/api/shipping/tiktok-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            (data && typeof data.error === "string" && data.error) ||
              `TikTok sync failed (HTTP ${res.status})`,
          );
        }
        setStatus(data as TikTokTrackingSyncStatus);
      } catch (err) {
        setError(err instanceof Error ? err.message : "TikTok sync failed");
      } finally {
        setSyncing(false);
      }
    },
    [orderNumber],
  );

  const wrapperClass = cn(
    "inline-flex flex-wrap items-center gap-1.5",
    compact ? "text-[length:var(--ship-sub)]" : "text-[length:var(--ship-badge)]",
  );

  if (loading && !status) {
    return (
      <span className={cn(wrapperClass, "text-ink-3")}>
        <Loader2 size={11} className="animate-spin" />
        Checking TikTok Shop sync…
      </span>
    );
  }

  if (!status && error) {
    return (
      <span className={wrapperClass}>
        <span className="inline-flex items-center gap-1 rounded border border-warn-strong/40 bg-warn-tint px-2 py-0.5 text-warn-strong">
          <AlertTriangle size={11} />
          TikTok Shop status unavailable
        </span>
        <button
          type="button"
          onClick={() => void loadStatus()}
          className="inline-flex items-center gap-1 rounded border border-rule bg-surface px-2 py-0.5 font-medium text-ink hover:bg-surface-tint"
        >
          <RefreshCw size={11} />
          Retry
        </button>
        <span className="text-danger">{error}</span>
      </span>
    );
  }

  const display = resolveTikTokSyncDisplay(status);

  if (display.kind === "pending") {
    return (
      <span className={wrapperClass}>
        <span className="inline-flex items-center gap-1 rounded border border-warn-strong/40 bg-warn-tint px-2 py-0.5 font-medium text-warn-strong">
          <Clock size={12} />
          {display.label}
        </span>
        <button
          type="button"
          disabled={syncing}
          onClick={() => void handleSync("reconcile_only")}
          className="inline-flex items-center gap-1 rounded border border-rule bg-surface px-2 py-0.5 font-medium text-ink hover:bg-surface-tint disabled:opacity-50"
        >
          {syncing ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
          Re-check
        </button>
        {error && <span className="text-danger">{error}</span>}
      </span>
    );
  }

  if (display.kind === "synced" || display.kind === "external") {
    return (
      <span
        className={cn(
          wrapperClass,
          "rounded border border-green/40 bg-green-soft/30 px-2 py-0.5 font-medium text-green-ink",
        )}
      >
        <CheckCircle2 size={12} />
        {display.label}
      </span>
    );
  }

  if (display.kind === "hold_or_error") {
    return (
      <span className={wrapperClass}>
        <span className="inline-flex items-center gap-1 rounded border border-warn-strong/50 bg-warn-tint px-2 py-0.5 font-medium text-warn-strong">
          <AlertTriangle size={12} />
          {display.label}
        </span>
        {error && <span className="text-danger">{error}</span>}
      </span>
    );
  }

  return (
    <span className={wrapperClass}>
      <span className="inline-flex items-center gap-1 rounded border border-rule bg-surface-tint px-2 py-0.5 text-ink-2">
        <Clock size={11} />
        {display.label}
      </span>
      {display.showPushNow && (
        <button
          type="button"
          disabled={syncing}
          onClick={() => void handleSync("push_now")}
          title="Push tracking and carrier to TikTok Shop immediately without waiting for the 2-minute void window"
          className="inline-flex items-center gap-1 rounded border border-green/40 bg-surface px-2 py-0.5 font-medium text-green-ink hover:bg-green-soft/30 disabled:opacity-50"
        >
          {syncing ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}
          {syncing ? "Syncing…" : "Sync to TikTok now"}
        </button>
      )}
      {error && <span className="text-danger">{error}</span>}
    </span>
  );
}
