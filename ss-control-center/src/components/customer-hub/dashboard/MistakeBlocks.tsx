"use client";

/**
 * "Work on mistakes": what buyers complain about, which products draw the
 * complaints, and what repeats. All three count orders, not messages, and
 * each row opens its messages in the History. Lists scroll inside their block.
 */
import { cn } from "@/lib/utils";
import type { HubDashboardData, ProductStat } from "@/lib/customer-hub/hub-dashboard";
import type { HubHistoryFilter } from "@/lib/customer-hub/hub-history";
import { BlockLabel, Panel } from "./parts";
import { dollars } from "./format";

const ROW = "group w-full rounded-lg px-2 text-left transition-colors hover:bg-surface-tint focus:outline-none focus-visible:bg-surface-tint focus-visible:ring-2 focus-visible:ring-green-soft2";
const BLOCK = "flex min-h-0 flex-col xl:h-[284px]";
const SCROLL = "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2 max-xl:max-h-[300px]";

type Open = (filter: HubHistoryFilter) => void;

function Header({ title, note }: { title: string; note?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-4 pb-2 pt-3.5">
      <BlockLabel>{title}</BlockLabel>
      {note && <span className="shrink-0 text-[11.5px] tabular text-ink-3">{note}</span>}
    </div>
  );
}

/** Ranked bars: a problem with the order in the accent, a request or question neutral. */
export function TypesBlock({ data, onOpen }: { data: HubDashboardData; onOpen: Open }) {
  const { types, period } = data;
  const max = Math.max(1, ...types.map((t) => t.count));
  const hasNeutral = types.some((t) => t.group !== "problem");
  return (
    <Panel label="Complaint types" className={BLOCK}>
      <Header title="Complaint types" note="orders" />
      {types.length === 0 ? (
        <p className="px-4 pb-4 text-[13px] text-ink-3">No message of this period has a type yet.</p>
      ) : (
        <ul className={SCROLL}>
          {types.map((t) => (
            <li key={t.code}>
              <button type="button" onClick={() => onOpen({ from: period.from, to: period.to, type: t.code })} className={cn(ROW, "grid grid-cols-[minmax(0,50%)_minmax(0,1fr)_auto] items-center gap-2.5 py-[5px]")}>
                <span className={cn("truncate text-[13px]", t.group === "problem" ? "text-ink" : "text-ink-2")}>{t.label}</span>
                <span aria-hidden className="block h-2.5">
                  <span className={cn("block h-full min-w-[3px] rounded-r-[3px]", t.group === "problem" ? "bg-green-mid" : "bg-silver")} style={{ width: `${(t.count / max) * 100}%` }} />
                </span>
                <span className="min-w-[1.25rem] text-right text-[13px] font-semibold tabular text-ink">{t.count}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {types.length > 0 && hasNeutral && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-rule px-4 py-2 text-[11.5px] text-ink-3">
          <span className="inline-flex items-center gap-1.5">
            <i aria-hidden className="size-2 rounded-[2px] bg-green-mid" />
            problem with the order
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i aria-hidden className="size-2 rounded-[2px] bg-silver" />
            request or question
          </span>
        </div>
      )}
    </Panel>
  );
}

/** "Missing item ×2", or the two or three different problems by name. */
function problemsLine(p: ProductStat): string {
  const [first, ...rest] = p.problems;
  if (!first) return "";
  if (first.count >= 2) return `${first.label} ×${first.count}${rest.length ? ` + ${rest.length} more` : ""}`;
  const shown = p.problems.slice(0, 2).map((x) => x.label);
  return shown.join(", ") + (p.problems.length > 2 ? ` + ${p.problems.length - 2} more` : "");
}

export function ProductsBlock({ data, onOpen }: { data: HubDashboardData; onOpen: Open }) {
  const { products, period, volume } = data;
  const max = Math.max(1, ...products.map((p) => p.complaints));
  return (
    <Panel label="Products with complaints" className={BLOCK}>
      <Header title="Products with complaints" note={products.length ? `${volume.complaints} order${volume.complaints === 1 ? "" : "s"}` : undefined} />
      {products.length === 0 ? (
        <p className="px-4 pb-4 text-[13px] text-ink-3">No complaint about a product in this period.</p>
      ) : (
        <ul className={SCROLL}>
          {products.map((p) => (
            <li key={p.key}>
              <button type="button" title={p.title} onClick={() => onOpen({ from: period.from, to: period.to, q: p.asin || p.title })} className={cn(ROW, "block py-[5px]")}>
                <span className="grid grid-cols-[minmax(0,1fr)_64px_auto] items-center gap-2.5">
                  <span className="truncate text-[13px] font-medium text-ink">{p.title}</span>
                  <span aria-hidden className="block h-2.5">
                    <span className="block h-full min-w-[3px] rounded-r-[3px] bg-green-mid" style={{ width: `${(p.complaints / max) * 100}%` }} />
                  </span>
                  <span className="min-w-[1.25rem] text-right text-[13px] font-semibold tabular text-ink">{p.complaints}</span>
                </span>
                <span className="mt-px flex items-baseline gap-3 text-[11.5px] text-ink-3">
                  <span className="min-w-0 flex-1 truncate">
                    {p.productType && <span className={p.productType === "Frozen" ? "font-medium text-frozen" : "font-medium text-dry"}>{p.productType} · </span>}
                    {problemsLine(p)}
                  </span>
                  {p.orderValue !== null && <span className="shrink-0 tabular">{dollars(p.orderValue)}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/** What repeats, and the two cuts that explain it: storage type and shipping service. */
export function PatternsBlock({ data, onOpen }: { data: HubDashboardData; onOpen: Open }) {
  const { combos, storage, shipping, period } = data;
  const range = { from: period.from, to: period.to };
  const tagged = storage.frozen + storage.dry;
  const shipMax = Math.max(1, ...shipping.rows.map((r) => r.count));
  return (
    <Panel label="Where to fix first" className={cn(BLOCK, "lg:max-xl:col-span-2")}>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain max-xl:max-h-[420px]">
        <Header title="Repeats with one product" />
        {combos.length === 0 ? (
          <p className="px-4 pb-3 text-[13px] leading-snug text-ink-3">No problem came up twice with the same product.</p>
        ) : (
          <ul className="px-2 pb-1.5">
            {combos.map((c) => (
              <li key={`${c.code}|${c.productKey}`}>
                <button type="button" title={c.title} onClick={() => onOpen({ ...range, type: c.code, q: c.asin || c.title })} className={cn(ROW, "flex items-center gap-3 py-1.5")}>
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-warn-tint text-[13px] font-semibold tabular text-warn-strong">{c.count}×</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold text-ink">{c.label}</span>
                    <span className="block truncate text-[11.5px] text-ink-3">{c.title}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {tagged > 0 && (
          <div className="border-t border-rule">
            <Header title="Frozen or dry" />
            <div className="px-4 pb-3">
              <div aria-hidden className="flex h-2 gap-[2px] overflow-hidden rounded-full">
                {storage.frozen > 0 && <span className="h-full bg-frozen" style={{ flexGrow: storage.frozen, flexBasis: 0 }} />}
                {storage.dry > 0 && <span className="h-full bg-dry" style={{ flexGrow: storage.dry, flexBasis: 0 }} />}
              </div>
              <div className="-mx-2 mt-1 flex items-center justify-between gap-2 text-[12.5px]">
                <button type="button" onClick={() => onOpen({ ...range, type: "problem", productType: "Frozen" })} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-ink hover:bg-surface-tint focus:outline-none focus-visible:ring-2 focus-visible:ring-green-soft2">
                  <i aria-hidden className="size-2 rounded-[2px] bg-frozen" />
                  Frozen <span className="font-semibold tabular">{storage.frozen}</span>
                </button>
                <button type="button" onClick={() => onOpen({ ...range, type: "problem", productType: "Dry" })} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-ink hover:bg-surface-tint focus:outline-none focus-visible:ring-2 focus-visible:ring-green-soft2">
                  <i aria-hidden className="size-2 rounded-[2px] bg-dry" />
                  Dry <span className="font-semibold tabular">{storage.dry}</span>
                </button>
              </div>
              {storage.untagged > 0 && <p className="mt-0.5 text-[11.5px] text-ink-3">{storage.untagged} more without a Veeqo tag</p>}
            </div>
          </div>
        )}

        {shipping.rows.length > 0 && (
          <div className="border-t border-rule">
            <Header title="Delivery complaints by service" />
            <ul className="px-2 pb-2">
              {shipping.rows.map((r) => (
                <li key={r.service}>
                  <button type="button" onClick={() => onOpen({ ...range, type: "delivery", messageIds: r.messageIds, focusLabel: r.service })} className={cn(ROW, "grid grid-cols-[minmax(0,52%)_minmax(0,1fr)_auto] items-center gap-2.5 py-1")}>
                    <span className="truncate text-[12.5px] text-ink">{r.service}</span>
                    <span aria-hidden className="block h-2">
                      <span className="block h-full min-w-[3px] rounded-r-[3px] bg-green-mid" style={{ width: `${(r.count / shipMax) * 100}%` }} />
                    </span>
                    <span className="min-w-[1.25rem] text-right text-[12.5px] font-semibold tabular text-ink">{r.count}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Panel>
  );
}
