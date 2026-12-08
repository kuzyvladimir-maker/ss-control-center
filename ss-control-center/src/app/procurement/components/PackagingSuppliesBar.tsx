"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Box,
  Check,
  Minus,
  Plus,
  ShoppingBag,
  Snowflake,
  Store,
  Undo2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Btn } from "@/components/kit";
import {
  MAX_PACKAGING_QTY,
  PACKAGING_SUPPLY_CATALOG,
  parseWholeQtyInput,
  type PackagingAction,
  type PackagingCode,
  type PackagingNeedsMap,
  type PackagingNeedState,
  type PackagingSupplyMeta,
} from "@/lib/procurement/packaging-needs";

export interface PackagingDispatchResult {
  ok: boolean;
  error?: string;
}

export interface PackagingUndoSnapshot {
  requested: number;
  remaining: number;
  /** Exact item revision produced by the mutation this Undo reverses. */
  producedRevision: number;
}

interface PackagingHeaderStripProps {
  items: PackagingNeedsMap;
  onDispatch: (action: PackagingAction) => Promise<PackagingDispatchResult>;
  disabled?: boolean;
}

/**
 * Compact 5-item packaging supplies strip rendered inside the Procurement
 * sticky header. All 5 items (XS Publix green bags + S, M, L, XL foam coolers)
 * stay visible in one single row on desktop and scroll cleanly on mobile.
 *
 * Items with an active need (`remaining > 0`) highlight vividly (emerald for XS
 * Publix bags, warm amber for foam coolers) so they are never forgotten.
 */
export function PackagingHeaderStrip({
  items,
  onDispatch,
  disabled = false,
}: PackagingHeaderStripProps) {
  const [editingCode, setEditingCode] = useState<PackagingCode | null>(null);
  const [editingRevision, setEditingRevision] = useState<number>(0);
  const [draftQty, setDraftQty] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const editingMeta = editingCode
    ? PACKAGING_SUPPLY_CATALOG.find((c) => c.code === editingCode) ?? null
    : null;

  useEffect(() => {
    if (!editingCode) return;
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 10);
    return () => window.clearTimeout(t);
  }, [editingCode]);

  function openEditor(code: PackagingCode) {
    if (editingCode === code) {
      setEditingCode(null);
      setSaveError(null);
      return;
    }
    const cur = items[code];
    setEditingCode(code);
    setEditingRevision(cur.revision);
    setDraftQty(cur.remaining > 0 ? String(cur.remaining) : "");
    setSaveError(null);
  }

  function bumpDraft(delta: number) {
    const parsed = parseWholeQtyInput(draftQty);
    const base = parsed ?? 0;
    const next = Math.max(0, Math.min(MAX_PACKAGING_QTY, base + delta));
    setDraftQty(String(next));
    setSaveError(null);
  }

  async function submitQty(explicitQty?: number) {
    if (!editingCode || saving) return;
    const parsed =
      explicitQty !== undefined ? explicitQty : parseWholeQtyInput(draftQty);
    if (parsed === null || parsed < 0 || parsed > MAX_PACKAGING_QTY) {
      setSaveError(`Enter a whole number from 0 to ${MAX_PACKAGING_QTY}`);
      return;
    }
    setSaving(true);
    setSaveError(null);
    const res = await onDispatch({
      code: editingCode,
      action: "set",
      qty: parsed,
      // Send the revision captured when this draft was opened so stale drafts
      // cannot silently overwrite a purchase made on another screen.
      expectedItemRevision: editingRevision,
    });
    setSaving(false);
    if (res.ok) {
      setEditingCode(null);
    } else {
      setSaveError(res.error ?? "Could not save packaging quantity");
    }
  }

  return (
    <div className="mt-2">
      <div
        className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] sm:mx-0 sm:grid sm:grid-cols-5 sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden"
        role="group"
        aria-label="Packaging supplies to buy"
      >
        {PACKAGING_SUPPLY_CATALOG.map((meta) => {
          const state = items[meta.code];
          const active = state.remaining > 0;
          const isPartial =
            active && state.requested > state.remaining;
          const isOpen = editingCode === meta.code;
          const isBag = meta.kind === "bag";

          return (
            <button
              key={meta.code}
              type="button"
              disabled={disabled}
              onClick={() => openEditor(meta.code)}
              aria-expanded={isOpen}
              title={
                active
                  ? `${meta.title} (${meta.storeLabel} · ${meta.dimensions}) — need ${state.remaining} pcs. Click to edit.`
                  : `${meta.title} (${meta.storeLabel} · ${meta.dimensions}) — click to add buy need.`
              }
              className={cn(
                "group relative flex h-9 min-w-[126px] shrink-0 items-center justify-between gap-1.5 rounded-md border px-2 text-left transition-all sm:min-w-0",
                active
                  ? isBag
                    ? "border-emerald-600/60 bg-emerald-500/10 text-emerald-950 shadow-[inset_0_0_0_1px_rgba(5,150,105,0.12)] hover:bg-emerald-500/15"
                    : "border-amber-500/70 bg-amber-500/10 text-amber-950 shadow-[inset_0_0_0_1px_rgba(217,119,6,0.12)] hover:bg-amber-500/15"
                  : "border-rule bg-surface text-ink-2 hover:border-rule-strong hover:bg-bg-elev hover:text-ink",
                isOpen && "ring-2 ring-green/30",
              )}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded",
                    isBag
                      ? active
                        ? "bg-emerald-600 text-white"
                        : "bg-emerald-500/12 text-emerald-700"
                      : active
                        ? "bg-amber-600 text-white"
                        : "bg-bg-elev text-ink-3",
                  )}
                >
                  {isBag ? <ShoppingBag size={12} /> : <Snowflake size={12} />}
                </span>
                <div className="min-w-0 leading-tight">
                  <div className="flex items-center gap-1">
                    <span className="text-[12px] font-bold tracking-tight text-ink">
                      {meta.code}
                    </span>
                    <span className="truncate text-[10.5px] font-medium text-ink-3">
                      {isBag ? "Publix" : "Cooler"}
                    </span>
                  </div>
                </div>
              </div>

              {active ? (
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-bold tabular leading-none",
                    isBag
                      ? "bg-emerald-700 text-white"
                      : "bg-amber-600 text-white",
                  )}
                >
                  {isPartial ? `${state.remaining} left` : `Buy ${state.remaining}`}
                </span>
              ) : (
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-3 transition-colors group-hover:bg-bg-elev group-hover:text-ink">
                  <Plus size={12} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Inline quick-set editor for the selected packaging item */}
      {editingMeta && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitQty();
          }}
          className="mt-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-rule-strong bg-surface px-2.5 py-2 shadow-sm"
        >
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
            <span
              className={cn(
                "inline-flex h-5 w-5 items-center justify-center rounded",
                editingMeta.kind === "bag"
                  ? "bg-emerald-600 text-white"
                  : "bg-amber-600 text-white",
              )}
            >
              {editingMeta.kind === "bag" ? (
                <ShoppingBag size={12} />
              ) : (
                <Snowflake size={12} />
              )}
            </span>
            <span>{editingMeta.title}</span>
            <span className="text-[11px] font-normal text-ink-3">
              · {editingMeta.storeLabel} · {editingMeta.dimensions}
            </span>
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <div className="inline-flex items-center rounded-md border border-rule bg-bg-elev">
              <button
                type="button"
                onClick={() => bumpDraft(-1)}
                disabled={saving}
                aria-label="Decrease quantity"
                className="inline-flex h-7 w-7 items-center justify-center text-ink-2 hover:text-ink disabled:opacity-50"
              >
                <Minus size={12} />
              </button>
              <input
                ref={inputRef}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={draftQty}
                onChange={(e) => {
                  setDraftQty(e.target.value);
                  setSaveError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setEditingCode(null);
                    setSaveError(null);
                  }
                }}
                placeholder="Qty"
                aria-label={`Quantity to buy for ${editingMeta.title}`}
                className="h-7 w-14 bg-transparent text-center text-[13px] font-semibold tabular text-ink focus:outline-none"
              />
              <button
                type="button"
                onClick={() => bumpDraft(1)}
                disabled={saving}
                aria-label="Increase quantity"
                className="inline-flex h-7 w-7 items-center justify-center text-ink-2 hover:text-ink disabled:opacity-50"
              >
                <Plus size={12} />
              </button>
            </div>

            {[5, 10, 20].map((inc) => (
              <button
                key={inc}
                type="button"
                disabled={saving}
                onClick={() => bumpDraft(inc)}
                className="inline-flex h-7 items-center rounded-md border border-rule bg-surface px-2 text-[11.5px] font-medium tabular text-ink-2 hover:bg-bg-elev hover:text-ink disabled:opacity-50"
              >
                +{inc}
              </button>
            ))}

            <Btn
              type="submit"
              variant="primary"
              size="sm"
              loading={saving}
              disabled={saving || draftQty.trim() === ""}
            >
              Save
            </Btn>

            {items[editingMeta.code].remaining > 0 && (
              <Btn
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => void submitQty(0)}
              >
                Clear
              </Btn>
            )}

            <button
              type="button"
              onClick={() => {
                setEditingCode(null);
                setSaveError(null);
              }}
              aria-label="Close packaging editor"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-3 hover:bg-bg-elev hover:text-ink"
            >
              <X size={14} />
            </button>
          </div>

          {saveError && (
            <div className="flex w-full items-center gap-1.5 text-[11.5px] text-danger">
              <AlertCircle size={12} className="shrink-0" />
              <span>{saveError}</span>
            </div>
          )}
        </form>
      )}
    </div>
  );
}

interface PackagingBuyCardsProps {
  items: PackagingNeedsMap;
  /** Codes marked "Bought everything" in this session — kept visible with green
   *  "Bought" pill + Undo button until the next Refresh, matching ProcurementCard. */
  sessionBought: Partial<Record<PackagingCode, PackagingUndoSnapshot>>;
  /** Previous snapshot before a partial buy, powering Undo on partial cards. */
  sessionPartialUndo: Partial<Record<PackagingCode, PackagingUndoSnapshot>>;
  onDispatch: (
    action: PackagingAction,
    undoBase?: { requested: number; remaining: number },
  ) => Promise<PackagingDispatchResult>;
}

/**
 * Active packaging buy cards rendered at the top of the Procurement list
 * whenever 1+ packaging supply has `remaining > 0` (or was just bought in
 * this session). Mirrors ProcurementCard's exact "Bought everything" /
 * "Bought some" / "Undo" flow.
 */
export function PackagingBuyCards({
  items,
  sessionBought,
  sessionPartialUndo,
  onDispatch,
}: PackagingBuyCardsProps) {
  const visibleMetas = PACKAGING_SUPPLY_CATALOG.filter(
    (m) =>
      items[m.code].remaining > 0 ||
      (sessionBought[m.code] !== undefined &&
        sessionBought[m.code]!.producedRevision === items[m.code].revision),
  );

  if (visibleMetas.length === 0) return null;

  const activeCount = visibleMetas.filter(
    (m) => items[m.code].remaining > 0,
  ).length;

  return (
    <section
      aria-label="Packaging supplies to buy"
      className="mb-3 overflow-hidden rounded-lg border border-rule bg-surface"
    >
      <div className="flex items-center justify-between gap-2 border-b border-rule bg-bg-elev/60 px-3.5 py-2">
        <div className="flex items-center gap-2 text-[12.5px] font-semibold text-ink">
          <Box size={14} className="text-ink-2" />
          <span>Packaging supplies</span>
          {activeCount > 0 && (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold tabular text-amber-900">
              {activeCount} to buy
            </span>
          )}
        </div>
        <span className="text-[11px] text-ink-3">
          Coolers &amp; Publix bags
        </span>
      </div>

      <div className="divide-y divide-rule">
        {visibleMetas.map((meta) => (
          <PackagingBuyRow
            key={meta.code}
            meta={meta}
            state={items[meta.code]}
            boughtUndo={sessionBought[meta.code]}
            partialUndo={sessionPartialUndo[meta.code]}
            onDispatch={onDispatch}
          />
        ))}
      </div>
    </section>
  );
}

function PackagingBuyRow({
  meta,
  state,
  boughtUndo,
  partialUndo,
  onDispatch,
}: {
  meta: PackagingSupplyMeta;
  state: PackagingNeedState;
  boughtUndo?: PackagingUndoSnapshot;
  partialUndo?: PackagingUndoSnapshot;
  onDispatch: (
    action: PackagingAction,
    undoBase?: { requested: number; remaining: number },
  ) => Promise<PackagingDispatchResult>;
}) {
  const [partialMode, setPartialMode] = useState(false);
  const [partialRevision, setPartialRevision] = useState<number>(0);
  const [leftInput, setLeftInput] = useState("");
  const [pending, setPending] = useState<"bought" | "partial" | "undo" | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  const validBoughtUndo =
    boughtUndo !== undefined && boughtUndo.producedRevision === state.revision
      ? boughtUndo
      : undefined;
  const validPartialUndo =
    partialUndo !== undefined && partialUndo.producedRevision === state.revision
      ? partialUndo
      : undefined;
  const isBought = state.remaining === 0 && validBoughtUndo !== undefined;
  const totalNeeded = Math.max(state.requested, state.remaining);
  const isPartial =
    state.remaining > 0 && state.requested > state.remaining;
  const isBag = meta.kind === "bag";

  async function handleBoughtAll() {
    if (pending) return;
    setPending("bought");
    setError(null);
    const res = await onDispatch(
      {
        code: meta.code,
        action: "bought_all",
        expectedItemRevision: state.revision,
      },
      { requested: totalNeeded, remaining: state.remaining },
    );
    setPending(null);
    if (!res.ok) setError(res.error ?? "Could not mark bought");
  }

  async function handleSavePartial(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    const n = parseWholeQtyInput(leftInput);
    if (n === null || n < 1 || n >= totalNeeded) {
      setError(`Enter a whole number between 1 and ${Math.max(1, totalNeeded - 1)}`);
      return;
    }
    setPending("partial");
    setError(null);
    // Capture immediate pre-mutation state and send the revision captured when
    // the partial draft opened so stale edits cannot overwrite newer writes.
    const res = await onDispatch(
      {
        code: meta.code,
        action: "bought_some",
        remaining: n,
        expectedItemRevision: partialRevision,
      },
      { requested: totalNeeded, remaining: state.remaining },
    );
    setPending(null);
    if (res.ok) {
      setPartialMode(false);
    } else {
      setError(res.error ?? "Could not save remaining count");
    }
  }

  async function handleUndo() {
    if (pending) return;
    const target = isBought ? validBoughtUndo : validPartialUndo;
    if (!target) return;
    setPending("undo");
    setError(null);
    const res = await onDispatch({
      code: meta.code,
      action: "restore",
      requested: target.requested,
      remaining: target.remaining,
      expectedItemRevision: target.producedRevision,
    });
    setPending(null);
    if (!res.ok) setError(res.error ?? "Could not undo");
  }

  return (
    <div
      className={cn(
        "flex items-start gap-3 px-3.5 py-3 transition-opacity",
        isBought && "opacity-75",
      )}
    >
      {/* Crisp geometric packaging badge matching product thumbnail footprint */}
      <div
        className={cn(
          "flex h-16 w-16 shrink-0 flex-col items-center justify-center rounded-lg border text-center",
          isBag
            ? "border-emerald-600/35 bg-emerald-500/10 text-emerald-900"
            : "border-amber-500/35 bg-amber-500/10 text-amber-950",
        )}
      >
        <span className="mb-0.5">
          {isBag ? (
            <ShoppingBag size={16} className="text-emerald-700" />
          ) : (
            <Snowflake size={16} className="text-amber-700" />
          )}
        </span>
        <span className="text-[15px] font-bold leading-none tracking-tight">
          {meta.code}
        </span>
        <span className="mt-1 text-[9.5px] font-medium tabular opacity-75">
          {meta.dimensions}
        </span>
      </div>

      {/* Main content */}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <div className="text-[14px] font-semibold leading-snug text-ink">
            {meta.title}
          </div>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium",
              isBag
                ? "border-emerald-600/30 bg-emerald-500/10 text-emerald-800"
                : "border-rule bg-surface-tint text-ink-2",
            )}
          >
            <Store size={10} className="shrink-0 opacity-75" />
            {meta.storeLabel}
          </span>
        </div>

        {/* Quantity pill — identical visual language to ProcurementCard */}
        {!isBought && (
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "inline-flex items-baseline rounded-md px-2 py-0.5 text-[13.5px] font-semibold tabular",
                isPartial
                  ? "bg-warn-tint text-warn-strong"
                  : "bg-green-soft text-green-ink",
              )}
            >
              {isPartial
                ? `Left to buy: ${state.remaining} pcs`
                : `Buy: ${state.remaining} pcs`}
            </span>
            {isPartial && (
              <span className="text-[11.5px] tabular text-ink-3">
                of {totalNeeded} pcs in total
              </span>
            )}
          </div>
        )}

        {error && (
          <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-md bg-danger-tint px-2 py-1 text-[11.5px] text-danger">
            <AlertCircle size={12} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Action area — Bought everything / Bought some / Undo */}
        <div className="mt-2.5">
          {partialMode ? (
            <form
              onSubmit={handleSavePartial}
              className="flex flex-wrap items-center gap-2"
            >
              <label className="text-[12px] font-medium text-ink-2">
                Left to buy:
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={leftInput}
                onChange={(e) => {
                  setLeftInput(e.target.value);
                  setError(null);
                }}
                autoFocus
                className="h-8 w-20 rounded-md border border-rule-strong bg-surface px-2 text-center text-[13px] font-semibold tabular text-ink focus:border-green focus:outline-none"
              />
              <span className="text-[11.5px] tabular text-ink-3">
                of {totalNeeded} pcs
              </span>
              <Btn
                type="submit"
                variant="primary"
                size="sm"
                loading={pending === "partial"}
                disabled={pending !== null}
              >
                Save
              </Btn>
              <Btn
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending !== null}
                onClick={() => {
                  setPartialMode(false);
                  setError(null);
                }}
              >
                Cancel
              </Btn>
            </form>
          ) : isBought ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-md bg-green px-2 py-1 text-[12.5px] font-semibold text-green-cream">
                <Check size={13} /> Bought
              </span>
              <Btn
                variant="ghost"
                size="sm"
                loading={pending === "undo"}
                disabled={pending !== null}
                icon={<Undo2 size={13} />}
                onClick={() => void handleUndo()}
              >
                Undo
              </Btn>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Btn
                variant="primary"
                size="sm"
                loading={pending === "bought"}
                disabled={pending !== null}
                onClick={() => void handleBoughtAll()}
              >
                Bought everything
              </Btn>
              {totalNeeded > 1 && (
                <Btn
                  variant="default"
                  size="sm"
                  disabled={pending !== null}
                  onClick={() => {
                    setPartialRevision(state.revision);
                    setLeftInput(
                      String(
                        isPartial
                          ? state.remaining
                          : Math.max(1, totalNeeded - 1),
                      ),
                    );
                    setPartialMode(true);
                    setError(null);
                  }}
                >
                  {isPartial ? "Change what is left" : "Bought some"}
                </Btn>
              )}
              {isPartial && validPartialUndo && (
                <Btn
                  variant="ghost"
                  size="sm"
                  loading={pending === "undo"}
                  disabled={pending !== null}
                  icon={<Undo2 size={13} />}
                  onClick={() => void handleUndo()}
                >
                  Undo
                </Btn>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
