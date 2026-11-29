"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

interface ScreenQueue {
  readStatus?: string;
  coverage?: { expected: number; read: number } | null;
  errors?: { account: string; error: string }[];
  collector?: string | null;
  source?: string;
  evidenceRef?: string | null;
  state: string;
  stale: boolean;
  reason: string | null;
  lastSuccessfulCheckAt: string | null;
  metrics: {
    unread: number | null;
    responseNeeded: number | null;
    overSla: number | null;
    reportedUnresolved: number | null;
  };
  threads: { order: string; buyer: string }[];
}

const REFRESH_INTERVAL_MS = 120_000;

function formatEt(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export default function ScreenQueuePanel() {
  const [data, setData] = useState<ScreenQueue | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const load = () =>
      fetch("/api/customer-hub/screen-inbox", { cache: "no-store" })
        .then(async (r) => {
          if (!r.ok) throw Error("Screen source unavailable");
          return r.json();
        })
        .then((d: ScreenQueue) => {
          if (active) {
            setData(d);
            setError(null);
          }
        })
        .catch(() => {
          if (active) {
            setData((previous) =>
              previous
                ? {
                    ...previous,
                    state: "unknown",
                    stale: true,
                    metrics: {
                      unread: null,
                      responseNeeded: null,
                      overSla: null,
                      reportedUnresolved: null,
                    },
                    threads: [],
                  }
                : null
            );
            setError("Screen source unavailable");
          }
        });
    void load();
    window.addEventListener("cs-mail-refresh", load);
    const timer = setInterval(load, REFRESH_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("cs-mail-refresh", load);
    };
  }, []);

  const isFresh = Boolean(data && !data.stale && !error && data.state === "fresh");
  const isPartial = data?.readStatus === "partial";
  const countDisplay =
    !error && data && !data.stale && typeof data.metrics.responseNeeded === "number"
      ? String(data.metrics.responseNeeded)
      : "unverified";

  const stateLabel = error
    ? "Unavailable"
    : !data
      ? "Loading"
      : data.stale || data.state === "stale"
        ? "Stale"
        : data.state === "fresh"
          ? isPartial
            ? "Partial"
            : "Fresh"
          : "Unverified";

  const detailNote =
    error ||
    (data?.stale ? data.reason : null) ||
    (isPartial && data?.coverage
      ? `Partial screen read: ${data.coverage.read} of ${data.coverage.expected} threads`
      : null) ||
    (data?.errors && data.errors.length > 0 ? data.errors[0].error : null);

  return (
    <section
      aria-label="Seller Central cross-check"
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 rounded-lg border border-rule bg-surface-tint px-4 py-2.5 text-xs text-ink-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-ink">
          Seller Central cross-check
        </span>
        <span
          className={cn(
            "inline-flex items-center rounded px-2 py-0.5 text-[11px] font-medium",
            isFresh && !isPartial
              ? "bg-green-soft text-green-ink"
              : data?.stale || isPartial || error
                ? "bg-warn-tint text-warn-strong"
                : "bg-bg-elev text-ink-3"
          )}
        >
          {stateLabel}
        </span>
        {detailNote && (
          <span className="text-ink-3">
            · {detailNote}
            {isPartial && data?.errors && data.errors.length > 0 && detailNote !== data.errors[0].error
              ? ` (${data.errors.map((e) => e.error).join("; ")})`
              : ""}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular">
        <span>
          Last snapshot:{" "}
          <strong className="font-medium text-ink">
            {formatEt(data?.lastSuccessfulCheckAt)}
          </strong>
        </span>
        <span>
          Count:{" "}
          <strong
            className={cn(
              "font-semibold",
              countDisplay === "unverified" ? "text-ink-3" : "text-ink"
            )}
          >
            {countDisplay}
          </strong>
        </span>
      </div>
    </section>
  );
}
