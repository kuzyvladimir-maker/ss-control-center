"use client";

/**
 * The section bar of Customer Hub: one compact row instead of a grid of
 * plaques (owner, 2026-11-29: the hub opens on a dashboard, then the cases
 * that wait, then the history). The three everyday sections come first; the
 * rarely used archives sit after a divider in a quieter voice. On a phone the
 * row scrolls sideways.
 */
import { cn } from "@/lib/utils";

export interface HubTab {
  key: string;
  title: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  /** A number is shown as a badge when above zero; null = the source is unavailable; undefined = no badge. */
  count?: number | null;
  /** The count is something the owner must act on. */
  urgent?: boolean;
  /** A rarely used section: after the divider, in a quieter voice. */
  secondary?: boolean;
}

export default function CustomerHubTabs({ tabs, activeTab, onTabChange }: { tabs: HubTab[]; activeTab: string; onTabChange: (tab: string) => void }) {
  const firstSecondary = tabs.findIndex((t) => t.secondary);
  return (
    <div role="tablist" aria-label="Customer Hub sections" className="flex items-center gap-1 overflow-x-auto rounded-xl border border-rule bg-surface p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {tabs.map((t, i) => {
        const Icon = t.icon;
        const active = t.key === activeTab;
        const unknown = t.count === null;
        const showBadge = unknown || (typeof t.count === "number" && t.count > 0);
        return (
          <div key={t.key} className="flex shrink-0 items-center gap-1">
            {i === firstSecondary && i > 0 && <span aria-hidden className="mx-1.5 h-5 w-px bg-rule" />}
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onTabChange(t.key)}
              className={cn(
                "inline-flex h-9 items-center gap-2 rounded-lg px-3.5 text-[13.5px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-green-soft2",
                active ? "bg-green font-semibold text-green-cream" : cn("font-medium hover:bg-bg-elev hover:text-ink", t.secondary ? "text-ink-3" : "text-ink-2"),
              )}
            >
              <Icon size={15} strokeWidth={1.8} />
              {t.title}
              {showBadge && (
                <span
                  className={cn(
                    "inline-flex h-[19px] min-w-[19px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
                    active ? "bg-white/20 text-green-cream" : unknown ? "bg-danger-tint text-destructive" : t.urgent ? "bg-warn-tint text-warn-strong" : "bg-bg-elev text-ink-2",
                  )}
                  title={unknown ? "This count is unavailable right now" : undefined}
                >
                  {unknown ? "!" : t.count}
                </span>
              )}
            </button>
          </div>
        );
      })}
    </div>
  );
}
