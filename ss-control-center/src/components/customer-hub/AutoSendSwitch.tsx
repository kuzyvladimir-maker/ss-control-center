"use client";

/**
 * The owner's auto-send switch (2026-11-29).
 *
 * On: a reply approved with "Approve and send" is typed and sent in Seller
 * Central by the sender on the account's VPS. Off: nothing is sent by anything
 * but the owner — it is also the emergency stop. One switch for the whole hub;
 * every place that shows it stays in step through a window event.
 */
import { useCallback, useEffect, useState } from "react";
import { cn } from "@/lib/utils";

export interface AutoSendState {
  enabled: boolean;
  /** The sender on the VPS side checked in recently and is set to really send. */
  executorLive: boolean;
  /** Outside the sender's working hours (8 AM–10 PM Eastern): approved replies wait for the morning. */
  nightPause?: boolean;
  executorSeenAt: string | null;
  executorMode: string | null;
  changedAt: string | null;
  changedBy: string | null;
  /** The signed-in user is the owner and may flip the switch. */
  canChange?: boolean;
}

const EVENT = "cs-auto-send-changed";

export function useAutoSend(initial?: AutoSendState | null) {
  const [state, setState] = useState<AutoSendState | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/customer-hub/auto-send", { cache: "no-store" });
      const body = await res.json();
      if (res.ok) setState(body as AutoSendState);
    } catch {
      /* the switch keeps its last known state */
    }
  }, []);

  useEffect(() => {
    void load();
    const onChange = (e: Event) => {
      const next = (e as CustomEvent<AutoSendState | undefined>).detail;
      if (next) setState(next);
      else void load();
    };
    window.addEventListener(EVENT, onChange);
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      window.removeEventListener(EVENT, onChange);
      clearInterval(timer);
    };
  }, [load]);

  const set = useCallback(async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/customer-hub/auto-send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setState(body as AutoSendState);
      window.dispatchEvent(new CustomEvent(EVENT, { detail: body }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The switch did not change");
    } finally {
      setBusy(false);
    }
  }, []);

  return { state, busy, error, set, reload: load };
}

/** What the switch means right now, in one line. */
export function autoSendLine(state: AutoSendState | null): string {
  if (!state) return "";
  if (!state.enabled) return "Off — nothing is sent from here; you paste approved replies into Seller Central.";
  if (state.nightPause) return "On — the sender works 8 AM to 10 PM Eastern; replies approved now go out after 8 AM.";
  if (state.executorLive) return "On — the VPS agent sends replies you approve with “Approve and send”.";
  return "On, but the sender on the VPS is not on duty yet — replies approved for sending wait in the queue.";
}

export default function AutoSendSwitch({
  state,
  busy,
  canChange,
  onChange,
  compact,
}: {
  state: AutoSendState | null;
  busy: boolean;
  canChange: boolean;
  onChange: (enabled: boolean) => void;
  /** Label and state only, no explanation line. */
  compact?: boolean;
}) {
  if (!state) return null;
  const on = state.enabled;
  const night = on && Boolean(state.nightPause);
  const waiting = on && !night && !state.executorLive;
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Auto-send"
        disabled={busy || !canChange}
        title={canChange ? autoSendLine(state) : "Only the owner changes this"}
        onClick={() => onChange(!on)}
        className={cn(
          "relative inline-flex h-[22px] w-[40px] shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-green-soft2 disabled:cursor-not-allowed disabled:opacity-60",
          on ? (waiting ? "bg-warn" : "bg-green") : "bg-ink-4/60",
        )}
      >
        <span className={cn("inline-block size-[18px] rounded-full bg-white shadow-sm transition-transform", on ? "translate-x-[20px]" : "translate-x-[2px]")} />
      </button>
      <div className="min-w-0 leading-tight" title={autoSendLine(state)}>
        <div className="whitespace-nowrap text-[13px] font-semibold text-ink">
          Auto-send <span className={cn("font-medium", on ? (waiting ? "text-warn-strong" : "text-green") : "text-ink-3")}>{on ? "on" : "off"}</span>
        </div>
        {!compact && <div className={cn("mt-0.5 whitespace-nowrap text-[12px]", waiting ? "text-warn-strong" : "text-ink-3")}>{on ? (night ? "Night pause · sends from 8 AM ET" : waiting ? "Sender not on duty yet" : "VPS agent on duty") : "You send replies yourself"}</div>}
      </div>
    </div>
  );
}
