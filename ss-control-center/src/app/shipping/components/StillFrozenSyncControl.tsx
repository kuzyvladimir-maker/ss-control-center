"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, Send } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  normalizeStillFrozenOrderNumber,
  resolveStillFrozenSyncDisplay,
  type StillFrozenTrackingSyncStatus,
} from "@/lib/shipping/still-frozen-sync";

interface StillFrozenSyncControlProps {
  orderNumber: string;
  compact?: boolean;
  /** When true (e.g. archive search rows), wait for operator click before calling the live bridge. */
  lazy?: boolean;
}

export function StillFrozenSyncControl({
  orderNumber,
  compact = false,
  lazy = false,
}: StillFrozenSyncControlProps) {
  const validOrderNumber = normalizeStillFrozenOrderNumber(orderNumber);
  const [status, setStatus] = useState<StillFrozenTrackingSyncStatus | null>(null);
  const [loading, setLoading] = useState(!lazy && Boolean(validOrderNumber));
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState(!lazy);

  const loadStatus = useCallback(
    async (signal?: AbortSignal) => {
      if (!validOrderNumber) return;
      setRequested(true);
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/shipping/still-frozen-sync?orderNumber=${encodeURIComponent(validOrderNumber)}`,
          { cache: "no-store", signal },
        );
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            (data && typeof data.error === "string" && data.error) ||
              `Status check failed (HTTP ${res.status})`,
          );
        }
        setStatus(data as StillFrozenTrackingSyncStatus);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : "Could not check Shopify sync");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [validOrderNumber],
  );

  useEffect(() => {
    if (lazy || !validOrderNumber) return;
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [lazy, validOrderNumber, loadStatus]);

  const handleSync = useCallback(
    async (mode: "push_now" | "reconcile_only") => {
      if (!validOrderNumber) return;
      setRequested(true);
      setSyncing(true);
      setError(null);
      try {
        const payload =
          mode === "reconcile_only"
            ? { orderNumber: validOrderNumber, push: false, ignoreGrace: false, reconcileOnly: true }
            : { orderNumber: validOrderNumber, push: true, ignoreGrace: true, reconcileOnly: false };
        const res = await fetch("/api/shipping/still-frozen-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            (data && typeof data.error === "string" && data.error) ||
              `Shopify sync failed (HTTP ${res.status})`,
          );
        }
        setStatus(data as StillFrozenTrackingSyncStatus);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Shopify sync failed");
      } finally {
        setSyncing(false);
      }
    },
    [validOrderNumber],
  );

  if (!validOrderNumber) return null;

  const wrapperClass = cn(
    "inline-flex flex-wrap items-center gap-1.5",
    compact ? "text-[length:var(--ship-sub)]" : "text-[length:var(--ship-badge)]",
  );

  if (!requested) {
    return (
      <span className={wrapperClass}>
        <button
          type="button"
          onClick={() => void loadStatus()}
          className="inline-flex items-center gap-1 rounded border border-rule bg-surface px-2 py-0.5 font-medium text-ink-2 hover:bg-surface-tint hover:text-ink"
        >
          <RefreshCw size={11} />
          Check Shopify sync
        </button>
      </span>
    );
  }

  if (loading && !status) {
    return (
      <span className={cn(wrapperClass, "text-ink-3")}>
        <Loader2 size={11} className="animate-spin" />
        Checking Shopify sync…
      </span>
    );
  }

  if (!status && error) {
    return (
      <span className={wrapperClass}>
        <span className="inline-flex items-center gap-1 rounded border border-warn-strong/40 bg-warn-tint px-2 py-0.5 text-warn-strong">
          <AlertTriangle size={11} />
          Shopify sync status unavailable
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

  const display = resolveStillFrozenSyncDisplay(status);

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

  if (display.kind === "permission_blocked" || display.kind === "hold_or_error") {
    return (
      <span className={wrapperClass}>
        <span className="inline-flex items-center gap-1 rounded border border-danger/50 bg-danger-tint px-2 py-0.5 font-medium text-danger">
          <AlertTriangle size={12} />
          {display.label}
        </span>
        {display.showPushNow && (
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleSync("push_now")}
            className="inline-flex items-center gap-1 rounded border border-rule bg-surface px-2 py-0.5 font-medium text-ink hover:bg-surface-tint disabled:opacity-50"
          >
            {syncing ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
            Retry sync
          </button>
        )}
        {error && <span className="text-danger">{error}</span>}
      </span>
    );
  }

  if (display.kind === "cancelled") {
    return (
      <span className={wrapperClass}>
        <span className="inline-flex items-center gap-1 rounded border border-rule bg-surface-tint px-2 py-0.5 text-ink-2">
          <AlertTriangle size={11} />
          {display.label}
        </span>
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
          title="Push tracking and carrier to Shopify immediately without waiting for the void grace window"
          className="inline-flex items-center gap-1 rounded border border-green/40 bg-surface px-2 py-0.5 font-medium text-green-ink hover:bg-green-soft/30 disabled:opacity-50"
        >
          {syncing ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}
          {syncing ? "Syncing…" : "Sync to Shopify now"}
        </button>
      )}
      {error && <span className="text-danger">{error}</span>}
    </span>
  );
}
