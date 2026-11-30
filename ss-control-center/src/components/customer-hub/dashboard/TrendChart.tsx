"use client";

/**
 * Buyer messages over the period: one column per day (per week on a quarter),
 * the part about a problem with the order in the accent, the rest neutral.
 * Hand-drawn SVG in real pixels. A column opens that day in the History.
 */
import { useState } from "react";
import type { SeriesBucket } from "@/lib/customer-hub/hub-dashboard";
import { ACCENT, NEUTRAL, useSize } from "./parts";
import { dayLabel, dayLabelLong, rangeLabel } from "./format";

/** The chart fills its block; this is the least it needs. */
const MIN_HEIGHT = 132;
const TOP = 20;
const BOTTOM = 20;
/** Room for the scale's figures, so they never sit on a column. */
const LEFT = 16;
const GAP = 2;
/** Width of the hover note. */
const TIP = 148;

/** A column with a rounded data-end and a square foot. */
function column(x: number, y: number, w: number, h: number, round: boolean): string {
  const r = round ? Math.min(3, w / 2, h) : 0;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** The scale's top: the peak, rounded up to an even number so the half-way line is whole. */
const scaleTop = (peak: number) => Math.max(4, peak + (peak % 2));

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function TrendChart({ series, firstDay, onOpen }: { series: SeriesBucket[]; firstDay: string | null; onOpen: (bucket: SeriesBucket) => void }) {
  const [ref, size] = useSize<HTMLDivElement>();
  const width = size.width;
  const HEIGHT = Math.max(MIN_HEIGHT, size.height);
  const PLOT = HEIGHT - TOP - BOTTOM;
  const [hover, setHover] = useState<number | null>(null);
  const n = series.length;
  const peak = Math.max(0, ...series.map((b) => b.messages));
  const top = scaleTop(peak);
  const band = n ? Math.max(0, width - LEFT) / n : 0;
  const bar = Math.max(2, Math.min(24, band - (band >= 10 ? 4 : 2)));
  const y = (v: number) => TOP + PLOT - (v / top) * PLOT;
  const peakIndex = peak > 0 ? series.findIndex((b) => b.messages === peak) : -1;
  // Days before the first message on record are not zeros — the hub was not reading mail yet.
  const blank = firstDay ? series.findIndex((b) => b.to >= firstDay) : 0;
  const weekly = n > 0 && series[n - 1].from !== series[n - 1].to;
  const ticks = n ? [...new Set([0, Math.floor((n - 1) / 2), n - 1])] : [];
  const tip = hover !== null ? series[hover] : null;
  const total = series.reduce((s, b) => s + b.messages, 0);

  return (
    <div ref={ref} className="relative h-full" style={{ minHeight: MIN_HEIGHT }}>
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="group" aria-label={`Buyer messages ${weekly ? "per week" : "per day"}: ${total} in the period, at most ${peak} in one ${weekly ? "week" : "day"}`} className="absolute inset-0 block overflow-visible">
          {blank > 0 && <rect x={LEFT} y={TOP} width={blank * band} height={PLOT} fill="var(--bg-elev)" opacity={0.55} />}
          {/* Recessive scale: the foot, the half and the top. */}
          {[top, top / 2].map((v) => (
            <g key={v}>
              <line x1={0} x2={width} y1={y(v)} y2={y(v)} stroke="var(--rule)" strokeWidth={1} />
              <text x={0} y={y(v) - 4} className="fill-ink-4 text-[10px] tabular">
                {v}
              </text>
            </g>
          ))}
          <line x1={0} x2={width} y1={y(0)} y2={y(0)} stroke="var(--rule-strong)" strokeWidth={1} />

          {series.map((b, i) => {
            const x = LEFT + i * band + (band - bar) / 2;
            const other = b.messages - b.complaints;
            const hComplaints = (b.complaints / top) * PLOT;
            const hOtherRaw = (other / top) * PLOT;
            const split = b.complaints > 0 && other > 0 && hOtherRaw > GAP + 1 ? GAP : 0;
            const hOther = hOtherRaw - split;
            const label = `${weekly ? rangeLabel(b.from, b.to) : dayLabelLong(b.from)}: ${plural(b.messages, "message")}, ${b.complaints} about a problem`;
            return (
              <g
                key={b.from}
                role="button"
                tabIndex={0}
                aria-label={label}
                className="cursor-pointer outline-none"
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover((h) => (h === i ? null : h))}
                onFocus={() => setHover(i)}
                onBlur={() => setHover((h) => (h === i ? null : h))}
                onClick={() => onOpen(b)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpen(b);
                  }
                }}
              >
                <rect x={LEFT + i * band} y={0} width={band} height={HEIGHT - BOTTOM} fill={hover === i ? "var(--bg-elev)" : "transparent"} opacity={hover === i ? 0.7 : 1} />
                {b.complaints > 0 && <path d={column(x, y(b.complaints), bar, hComplaints, other === 0)} fill={ACCENT} />}
                {other > 0 && <path d={column(x, y(b.messages), bar, hOther, true)} fill={NEUTRAL} />}
              </g>
            );
          })}

          {/* One direct label: the busiest column. */}
          {peakIndex >= 0 && hover === null && (
            <text x={LEFT + peakIndex * band + band / 2} y={y(peak) - 5} textAnchor="middle" className="fill-ink-2 text-[11px] font-semibold tabular">
              {peak}
            </text>
          )}

          {ticks.map((i, k) => (
            <text key={i} x={k === 0 ? LEFT : k === ticks.length - 1 ? width : LEFT + i * band + band / 2} y={HEIGHT - 5} textAnchor={k === 0 ? "start" : k === ticks.length - 1 ? "end" : "middle"} className="fill-ink-3 text-[10.5px] tabular">
              {weekly && k === ticks.length - 1 ? rangeLabel(series[i].from, series[i].to) : dayLabel(series[i].from)}
            </text>
          ))}
          {blank > 0 && blank * band > 116 && (
            <text x={LEFT + (blank * band) / 2} y={TOP + PLOT * 0.28 + 4} textAnchor="middle" className="fill-ink-3 text-[11px]">
              no mail before {dayLabel(firstDay as string)}
            </text>
          )}
        </svg>
      )}

      {tip && hover !== null && (
        // Beside the column it describes, never on top of it.
        <div role="status" className="pointer-events-none absolute top-0 z-10 rounded-lg border border-rule-strong bg-surface px-2.5 py-1.5 shadow-[0_4px_14px_rgba(21,32,27,0.10)]" style={{ width: TIP, left: LEFT + (hover + 1) * band + 6 + TIP <= width ? LEFT + (hover + 1) * band + 6 : Math.max(0, LEFT + hover * band - 6 - TIP) }}>
          <div className="text-[11px] text-ink-3">{weekly ? rangeLabel(tip.from, tip.to) : dayLabelLong(tip.from)}</div>
          <div className="mt-0.5 text-[13px] font-semibold tabular text-ink">{plural(tip.messages, "message")}</div>
          <div className="flex items-center gap-1.5 text-[12px] tabular text-ink-2">
            <i aria-hidden className="h-[3px] w-2.5 rounded-full" style={{ background: ACCENT }} />
            {tip.complaints} about a problem
          </div>
        </div>
      )}
    </div>
  );
}
