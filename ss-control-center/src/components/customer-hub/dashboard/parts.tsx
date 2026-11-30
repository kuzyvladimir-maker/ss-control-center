"use client";

/** Small shared pieces of the Customer Hub dashboard. */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";

/** A white block on the page's beige, as everywhere in the hub. */
export function Panel({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <section aria-label={label} className={cn("min-w-0 rounded-xl border border-rule bg-surface", className)}>
      {children}
    </section>
  );
}

export function BlockLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <h3 className={cn("font-mono text-[10.5px] uppercase tracking-[0.14em] text-ink-3", className)}>{children}</h3>;
}

export type Direction = "up-good" | "up-bad" | "neutral";

/**
 * Change against the period before: an arrow and the size of the change.
 * Nothing is drawn when that period is not on record.
 */
export function Delta({ value, previous, format, direction = "neutral", className }: { value: number; previous: number | null; format: (abs: number) => string; direction?: Direction; className?: string }) {
  if (previous === null) return null;
  const diff = value - previous;
  if (Math.abs(diff) < 1e-9) return <span className={cn("text-ink-3", className)}>no change</span>;
  const up = diff > 0;
  const good = direction === "neutral" ? null : direction === "up-good" ? up : !up;
  const Icon = up ? ArrowUp : ArrowDown;
  return (
    <span className={cn("inline-flex items-center gap-0.5 font-medium tabular", good === null ? "text-ink-2" : good ? "text-green" : "text-destructive", className)}>
      <Icon size={12} strokeWidth={2.5} aria-hidden />
      <span className="sr-only">{up ? "up" : "down"} </span>
      {format(Math.abs(diff))}
    </span>
  );
}

/** Size of an element, for charts drawn in real pixels. 0 × 0 until measured. */
export function useSize<T extends HTMLElement>(): [React.RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const width = Math.round(el.clientWidth);
      const height = Math.round(el.clientHeight);
      setSize((cur) => (cur.width === width && cur.height === height ? cur : { width, height }));
    };
    // Once before the first paint, then on every change of the block's size.
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

/** Chart inks: one accent from the brand palette, one neutral. */
export const ACCENT = "var(--green-mid)";
export const NEUTRAL = "var(--silver)";
