"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Check,
  ImageOff,
  Zap,
  Loader2,
  Undo2,
  AlertCircle,
  AlertTriangle,
  Store,
  Pencil,
  MoreVertical,
  Ban,
  MessageSquare,
  Clock,
  Truck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Btn } from "@/components/kit";
import { parsePackSize } from "@/lib/procurement/pack-size";
import {
  resolveRemainingPhysicalUnits,
  resolveTotalPhysicalUnits,
  type ProcurementPackSize,
  type ProcurementStillFrozenInfo,
} from "@/lib/procurement/still-frozen";
import { cleanProductTitleForSearch } from "@/lib/procurement/clean-product-query";
import { isQuantityAnomaly } from "@/lib/procurement/quantity-inquiry";
import { PhotoLightbox } from "./PhotoLightbox";
import { StorePriorityPopup } from "./StorePriorityPopup";
import { RetireFromSaleModal } from "./RetireFromSaleModal";
import { QuantityInquiryModal } from "./QuantityInquiryModal";

/** Buyer-quantity inquiry state for an order, surfaced on the card. Mirrors
 *  the shape returned by /api/procurement/inquiry-status. */
export interface QuantityInquiryFlag {
  status: string; // SENT | ANSWERED | TIMEOUT
  sentAt: string;
  repliedAt: string | null;
  replyText: string | null;
  productTitle: string | null;
  orderedQty: number | null;
  totalUnits: number | null;
}

export interface ProcurementCardData {
  lineItemId: string;
  productTitle: string;
  /** Original order-line title preserved for pack-size parsing when live Amazon
   *  enrichment updates the display title. */
  packSourceTitle?: string | null;
  /** Set when Veeqo's stale catalog title disagrees on pack size with the
   *  order-line title — shown as an amber warning so the buy qty gets a
   *  second look. */
  packSizeWarning?: string | null;
  productImageUrl: string | null;
  sku: string;
  quantityOrdered: number;
  remaining: number;
  /** Authoritative variant pack multiplier when known from channel metadata
   *  (e.g. Still Frozen `variantTitle: "Multipack of 3"`). When defined,
   *  title regex and AI pack-size lookup are skipped to prevent double
   *  multiplication. */
  packSize?: ProcurementPackSize | null;
  totalPhysical?: number;
  stillFrozen?: ProcurementStillFrozenInfo | null;
  status: { kind: string; remaining?: number } | null;
  shippingMethod: string | null;
  isPremium: boolean;
  /** Order carries the "Заказано у Майка" Veeqo tag (that tag name is typed in
   *  Veeqo, so it stays as is) — ordered through Mike (Publix),
   *  not online. Shown for tracking but excluded from the buy pool. */
  fromMike?: boolean;
}

export type CardAction =
  | { kind: "bought" }
  | { kind: "partial"; remaining: number }
  | { kind: "undo" };

export interface ActionResult {
  ok: boolean;
  error?: string;
}

interface ProcurementCardProps {
  card: ProcurementCardData;
  /**
   * Dispatch a procurement action. The page-level handler is expected to
   * apply the optimistic update to local state, call the API, and
   * resolve with `ok: false` (and a human-readable `error`) when the
   * server rejects so the card can revert.
   */
  onAction: (lineItemId: string, action: CardAction) => Promise<ActionResult>;
  /**
   * Ordered list of stores Vladimir buys this SKU from, if known.
   * Empty array → no priorities set yet, show the pencil to invite editing.
   */
  storePriorities?: ReadonlyArray<string>;
  /** Whether this card is in the bulk-select set. */
  selected?: boolean;
  /** Toggle this card's selection state. */
  onToggleSelect?: (lineItemId: string) => void;
  /** Bubble up new store priorities so the page can refresh its cache and
   *  the chip on this card updates immediately. */
  onPrioritiesSaved?: (sku: string, storeNames: ReadonlyArray<string>) => void;
  /** Sales channel ("Amazon" | "Walmart" | ...). Determines whether
   *  Walmart-only actions (e.g. "Retire from sale") appear in the kebab menu. */
  channel?: string;
  /** Source order id — recorded on Walmart retirement audit rows so we know
   *  which procurement order triggered the action. */
  orderId?: string;
  /** Walmart customer order number (the 2000… number) — needed to email the
   *  buyer about quantity and to key the inquiry. */
  orderNumber?: string;
  /** Walmart purchaseOrderId when already known (from the live cancellation
   *  sweep) — lets the send endpoint skip a lookup. Optional. */
  purchaseOrderId?: string | null;
  /** Buyer name for the email greeting + card context. */
  customerName?: string | null;
  /** Current quantity-inquiry state for this order, if any. */
  inquiryFlag?: QuantityInquiryFlag;
  /** Bubble up an optimistic "inquiry sent" so the page flips the chip. */
  onInquirySent?: (orderNumber: string) => void;
}

/**
 * Single line-item card. Photo (tap → lightbox), title with one-tap copy,
 * pack-aware physical-quantity display, and Phase 3 action buttons:
 *   - "Bought everything" → mark as bought; card stays visible until refresh
 *   - "Bought some" → ask for remaining count, save
 *   - "Undo" → undo the last action on this line
 */
export function ProcurementCard({
  card,
  onAction,
  storePriorities = [],
  selected = false,
  onToggleSelect,
  onPrioritiesSaved,
  channel,
  orderId,
  orderNumber,
  purchaseOrderId,
  customerName,
  inquiryFlag,
  onInquirySent,
}: ProcurementCardProps) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState<null | CardAction["kind"]>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // The action that failed, so the error banner can offer "Try again"
  // (a Veeqo gateway blip clears in seconds).
  const [failedAction, setFailedAction] = useState<CardAction | null>(null);
  const [partialMode, setPartialMode] = useState(false);
  const [storePopupOpen, setStorePopupOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [retireOpen, setRetireOpen] = useState(false);
  const [inquiryOpen, setInquiryOpen] = useState(false);
  const menuWrapperRef = useRef<HTMLDivElement | null>(null);

  // Close kebab menu on outside click / Escape.
  useEffect(() => {
    if (!menuOpen) return;
    function onClickAway(e: MouseEvent) {
      if (!menuWrapperRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", onClickAway);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClickAway);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const isWalmart = (channel ?? "").toLowerCase() === "walmart";
  const hasMenuActions = isWalmart; // expand later if we add cross-channel actions

  const status = card.status;
  const isBought = status?.kind === "bought";
  const isPartial = status?.kind === "remain";
  // Ordered through Mike (Publix) — show for tracking, but no buy actions and
  // no bulk-select so it can't be accidentally re-purchased online.
  const fromMike = card.fromMike ?? false;

  // When a channel provides an authoritative variant pack multiplier (Still
  // Frozen `variantTitle`, e.g. "Multipack of 3"), lock to it directly and
  // never re-parse or call AI on `productTitle` (prevents double-multiplying).
  const hasAuthoritativePack = card.packSize !== undefined;
  const packInputTitle = card.packSourceTitle || card.productTitle;

  // Sync-regex pack size — instant, no API. Covers ~80% of titles.
  const syncPack = useMemo(
    () =>
      hasAuthoritativePack
        ? (card.packSize ?? null)
        : parsePackSize(packInputTitle),
    [hasAuthoritativePack, card.packSize, packInputTitle]
  );
  // Async refinement via /api/procurement/pack-size. Hits a DB cache first,
  // then Claude Haiku 4.5 for compound or unrecognised titles
  // ("12 / Carton | Bundle of 2", "10.5 Ounce Can, Quantity of 4", etc.).
  // Only fetches when the sync result was null or ambiguous — confident
  // sync matches go straight through without an API call.
  const [aiPack, setAiPack] = useState<{ size: number; label: string } | null>(
    null,
  );
  useEffect(() => {
    if (hasAuthoritativePack) return; // Still Frozen / locked pack is authoritative
    if (syncPack && !syncPack.ambiguous) return; // confident regex — no need
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/procurement/pack-size", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: packInputTitle }),
        });
        if (!r.ok) return;
        const j = (await r.json()) as { size: number; label: string };
        if (!cancelled && j.size && j.size >= 1) {
          setAiPack({ size: j.size, label: j.label });
        }
      } catch {
        /* silent — sync regex result (or 1) stays */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasAuthoritativePack, packInputTitle, syncPack]);
  const pack = hasAuthoritativePack
    ? (card.packSize ?? null)
    : (aiPack ?? syncPack);

  // Total physical units required for this line:
  //   listings × packSize  (or just listings when no pack pattern in title).
  // For Del Monte ordered ×1 with "Pack of 6" in title → 6 cans.
  // For Still Frozen #1004 ordered ×1 with "Multipack of 3" → 3 pcs.
  const totalPhysical = resolveTotalPhysicalUnits(card, pack);

  // remain:N in the [PROCUREMENT] notes block stores PHYSICAL UNITS still
  // needed (so Vladimir can mark "bought 4 of 6 cans, 2 to go" even when the
  // listing-level qty is just 1). When there's no status yet, "remaining"
  // displays as the full physical total.
  const remainingPhysical = resolveRemainingPhysicalUnits(card, pack);

  // Multipack mis-order signal: a multipack listing (Pack of N) ordered 2+
  // times → likely the buyer read the quantity selector as "number of units".
  // Only a REVIEW flag — Vladimir decides whether to email the buyer.
  const quantityAnomaly =
    isWalmart &&
    !isBought &&
    isQuantityAnomaly(card.quantityOrdered, pack?.size ?? null);
  // The buyer-quantity inquiry needs the Walmart order number to send + key.
  const canInquire = isWalmart && !!orderNumber;

  // Copy a search-friendly version of the title — real-brand + core product
  // + weight, with private-label brands (Salutem Vita / Starfit) stripped.
  // Calls /api/procurement/clean-title which routes through Claude Haiku
  // (with a server-side DB cache + brand-aware system prompt that's
  // prompt-cached). Falls back to the local regex if the endpoint fails
  // — the operator never sees an error here, just a slightly less-clean
  // result.
  const handleCopy = async () => {
    let text = cleanProductTitleForSearch(card.productTitle); // safe default
    try {
      const r = await fetch("/api/procurement/clean-title", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: card.productTitle }),
      });
      if (r.ok) {
        const j = (await r.json()) as { cleanTitle?: string };
        if (typeof j.cleanTitle === "string" && j.cleanTitle.length > 0) {
          text = j.cleanTitle;
        }
      }
    } catch {
      /* keep the regex fallback already in `text` */
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard blocked — silent */
    }
  };

  async function dispatch(action: CardAction) {
    setPending(action.kind);
    setActionError(null);
    setFailedAction(null);
    const r = await onAction(card.lineItemId, action);
    setPending(null);
    if (!r.ok) {
      setActionError(r.error ?? "Could not apply the action");
      setFailedAction(action);
    } else {
      setPartialMode(false);
    }
  }

  return (
    <>
      <div
        className={cn(
          "flex gap-3 border-t border-rule/60 px-3 py-3 first:border-t-0 sm:px-4",
          isBought && "bg-green-soft/40",
          isPartial && "bg-warn-tint/30",
          selected && "bg-green-soft/60 ring-2 ring-inset ring-green/40"
        )}
      >
        {/* Bulk-select checkbox (only when not bought; bought cards stay
            visible until refresh and shouldn't be re-selected). */}
        {!isBought && onToggleSelect && (
          <button
            type="button"
            onClick={() => onToggleSelect(card.lineItemId)}
            className={cn(
              "flex h-5 w-5 shrink-0 items-center justify-center self-start rounded-md border transition-colors",
              selected
                ? "border-green bg-green text-green-cream"
                : "border-rule-strong bg-surface text-transparent hover:border-green-mid hover:bg-green-soft"
            )}
            aria-label={selected ? "Clear selection" : "Select"}
            aria-pressed={selected}
          >
            <Check size={13} strokeWidth={3} />
          </button>
        )}

        {/* Photo (tap → fullscreen) */}
        <button
          type="button"
          onClick={() => card.productImageUrl && setLightboxOpen(true)}
          disabled={!card.productImageUrl}
          className={cn(
            "relative flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-md border border-rule bg-bg-elev",
            card.productImageUrl && "cursor-zoom-in"
          )}
          aria-label={
            card.productImageUrl ? "Open photo fullscreen" : "No photo"
          }
        >
          {card.productImageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={card.productImageUrl}
              alt=""
              className="h-full w-full object-cover"
              loading="lazy"
            />
          ) : (
            <ImageOff size={20} className="text-ink-4" />
          )}
          {isBought && (
            <div className="absolute inset-0 flex items-center justify-center bg-green/85">
              <Check size={28} className="text-green-cream" strokeWidth={3} />
            </div>
          )}
        </button>

        {/* Right: title + meta + qty + actions */}
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <p
              className={cn(
                "min-w-0 flex-1 text-[14px] font-medium leading-snug text-ink",
                isBought && "line-through opacity-60"
              )}
            >
              {card.productTitle}
            </p>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-bg-elev hover:text-ink md:h-7 md:w-7"
              aria-label="Copy product name"
              title="Copy name"
            >
              {copied ? (
                <Check size={14} className="text-green" />
              ) : (
                <Copy size={14} />
              )}
            </button>
            {hasMenuActions && (
              <div className="relative shrink-0" ref={menuWrapperRef}>
                <button
                  type="button"
                  onClick={() => setMenuOpen((v) => !v)}
                  className={cn(
                    "inline-flex h-9 w-9 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-bg-elev hover:text-ink md:h-7 md:w-7",
                    menuOpen && "bg-bg-elev text-ink",
                  )}
                  aria-label="Actions"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  title="More actions"
                >
                  <MoreVertical size={14} />
                </button>
                {menuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 top-full z-20 mt-1 min-w-[200px] overflow-hidden rounded-md border border-rule bg-surface py-1 shadow-lg ring-1 ring-foreground/5"
                  >
                    {canInquire && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          setInquiryOpen(true);
                        }}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-ink hover:bg-info-tint hover:text-info"
                      >
                        <MessageSquare size={13} className="shrink-0" />
                        Ask the customer about the quantity
                      </button>
                    )}
                    {isWalmart && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          setRetireOpen(true);
                        }}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-ink hover:bg-danger-tint hover:text-danger"
                      >
                        <Ban size={13} className="shrink-0" />
                        Retire from sale (Walmart)
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Bright "ordered via Mike" badge — this order was placed through
              Mike (Publix) by SMS, so it's not part of the online buy queue.
              Loud amber so it can't be confused with a "to-buy" line. */}
          {fromMike && (
            <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-md border border-[#fb923c] bg-[#fb923c]/15 px-2 py-1 text-[12px] font-semibold text-[#c2410c]">
              <Truck size={13} className="shrink-0" />
              Ordered through Mike (Publix) — he buys it
            </div>
          )}

          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] tabular text-ink-3">
            <span>SKU: {card.sku || "—"}</span>
            {pack === null &&
              card.stillFrozen?.variantTitle &&
              card.stillFrozen.variantTitle.trim().toLowerCase() !==
                "default title" && (
                <>
                  <span className="text-ink-4">·</span>
                  <span>Variant: {card.stillFrozen.variantTitle}</span>
                </>
              )}
            {card.shippingMethod && (
              <>
                <span className="text-ink-4">·</span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1",
                    card.isPremium && "text-warn-strong"
                  )}
                >
                  {card.isPremium && <Zap size={11} />}
                  {card.shippingMethod}
                </span>
              </>
            )}
          </div>

          {/* Store priority chips — clickable to edit */}
          {card.sku && (
            <button
              type="button"
              onClick={() => setStorePopupOpen(true)}
              className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-md border border-rule bg-surface-tint px-2 py-0.5 text-[11px] tabular text-ink-2 transition-colors hover:border-silver-line hover:bg-bg-elev"
              title="Where to buy this SKU"
            >
              <Store size={11} className="shrink-0 text-ink-3" />
              {storePriorities.length > 0 ? (
                <span className="truncate">
                  {storePriorities.join(" → ")}
                </span>
              ) : (
                <span className="text-ink-3">No stores set</span>
              )}
              <Pencil size={10} className="shrink-0 text-ink-4" />
            </button>
          )}

          {/* Quantity display */}
          {!isBought && (
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
              <div
                className={cn(
                  "inline-flex items-baseline gap-1 rounded-md px-2 py-0.5 text-[14px] font-semibold tabular",
                  isPartial
                    ? "bg-warn-tint text-warn-strong"
                    : "bg-green-soft text-green-ink"
                )}
              >
                <span>
                  {isPartial
                    ? fromMike
                      ? "Left to collect:"
                      : "Left to buy:"
                    : fromMike
                      ? "Collect:"
                      : "Buy:"}{" "}
                  {remainingPhysical} pcs
                </span>
              </div>
              {pack !== null && !isPartial && (
                <span className="inline-flex items-center gap-1.5 text-[11.5px] tabular text-ink-3">
                  <OrderMultipleBadge count={card.quantityOrdered} />
                  <span className="font-medium text-ink-2">{pack.label}</span>
                </span>
              )}
              {isPartial && (
                <span className="inline-flex items-center gap-1.5 text-[11.5px] tabular text-ink-3">
                  of {totalPhysical} pcs in total
                  {pack !== null && (
                    <span className="inline-flex items-center gap-1.5">
                      <OrderMultipleBadge count={card.quantityOrdered} />
                      <span className="font-medium text-ink-2">
                        {pack.label}
                      </span>
                    </span>
                  )}
                </span>
              )}
            </div>
          )}

          {/* Quantity-anomaly flag + buyer-inquiry status */}
          {(quantityAnomaly || inquiryFlag) && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {quantityAnomaly && !inquiryFlag && (
                <button
                  type="button"
                  onClick={() => setInquiryOpen(true)}
                  className="inline-flex items-center gap-1 rounded-md bg-warn-tint px-2 py-0.5 text-[11px] font-medium text-warn-strong transition-colors hover:bg-warn-tint/80"
                  title="A big quantity for a multipack — ask the customer"
                >
                  <AlertTriangle size={11} className="shrink-0" />
                  Quantity may be a mistake — ask
                </button>
              )}
              {inquiryFlag && <InquiryStatusChip flag={inquiryFlag} />}
            </div>
          )}

          {/* Pack-size mismatch between Veeqo's stale catalog and the order
              line — the buy qty uses the order line, but flag it for a check. */}
          {card.packSizeWarning && (
            <div className="mt-2 inline-flex items-start gap-1.5 rounded-md bg-warn-tint px-2 py-1 text-[11.5px] text-warn-strong">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
              <span>{card.packSizeWarning}</span>
            </div>
          )}

          {/* Action error banner */}
          {actionError && (
            <div className="mt-2 inline-flex items-start gap-1.5 rounded-md bg-danger-tint px-2 py-1 text-[11.5px] text-danger">
              <AlertCircle size={12} className="mt-0.5 shrink-0" />
              <span>{actionError}</span>
              {failedAction && !pending && (
                <button
                  type="button"
                  className="ml-1 font-medium underline underline-offset-2"
                  onClick={() => void dispatch(failedAction)}
                >
                  Try again
                </button>
              )}
            </div>
          )}

          {/* Action area */}
          <div className="mt-3">
            {partialMode ? (
              <PartialInput
                initialPhysical={
                  isPartial ? card.remaining : Math.max(1, totalPhysical - 1)
                }
                totalPhysical={totalPhysical}
                pack={pack}
                pending={pending === "partial"}
                onCancel={() => {
                  setPartialMode(false);
                  setActionError(null);
                }}
                onSave={(n) => {
                  void dispatch({ kind: "partial", remaining: n });
                }}
              />
            ) : isBought ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-md bg-green px-2 py-1 text-[12.5px] font-semibold text-green-cream">
                  <Check size={13} /> {fromMike ? "Collected" : "Bought"}
                </span>
                <Btn
                  variant="ghost"
                  size="sm"
                  loading={pending === "undo"}
                  icon={<Undo2 size={13} />}
                  onClick={() => dispatch({ kind: "undo" })}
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
                  onClick={() => dispatch({ kind: "bought" })}
                >
                  {fromMike ? "Collected everything" : "Bought everything"}
                </Btn>
                <Btn
                  variant="default"
                  size="sm"
                  disabled={pending !== null}
                  onClick={() => {
                    setPartialMode(true);
                    setActionError(null);
                  }}
                >
                  {isPartial
                    ? "Change what is left"
                    : fromMike
                      ? "Collected some"
                      : "Bought some"}
                </Btn>
                {isPartial && (
                  <Btn
                    variant="ghost"
                    size="sm"
                    loading={pending === "undo"}
                    disabled={pending !== null}
                    icon={<Undo2 size={13} />}
                    onClick={() => dispatch({ kind: "undo" })}
                  >
                    Undo
                  </Btn>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {lightboxOpen && card.productImageUrl && (
        <PhotoLightbox
          src={card.productImageUrl}
          alt={card.productTitle}
          onClose={() => setLightboxOpen(false)}
        />
      )}

      {storePopupOpen && card.sku && (
        <StorePriorityPopup
          sku={card.sku}
          productTitle={card.productTitle}
          onClose={() => setStorePopupOpen(false)}
          onSaved={onPrioritiesSaved}
        />
      )}

      {retireOpen && (
        <RetireFromSaleModal
          productTitle={card.productTitle}
          sku={card.sku}
          triggeredFromOrderId={orderId ?? null}
          onClose={() => setRetireOpen(false)}
        />
      )}

      {inquiryOpen && orderNumber && (
        <QuantityInquiryModal
          orderNumber={orderNumber}
          purchaseOrderId={purchaseOrderId ?? null}
          sku={card.sku}
          productTitle={card.productTitle}
          orderedQty={card.quantityOrdered}
          packSize={pack?.size ?? null}
          packLabel={pack?.label ?? null}
          customerName={customerName ?? null}
          onClose={() => setInquiryOpen(false)}
          onSent={(num) => onInquirySent?.(num)}
        />
      )}
    </>
  );
}

/** Order-multiple badge — how many times THIS listing was ordered (the "× N"
 *  multiplier, NOT the per-listing pack size). Ordered once is unremarkable,
 *  so it stays a quiet grey "1 ×". But 2+ is the case Vladimir kept missing:
 *  a multipack ordered several times means buying several packs. So 2+ gets a
 *  large, bright pill that's hard to overlook — amber for 2–4, red for 5+. */
function OrderMultipleBadge({ count }: { count: number }) {
  if (!Number.isFinite(count) || count <= 1) {
    return <span className="tabular text-ink-3">{count} ×</span>;
  }
  const isHigh = count >= 5;
  return (
    <span
      title={`This listing was ordered ${count} times — buy ${count} sets`}
      className={cn(
        "inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 align-middle font-extrabold tabular leading-none text-white shadow-sm ring-2",
        isHigh ? "bg-danger ring-danger/30" : "bg-warn-strong ring-warn-tint",
      )}
    >
      <span className="text-[20px]">{count}</span>
      <span className="text-[13px] font-bold opacity-90">×</span>
    </span>
  );
}

/** Small status chip for the buyer-quantity inquiry shown on the card. */
function InquiryStatusChip({ flag }: { flag: QuantityInquiryFlag }) {
  if (flag.status === "ANSWERED") {
    const reply = flag.replyText?.trim() || "(empty reply)";
    return (
      <span
        className="inline-flex max-w-full items-center gap-1 rounded-md bg-green-soft px-2 py-0.5 text-[11px] font-medium text-green-ink"
        title={reply}
      >
        <Check size={11} className="shrink-0" />
        <span className="truncate">Customer reply: {reply}</span>
      </span>
    );
  }
  if (flag.status === "TIMEOUT") {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-bg-elev px-2 py-0.5 text-[11px] font-medium text-ink-3">
        <Clock size={11} className="shrink-0" />
        No reply (48h)
      </span>
    );
  }
  // SENT
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-info-tint px-2 py-0.5 text-[11px] font-medium text-info">
      <MessageSquare size={11} className="shrink-0" />
      Customer asked · waiting for a reply
    </span>
  );
}

interface PartialInputProps {
  /** Starting value for the stepper, in PHYSICAL UNITS still needed. */
  initialPhysical: number;
  /** Total physical units required for this line (listings × packSize). */
  totalPhysical: number;
  pack: { size: number; label: string } | null;
  pending: boolean;
  onSave: (remainingPhysical: number) => void;
  onCancel: () => void;
}

/**
 * Inline stepper for "how many are still to be bought" in PHYSICAL UNITS.
 *
 * Range 1..totalPhysical-1, since:
 *   - 0  = everything bought (use the "Bought everything" button instead)
 *   - =totalPhysical = nothing bought (use undo)
 *
 * For Del Monte ordered ×1 with "Pack of 6" in title, totalPhysical=6,
 * so the stepper offers 1..5. For Wings ordered ×5 with no pack pattern,
 * totalPhysical=5, stepper offers 1..4.
 */
function PartialInput({
  initialPhysical,
  totalPhysical,
  pack,
  pending,
  onSave,
  onCancel,
}: PartialInputProps) {
  const stepperMax = Math.max(1, totalPhysical - 1);
  const [n, setN] = useState<number>(
    Math.max(1, Math.min(initialPhysical, stepperMax))
  );

  const dec = () => setN((v) => Math.max(1, v - 1));
  const inc = () => setN((v) => Math.min(stepperMax, v + 1));

  // If totalPhysical is 1 (single physical unit), partial doesn't make
  // sense — there's nothing between bought and not bought. Show a hint
  // instead of a broken stepper.
  if (totalPhysical <= 1) {
    return (
      <div className="rounded-md border border-rule bg-surface-tint px-2.5 py-2">
        <div className="text-[12px] text-ink-2">
          This product is a single physical unit. Use &quot;Bought everything&quot;
          or leave it as it is.
        </div>
        <div className="mt-2">
          <Btn variant="ghost" size="sm" onClick={onCancel}>
            Close
          </Btn>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-rule bg-surface-tint px-2.5 py-2">
      <div className="text-[12px] font-medium text-ink-2">
        How many are still to buy?
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center overflow-hidden rounded-md border border-rule bg-surface">
          <button
            type="button"
            onClick={dec}
            disabled={n <= 1 || pending}
            className="h-9 w-9 text-[15px] font-semibold text-ink-2 hover:bg-bg-elev disabled:opacity-40"
            aria-label="−1"
          >
            −
          </button>
          <input
            type="number"
            min={1}
            max={stepperMax}
            value={n}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (Number.isFinite(v))
                setN(Math.max(1, Math.min(stepperMax, v)));
            }}
            disabled={pending}
            className="h-9 w-14 border-x border-rule bg-surface text-center text-[14px] font-semibold tabular text-ink outline-none"
          />
          <button
            type="button"
            onClick={inc}
            disabled={n >= stepperMax || pending}
            className="h-9 w-9 text-[15px] font-semibold text-ink-2 hover:bg-bg-elev disabled:opacity-40"
            aria-label="+1"
          >
            +
          </button>
        </div>
        <span className="text-[11.5px] tabular text-ink-3">
          of {totalPhysical} pcs in total
          {pack ? ` (× ${pack.label})` : ""}
        </span>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Btn
          variant="primary"
          size="sm"
          loading={pending}
          onClick={() => onSave(n)}
        >
          Save
        </Btn>
        <Btn
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </Btn>
        {pending && (
          <span className="inline-flex items-center gap-1 text-[11px] text-ink-3">
            <Loader2 size={12} className="animate-spin" /> Writing to Veeqo…
          </span>
        )}
      </div>
    </div>
  );
}
