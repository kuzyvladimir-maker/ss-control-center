"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RefreshCw,
  Loader2,
  AlertCircle,
  Search,
  X,
  Check,
  ShoppingCart,
} from "lucide-react";
import { Btn, FilterTabs, PageHead, type FilterTab } from "@/components/kit";
import { cn } from "@/lib/utils";
import { usePullToRefresh } from "@/lib/use-pull-to-refresh";
import {
  findCardByKey,
  isSameCard,
  patchCard,
} from "@/lib/procurement/card-key";
import {
  procurementShipByBucket,
  procurementShipBySortKey,
  resolveTotalPhysicalUnits,
  type ProcurementShipByBucket,
} from "@/lib/procurement/still-frozen";
import {
  ProcurementList,
  type ProcurementOrderCard,
  type CancellationFlag,
} from "./components/ProcurementList";
import type {
  CardAction,
  ActionResult,
  QuantityInquiryFlag,
} from "./components/ProcurementCard";
import {
  emptyPackagingNeeds,
  PACKAGING_CODES,
  type PackagingAction,
  type PackagingCode,
  type PackagingNeedsMap,
} from "@/lib/procurement/packaging-needs";
import {
  PackagingBuyCards,
  PackagingHeaderStrip,
  type PackagingDispatchResult,
  type PackagingUndoSnapshot,
} from "./components/PackagingSuppliesBar";

type SortKey = "shipBy" | "title";

interface ProcurementWarning {
  orderId: string;
  orderNumber: string;
  customerName: string | null;
  message: string;
}

import type { MissingInVeeqoOrder } from "@/lib/procurement/still-frozen-missing";
import { ChannelMark } from "@/lib/channel-brands";

const SORT_TABS: FilterTab<SortKey>[] = [
  { id: "shipBy", label: "By urgency" },
  { id: "title", label: "By title" },
];

type ShipByBucket = ProcurementShipByBucket;

/** Calendar-day bucket for the ship-by date (ET-anchored for YYYY-MM-DD Still
 *  Frozen ship dates, local-calendar day for Veeqo ISO timestamps). */
function shipByBucket(iso: string | null): ShipByBucket | null {
  return procurementShipByBucket(iso);
}

const SHIP_BY_OPTIONS: Array<{
  id: ShipByBucket;
  label: string;
  /** Tailwind classes for the button when active. */
  activeCls: string;
}> = [
  {
    id: "overdue",
    label: "Overdue",
    activeCls: "border-danger bg-danger-tint text-danger",
  },
  {
    id: "today",
    label: "Today",
    activeCls: "border-warn-strong bg-warn-tint text-warn-strong",
  },
  {
    id: "tomorrow",
    label: "Tomorrow",
    activeCls: "border-info bg-info-tint text-info",
  },
  {
    id: "dayafter",
    label: "In two days",
    activeCls: "border-green bg-green-soft text-green-ink",
  },
  {
    id: "later",
    label: "Later",
    activeCls: "border-rule-strong bg-bg-elev text-ink",
  },
];

const ACTION_PATH: Record<CardAction["kind"], string> = {
  bought: "bought",
  partial: "partial",
  undo: "undo",
};

export default function ProcurementPage() {
  const [cards, setCards] = useState<ProcurementOrderCard[]>([]);
  const [prioritiesBySku, setPrioritiesBySku] = useState<
    Record<string, string[]>
  >({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Orders Veeqo sent in a shape we can't read safely (broken item list,
  // a line id shared by two orders). Their items are NOT shown as cards —
  // a guessed product once got bought for the wrong order (2026-11-17).
  const [warnings, setWarnings] = useState<ProcurementWarning[]>([]);
  // Paid Still Frozen orders Veeqo never imported — shown read-only so they
  // are still bought (Still Frozen #1005, 2026-11-30).
  const [missingInVeeqo, setMissingInVeeqo] = useState<MissingInVeeqoOrder[]>([]);
  const [missingInVeeqoError, setMissingInVeeqoError] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>("shipBy");
  const [lastSync, setLastSync] = useState<Date | null>(null);
  // Live Walmart-side cancellation flags keyed by Veeqo order number
  // (== Walmart customerOrderId). Populated by a parallel call to
  // /api/procurement/walmart-cancellations after each items load and
  // each refresh — Vladimir's requirement that a cancellation check
  // runs every time data refreshes, so he never buys inventory for an
  // order the buyer is trying to cancel.
  const [cancellationFlags, setCancellationFlags] = useState<
    Record<string, CancellationFlag>
  >({});
  // Buyer quantity-inquiry state keyed by Walmart orderNumber. Loaded in
  // parallel with /items (same as the cancellation sweep) so the card chips
  // ("Customer asked · waiting" / "Reply received") paint moments after the list.
  const [inquiryFlags, setInquiryFlags] = useState<
    Record<string, QuantityInquiryFlag>
  >({});
  const [search, setSearch] = useState("");
  // Quick filter by sales channel (toggle: click = on, click again = off).
  // null = show all channels.
  const [channelFilter, setChannelFilter] = useState<
    "amazon" | "walmart" | "still_frozen" | "tiktok" | null
  >(null);
  // Quick filter by ship-by date bucket. null = show all dates.
  const [shipByFilter, setShipByFilter] = useState<ShipByBucket | null>(null);
  // Toggle: show ONLY orders ordered through Mike (Publix). false = show all.
  const [mikeOnly, setMikeOnly] = useState(false);

  // Pull-to-refresh on mobile. Returns easedPull in px (0..120).
  // Threshold 80 → release at that distance triggers a reload.
  const easedPull = usePullToRefresh(() => {
    void load();
  });

  // Packaging supplies need tracker (XS Publix green bags + S/M/L/XL foam coolers)
  const [packagingNeeds, setPackagingNeeds] = useState<PackagingNeedsMap>(
    () => emptyPackagingNeeds(),
  );
  const [packagingStatus, setPackagingStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [packagingError, setPackagingError] = useState<string | null>(null);
  const [packagingNotice, setPackagingNotice] = useState<string | null>(null);
  const packagingRevRef = useRef<number>(-1);
  const [sessionBoughtPackaging, setSessionBoughtPackaging] = useState<
    Partial<Record<PackagingCode, PackagingUndoSnapshot>>
  >({});
  const [sessionPartialUndoPackaging, setSessionPartialUndoPackaging] = useState<
    Partial<Record<PackagingCode, PackagingUndoSnapshot>>
  >({});

  const applyServerPackagingSnapshot = useCallback(
    (revision: number, items: PackagingNeedsMap) => {
      // Reject late GETs or out-of-order PATCH responses whose revision is older
      // than the newest server state already applied in this tab.
      if (revision < packagingRevRef.current) return false;
      packagingRevRef.current = revision;
      setPackagingNeeds(items);
      setPackagingStatus("ready");
      setPackagingError(null);
      return true;
    },
    [],
  );

  const loadPackaging = useCallback(async () => {
    setPackagingStatus((prev) => (prev === "ready" ? "ready" : "loading"));
    try {
      const r = await fetch("/api/procurement/packaging", { cache: "no-store" });
      const d = (await r.json().catch(() => null)) as {
        revision?: number;
        items?: PackagingNeedsMap;
        error?: string;
      } | null;
      if (!r.ok || !d?.items || typeof d.revision !== "number") {
        setPackagingStatus("error");
        setPackagingError(
          d?.error ?? `Could not load packaging needs (HTTP ${r.status})`,
        );
        return;
      }
      applyServerPackagingSnapshot(d.revision, d.items);
    } catch (e: unknown) {
      setPackagingStatus("error");
      setPackagingError(
        e instanceof Error ? e.message : "Could not load packaging needs",
      );
    }
  }, [applyServerPackagingSnapshot]);
  const loadPackagingRef = useRef(loadPackaging);
  loadPackagingRef.current = loadPackaging;

  const handlePackagingDispatch = useCallback(
    async (
      action: PackagingAction,
      undoBase?: { requested: number; remaining: number },
    ): Promise<PackagingDispatchResult> => {
      setPackagingNotice(null);
      try {
        const res = await fetch("/api/procurement/packaging", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(action),
        });
        const data = (await res.json().catch(() => null)) as {
          revision?: number;
          items?: PackagingNeedsMap;
          conflict?: boolean;
          error?: string;
        } | null;
        if (res.status === 409 && data?.items && typeof data.revision === "number") {
          applyServerPackagingSnapshot(data.revision, data.items);
          setSessionBoughtPackaging((prev) => {
            const next = { ...prev };
            delete next[action.code];
            return next;
          });
          setSessionPartialUndoPackaging((prev) => {
            const next = { ...prev };
            delete next[action.code];
            return next;
          });
          const conflictMsg =
            data.error ??
            "This item was updated elsewhere — refreshed to the latest count.";
          setPackagingNotice(conflictMsg);
          return { ok: false, error: conflictMsg };
        }
        if (!res.ok || !data?.items || typeof data.revision !== "number") {
          return {
            ok: false,
            error: data?.error ?? `HTTP ${res.status}`,
          };
        }
        applyServerPackagingSnapshot(data.revision, data.items);
        const producedRevision = data.items[action.code].revision;
        if (action.action === "bought_all" && undoBase) {
          setSessionBoughtPackaging((prev) => ({
            ...prev,
            [action.code]: { ...undoBase, producedRevision },
          }));
          setSessionPartialUndoPackaging((prev) => {
            const next = { ...prev };
            delete next[action.code];
            return next;
          });
        } else if (action.action === "bought_some" && undoBase) {
          setSessionPartialUndoPackaging((prev) => ({
            ...prev,
            [action.code]: { ...undoBase, producedRevision },
          }));
          setSessionBoughtPackaging((prev) => {
            const next = { ...prev };
            delete next[action.code];
            return next;
          });
        } else {
          // `set` or `restore` clears session bought/partial undo state for this code
          setSessionBoughtPackaging((prev) => {
            const next = { ...prev };
            delete next[action.code];
            return next;
          });
          setSessionPartialUndoPackaging((prev) => {
            const next = { ...prev };
            delete next[action.code];
            return next;
          });
        }
        return { ok: true };
      } catch (e: unknown) {
        return {
          ok: false,
          error: e instanceof Error ? e.message : "Network error",
        };
      }
    },
    [applyServerPackagingSnapshot],
  );

  // Bulk-select state
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkProgress, setBulkProgress] = useState<{
    done: number;
    total: number;
    errors: number;
  } | null>(null);

  // Keys are procurementCardKey(card) = "orderId:lineItemId" — never the line
  // id alone (two orders once came back sharing a line id, 2026-11-17).
  const toggleSelect = useCallback((cardKey: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(cardKey)) next.delete(cardKey);
      else next.add(cardKey);
      return next;
    });
  }, []);

  useEffect(() => {
    void load();
  }, []);

  async function load(opts?: { fresh?: boolean }) {
    setLoading(true);
    setError(null);
    // Deliberate refresh settles just-bought packaging cards cleanly, matching
    // how product cards settle out of the queue on refresh.
    setSessionBoughtPackaging({});
    setSessionPartialUndoPackaging({});
    setPackagingNotice(null);
    void loadPackagingRef.current();
    try {
      const res = await fetch(
        opts?.fresh ? "/api/procurement/items?fresh=1" : "/api/procurement/items",
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => null);
      // A malformed answer gets a readable error instead of a crash deep in
      // the card list.
      if (!data || !Array.isArray(data.cards)) {
        throw new Error(
          data?.error ?? "Procurement returned an unexpected answer — try again",
        );
      }
      const newCards: ProcurementOrderCard[] = data.cards;
      setCards(newCards);
      setWarnings(Array.isArray(data.warnings) ? data.warnings : []);
      setMissingInVeeqo(Array.isArray(data.missingInVeeqo) ? data.missingInVeeqo : []);
      setMissingInVeeqoError(typeof data.missingInVeeqoError === "string" ? data.missingInVeeqoError : null);
      setLastSync(new Date());

      // Background-load store priorities for the SKUs we just received.
      // Failure is non-fatal — the page still works without store chips.
      const skus = Array.from(
        new Set(newCards.map((c) => c.sku).filter(Boolean))
      );
      if (skus.length > 0) {
        try {
          const params = new URLSearchParams();
          for (const s of skus) params.append("sku", s);
          const r = await fetch(
            `/api/procurement/sku-stores?${params.toString()}`
          );
          if (r.ok) {
            const j = (await r.json()) as {
              prioritiesBySku?: Record<string, string[]>;
            };
            setPrioritiesBySku(j.prioritiesBySku ?? {});
          }
        } catch {
          /* non-fatal */
        }
      } else {
        setPrioritiesBySku({});
      }

      // Walmart-side cancellation sweep. We only need to check Walmart
      // channel orders (other channels have their own cancellation
      // surfaces). Non-fatal: if Walmart's API hiccups the page still
      // renders, the operator just won't see the red banner.
      const walmartOrderNumbers = Array.from(
        new Set(
          newCards
            .filter((c) => (c.channel ?? "").toLowerCase() === "walmart")
            .map((c) => c.orderNumber)
            .filter(Boolean),
        ),
      );
      if (walmartOrderNumbers.length > 0) {
        try {
          const r = await fetch("/api/procurement/walmart-cancellations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderNumbers: walmartOrderNumbers }),
          });
          if (r.ok) {
            const j = (await r.json()) as {
              results?: Record<string, CancellationFlag>;
            };
            setCancellationFlags(j.results ?? {});
          } else {
            setCancellationFlags({});
          }
        } catch {
          setCancellationFlags({});
        }
      } else {
        setCancellationFlags({});
      }

      // Buyer quantity-inquiry status sweep — same set of Walmart orders.
      // Non-fatal: a hiccup just means the chips don't paint this round.
      if (walmartOrderNumbers.length > 0) {
        try {
          const r = await fetch("/api/procurement/inquiry-status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderNumbers: walmartOrderNumbers }),
          });
          if (r.ok) {
            const j = (await r.json()) as {
              results?: Record<string, QuantityInquiryFlag>;
            };
            setInquiryFlags(j.results ?? {});
          } else {
            setInquiryFlags({});
          }
        } catch {
          setInquiryFlags({});
        }
      } else {
        setInquiryFlags({});
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Unknown error");
    } finally {
      setLoading(false);
    }
  }

  /**
   * Click-handler for the "Cancel on Walmart" button in the
   * CancellationBanner. Hits the cancel-order endpoint (which uses
   * Walmart reason code CUSTOMER_CHANGED_MIND) and, on success, removes
   * every line tied to that orderNumber from the local card list so
   * the entire order block disappears from the procurement queue.
   */
  const handleCancelWalmartOrder = useCallback(
    async (orderNumber: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const r = await fetch("/api/procurement/walmart-cancel-order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ orderNumber }),
        });
        const body = (await r.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
        };
        if (!r.ok || body.ok === false) {
          return {
            ok: false,
            error: body.error ?? `HTTP ${r.status}`,
          };
        }
        // Drop the cancelled order from the local list — Vladimir's
        // viewing intent is "procurement work to do", and a cancelled
        // order isn't work anymore.
        setCards((prev) => prev.filter((c) => c.orderNumber !== orderNumber));
        // Reflect the new state in the flag so the banner stays
        // showing the cancelled-state badge until the row leaves.
        setCancellationFlags((prev) => {
          const next = { ...prev };
          if (next[orderNumber]) {
            next[orderNumber] = {
              ...next[orderNumber],
              intentToCancel: false,
              isCancelled: true,
              status: "Cancelled",
            };
          }
          return next;
        });
        return { ok: true };
      } catch (e) {
        return {
          ok: false,
          error: e instanceof Error ? e.message : "Network error",
        };
      }
    },
    [],
  );

  /**
   * Mark every selected line item as "bought" — sequentially, since each
   * call reads-then-writes order state and parallel calls on the same
   * order would race. Errors are counted and reported but don't stop the
   * batch; the user gets a final tally.
   */
  const handleBulkBought = useCallback(async () => {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    setBulkProgress({ done: 0, total: ids.length, errors: 0 });

    let errors = 0;
    for (let i = 0; i < ids.length; i++) {
      const key = ids[i]!;
      const card = findCardByKey(cards, key);
      if (!card) {
        errors++;
        setBulkProgress({ done: i + 1, total: ids.length, errors });
        continue;
      }
      const { lineItemId, orderId } = card;
      try {
        const r = await fetch(
          `/api/procurement/items/${encodeURIComponent(lineItemId)}/bought`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId }),
          }
        );
        if (!r.ok) {
          errors++;
        } else {
          // Mark this card (this order's line only) as bought immediately
          setCards((prev) =>
            patchCard(prev, orderId, lineItemId, (c) => ({
              ...c,
              status: { kind: "bought" },
              remaining: 0,
            }))
          );
          setSelected((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      } catch {
        errors++;
      }
      setBulkProgress({ done: i + 1, total: ids.length, errors });
    }

    // Hold the final tally for a moment so the user sees the result
    setTimeout(() => setBulkProgress(null), 2500);
  }, [selected, cards]);

  const clearSelection = useCallback(() => setSelected(new Set()), []);

  // Optimistically flip a card to "Customer asked · waiting" right after the
  // QuantityInquiryModal reports a successful send. The poll cron later
  // upgrades it to ANSWERED/TIMEOUT, surfaced on the next refresh.
  const handleInquirySent = useCallback((orderNumber: string) => {
    setInquiryFlags((prev) => ({
      ...prev,
      [orderNumber]: {
        status: "SENT",
        sentAt: new Date().toISOString(),
        repliedAt: null,
        replyText: null,
        productTitle: null,
        orderedQty: null,
        totalUnits: null,
      },
    }));
  }, []);

  /**
   * Apply an action optimistically, then call the server. On failure the
   * UI reverts to the previous status. Cards that become "bought" stay
   * visible until the next refresh — that's the spec: the card does not
   * disappear, it only changes its visual status.
   */
  const runAction = useCallback(
    async (
      lineItemId: string,
      orderId: string,
      action: CardAction
    ): Promise<ActionResult> => {
      // Snapshot for rollback
      let previousStatus: ProcurementOrderCard["status"] = null;
      let previousRemaining = 0;

      const optimistic = (() => {
        if (action.kind === "bought") {
          return { kind: "bought" as const };
        }
        if (action.kind === "partial") {
          return { kind: "remain" as const, remaining: action.remaining };
        }
        return null;
      })();

      setCards((prev) =>
        prev.map((c) => {
          if (!isSameCard(c, orderId, lineItemId)) return c;
          previousStatus = c.status;
          previousRemaining = c.remaining;
          return {
            ...c,
            status: optimistic,
            remaining:
              action.kind === "partial"
                ? action.remaining
                : action.kind === "bought"
                  ? 0
                  : resolveTotalPhysicalUnits(c),
          };
        })
      );

      try {
        const res = await fetch(
          `/api/procurement/items/${encodeURIComponent(
            lineItemId
          )}/${ACTION_PATH[action.kind]}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              action.kind === "partial"
                ? { orderId, remaining: action.remaining }
                : { orderId }
            ),
          }
        );
        const json = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        if (!res.ok) {
          // Revert
          setCards((prev) =>
            patchCard(prev, orderId, lineItemId, (c) => ({
              ...c,
              status: previousStatus,
              remaining: previousRemaining,
            }))
          );
          return {
            ok: false,
            error: json.error ?? `HTTP ${res.status}`,
          };
        }
        return { ok: true };
      } catch (e: unknown) {
        // Revert
        setCards((prev) =>
          patchCard(prev, orderId, lineItemId, (c) => ({
            ...c,
            status: previousStatus,
            remaining: previousRemaining,
          }))
        );
        return {
          ok: false,
          error: e instanceof Error ? e.message : "Network error",
        };
      }
    },
    []
  );

  // Actions on lines of the SAME order run one after another: each one reads
  // the order's notes and appends a rewritten [PROCUREMENT] block, so two
  // quick clicks in parallel raced (2026-10-26 14:01 ET: two lines of one
  // order 1.5 s apart, the second failed with a Veeqo 502). Different orders
  // still run in parallel.
  const orderQueues = useRef(new Map<string, Promise<unknown>>());
  const handleAction = useCallback(
    (
      lineItemId: string,
      orderId: string,
      action: CardAction
    ): Promise<ActionResult> => {
      const queues = orderQueues.current;
      const run = (queues.get(orderId) ?? Promise.resolve()).then(() =>
        runAction(lineItemId, orderId, action)
      );
      const tail = run.catch(() => undefined);
      queues.set(orderId, tail);
      void tail.then(() => {
        if (queues.get(orderId) === tail) queues.delete(orderId);
      });
      return run;
    },
    [runAction]
  );

  // Filter by channel chip + ship-by chip, then by smart search query.
  // Search is tokenised: every whitespace-separated token must hit at
  // least one searchable field (productTitle, SKU, order#, customer,
  // store, channel). Matches the /shipping page's search behaviour so
  // multi-term queries like "kinder amazon" filter the way operators
  // type them.
  const filteredCards = useMemo(() => {
    let arr = cards;
    if (channelFilter === "still_frozen") {
      arr = arr.filter((c) => Boolean(c.stillFrozen));
    } else if (channelFilter) {
      arr = arr.filter((c) => c.channel.toLowerCase().includes(channelFilter));
    }
    if (shipByFilter) {
      arr = arr.filter((c) => shipByBucket(c.shipBy) === shipByFilter);
    }
    if (mikeOnly) {
      arr = arr.filter((c) => c.fromMike);
    }
    const tokens = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      arr = arr.filter((c) => {
        const cleanOrderNumber = c.orderNumber.replace(/^#/, "");
        const haystack = [
          c.productTitle,
          c.sku,
          c.orderNumber,
          cleanOrderNumber,
          `#${cleanOrderNumber}`,
          c.customerName,
          c.storeName,
          c.channel,
          c.stillFrozen?.variantTitle,
          c.stillFrozen?.shipDate,
          c.stillFrozen?.arrivalDate,
          c.stillFrozen?.arrivalDay,
          c.stillFrozen?.deferredShipDate ? "deferred" : null,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        for (const t of tokens) {
          if (!haystack.includes(t)) return false;
        }
        return true;
      });
    }
    return arr;
  }, [cards, search, channelFilter, shipByFilter, mikeOnly]);

  // Distinct orders ordered through Mike — drives the "From Mike (N)" chip.
  const mikeOrderCount = useMemo(() => {
    const ids = new Set<string>();
    for (const c of cards) if (c.fromMike) ids.add(c.orderId);
    return ids.size;
  }, [cards]);

  // Distinct Still Frozen orders — drives the conditional "Still Frozen" chip.
  const stillFrozenOrderCount = useMemo(() => {
    const ids = new Set<string>();
    for (const c of cards) if (c.stillFrozen) ids.add(c.orderId);
    return ids.size;
  }, [cards]);

  // Distinct TikTok Shop orders — drives the conditional "TikTok Shop" chip.
  const tiktokOrderCount = useMemo(() => {
    const ids = new Set<string>();
    for (const c of cards) if (c.channel.toLowerCase().includes("tiktok")) ids.add(c.orderId);
    return ids.size;
  }, [cards]);

  // Sort cards: by ship-by ascending (urgent first) OR by title alphabetically.
  // Cards with no ship-by sink to the bottom in the shipBy view.
  const sortedCards = useMemo(() => {
    const arr = [...filteredCards];
    if (sort === "shipBy") {
      arr.sort((a, b) => {
        const aT = procurementShipBySortKey(a.shipBy);
        const bT = procurementShipBySortKey(b.shipBy);
        if (aT !== bT) return aT - bT;
        // Same ship-by → keep order grouping intact via orderId
        return a.orderId.localeCompare(b.orderId);
      });
    } else {
      arr.sort((a, b) =>
        a.productTitle.localeCompare(b.productTitle, undefined, {
          sensitivity: "base",
        })
      );
    }
    return arr;
  }, [filteredCards, sort]);

  // Distinct order count — Vladimir compares this against Veeqo's "orders" count
  const orderCount = useMemo(() => {
    const ids = new Set(cards.map((c) => c.orderId));
    return ids.size;
  }, [cards]);

  const filteredOrderCount = useMemo(() => {
    const ids = new Set(filteredCards.map((c) => c.orderId));
    return ids.size;
  }, [filteredCards]);

  // Card-counts per ship-by bucket — shown as a small number on each chip
  // so Vladimir sees urgency at a glance without applying the filter.
  // Counted distinct orders, not line items, to mirror the procurement list
  // grouping.
  const shipByCounts = useMemo(() => {
    const counts: Record<ShipByBucket, Set<string>> = {
      overdue: new Set(),
      today: new Set(),
      tomorrow: new Set(),
      dayafter: new Set(),
      later: new Set(),
    };
    // Apply channel filter only — search shouldn't change urgency overview
    const base =
      channelFilter === "still_frozen"
        ? cards.filter((c) => Boolean(c.stillFrozen))
        : channelFilter
          ? cards.filter((c) =>
              c.channel.toLowerCase().includes(channelFilter)
            )
          : cards;
    for (const c of base) {
      const b = shipByBucket(c.shipBy);
      if (b) counts[b].add(c.orderId);
    }
    return {
      overdue: counts.overdue.size,
      today: counts.today.size,
      tomorrow: counts.tomorrow.size,
      dayafter: counts.dayafter.size,
      later: counts.later.size,
    };
  }, [cards, channelFilter]);

  return (
    <div className="mx-auto w-full max-w-[820px] px-4 pb-12 pt-5 sm:px-6">
      {/* Pull-to-refresh indicator. Sits below the App Shell Header and
          fades in / scales up as the user pulls. Past the 80px threshold
          the icon flips so the gesture feels confirmed before release. */}
      {easedPull > 0 && (
        <div
          className="pointer-events-none fixed inset-x-0 z-40 flex justify-center"
          style={{ top: "calc(var(--topbar-height) + 8px)" }}
        >
          <div
            className="flex items-center gap-2 rounded-full bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-2 shadow-md ring-1 ring-rule"
            style={{
              opacity: Math.min(1, easedPull / 40),
              transform: `translateY(${Math.min(28, easedPull / 4)}px)`,
            }}
          >
            <RefreshCw
              size={14}
              className={cn(
                "transition-transform duration-200",
                easedPull >= 80 && "rotate-180 text-green"
              )}
            />
            <span>
              {easedPull >= 80
                ? "Release to refresh"
                : "Pull to refresh"}
            </span>
          </div>
        </div>
      )}
      <PageHead
        title="Procurement"
        subtitle={
          <>
            {search || channelFilter || shipByFilter || mikeOnly ? (
              <>
                <span className="font-medium text-ink-2">
                  {filteredOrderCount} of {orderCount} orders
                </span>
                <span className="text-ink-4">·</span>
                <span>
                  {filteredCards.length} of {cards.length} items
                </span>
              </>
            ) : (
              <>
                <span className="font-medium text-ink-2">
                  {orderCount} orders
                </span>
                <span className="text-ink-4">·</span>
                <span>{cards.length} items</span>
              </>
            )}
            {lastSync && (
              <>
                <span className="text-ink-4">·</span>
                <span className="font-mono text-[11.5px]">
                  Updated {lastSync.toLocaleTimeString("en-US", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </>
            )}
          </>
        }
      />

      {/* Sticky filter toolbar — search, channel/ship-by chips, sort tabs,
          and a persistent "Refresh" button. Sticks under the Header so all
          of this is reachable at any scroll depth. */}
      <div className="sticky top-0 z-20 -mx-4 mb-3 border-b border-rule bg-bg/95 px-4 pb-2 pt-2 backdrop-blur-sm sm:-mx-6 sm:px-6">
        {/* Row 1: Search + persistent refresh */}
        <div className="flex items-center gap-2">
          <div className="flex min-h-10 flex-1 items-center gap-2 rounded-lg border border-rule bg-surface px-3 py-2.5 md:min-h-0 md:py-2">
            <Search size={15} className="text-ink-3" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by product, SKU, order #, customer, store, channel…"
              className="flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-4"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-3 hover:bg-bg-elev hover:text-ink md:h-6 md:w-6"
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => void load({ fresh: true })}
            disabled={loading}
            className="inline-flex h-10 items-center gap-1.5 rounded-md border border-rule bg-surface px-3 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-bg-elev hover:text-ink disabled:opacity-60 md:h-9"
            aria-label="Refresh the list"
            title="Refresh"
          >
            <RefreshCw
              size={14}
              className={cn(loading && "animate-spin")}
            />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>

        {/* Row 2: Quick filter chips — channels + ship-by, single horizontal
            scrollable row so they all fit on a 380px iPhone. */}
        <div className="-mx-4 mt-2 flex items-center gap-1.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:-mx-6 sm:px-6 [&::-webkit-scrollbar]:hidden">
          {/* Brand-coloured channel toggles — matches the visual language of
              the Shipping Labels page so the same chip means the same thing
              everywhere. Amazon: orange wordmark with the smile underline;
              Walmart: blue wordmark with the yellow spark. */}
          <button
            type="button"
            onClick={() =>
              setChannelFilter((prev) => (prev === "amazon" ? null : "amazon"))
            }
            aria-pressed={channelFilter === "amazon"}
            title="Amazon orders only"
            className={cn(
              "group relative shrink-0 rounded-md border px-3.5 pb-2 pt-1.5 text-[13px] font-semibold leading-none transition",
              channelFilter === "amazon"
                ? "border-[#ff9900] bg-[#ff9900]/10 text-[#232f3e] shadow-sm"
                : "border-rule bg-surface text-ink-2 hover:border-[#ff9900]/60 hover:text-ink-1"
            )}
          >
            <span className="lowercase tracking-tight">amazon</span>
            <span
              className={cn(
                "absolute bottom-1 left-3.5 right-3.5 h-[3px] rounded-full transition",
                channelFilter === "amazon"
                  ? "bg-[#ff9900]"
                  : "bg-[#ff9900]/40 group-hover:bg-[#ff9900]/70"
              )}
            />
          </button>
          <button
            type="button"
            onClick={() =>
              setChannelFilter((prev) => (prev === "walmart" ? null : "walmart"))
            }
            aria-pressed={channelFilter === "walmart"}
            title="Walmart orders only"
            className={cn(
              "flex shrink-0 items-center gap-1.5 rounded-md border px-3.5 py-1.5 text-[13px] font-bold leading-none tracking-tight transition",
              channelFilter === "walmart"
                ? "border-[#0071dc] bg-[#0071dc] text-white shadow-sm"
                : "border-rule bg-surface text-[#0071dc] hover:border-[#0071dc]/60"
            )}
          >
            <span className="text-[15px] leading-none text-[#ffc220]">✲</span>
            <span>Walmart</span>
          </button>

          {stillFrozenOrderCount > 0 && (
            <button
              type="button"
              onClick={() =>
                setChannelFilter((prev) =>
                  prev === "still_frozen" ? null : "still_frozen",
                )
              }
              aria-pressed={channelFilter === "still_frozen"}
              title="Still Frozen orders only"
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2.5 text-[12px] font-semibold transition-colors",
                channelFilter === "still_frozen"
                  ? "border-[#5b8b1f] bg-[#95bf47]/15 text-[#3f6212]"
                  : "border-rule bg-surface text-ink-2 hover:border-[#95bf47] hover:text-ink-1",
              )}
            >
              Still Frozen
              <span className="tabular text-[10.5px] font-semibold">
                {stillFrozenOrderCount}
              </span>
            </button>
          )}

          {tiktokOrderCount > 0 && (
            <button
              type="button"
              onClick={() =>
                setChannelFilter((prev) =>
                  prev === "tiktok" ? null : "tiktok",
                )
              }
              aria-pressed={channelFilter === "tiktok"}
              title="TikTok Shop orders only"
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-semibold transition-colors",
                channelFilter === "tiktok"
                  ? "border-black bg-black text-white"
                  : "border-rule bg-surface text-ink-2 hover:border-ink hover:text-ink-1",
              )}
            >
              <span className="text-[11px] leading-none text-[#fe2c55]">●</span>
              TikTok Shop
              <span className="tabular text-[10.5px] font-semibold">
                {tiktokOrderCount}
              </span>
            </button>
          )}

          {/* "From Mike" status filter — isolates orders ordered through Mike
              (Publix). Only rendered when at least one such order exists.
              Bright amber to match the per-card badge. */}
          {mikeOrderCount > 0 && (
            <button
              type="button"
              onClick={() => setMikeOnly((prev) => !prev)}
              aria-pressed={mikeOnly}
              title="Only orders placed through Mike"
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2.5 text-[12px] font-semibold transition-colors",
                mikeOnly
                  ? "border-[#fb923c] bg-[#fb923c]/15 text-[#c2410c]"
                  : "border-rule bg-surface text-ink-2 hover:border-[#fb923c]/60 hover:text-ink-1"
              )}
            >
              From Mike
              <span className="tabular text-[10.5px] font-semibold">
                {mikeOrderCount}
              </span>
            </button>
          )}

          {/* Divider */}
          <span className="mx-1 h-4 w-px shrink-0 bg-rule" aria-hidden />

          {/* "All days" — resets the ship-by filter; always shown, active when
              shipByFilter == null. */}
          <button
            type="button"
            onClick={() => setShipByFilter(null)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center rounded-md border px-2.5 text-[12px] font-medium transition-colors",
              shipByFilter === null
                ? "border-rule-strong bg-bg-elev text-ink"
                : "border-rule bg-surface text-ink-2 hover:bg-bg-elev"
            )}
            aria-pressed={shipByFilter === null}
          >
            All days
          </button>
          {SHIP_BY_OPTIONS.map((opt) => {
            const count = shipByCounts[opt.id];
            const active = shipByFilter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() =>
                  setShipByFilter((prev) => (prev === opt.id ? null : opt.id))
                }
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium transition-colors",
                  active
                    ? opt.activeCls
                    : "border-rule bg-surface text-ink-2 hover:bg-bg-elev"
                )}
                aria-pressed={active}
              >
                {opt.label}
                {count > 0 && (
                  <span
                    className={cn(
                      "tabular text-[10.5px] font-semibold",
                      active ? "" : "text-ink-3"
                    )}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Row 2.5: Packaging supplies strip (XS Publix green bags + S/M/L/XL coolers) */}
        <PackagingHeaderStrip
          items={packagingNeeds}
          onDispatch={handlePackagingDispatch}
        />

        {/* Row 3: Sort tabs */}
        <FilterTabs
          tabs={SORT_TABS}
          active={sort}
          onChange={setSort}
          className="mt-2"
        />
      </div>

      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-danger/20 bg-danger-tint px-3 py-2 text-[13px] text-danger">
          <AlertCircle size={16} className="mt-0.5 shrink-0" />
          <div>
            <div className="font-medium">Could not load</div>
            <div className="text-[12px] opacity-80">{error}</div>
          </div>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-danger/20 bg-danger-tint px-3 py-2 text-[13px] text-danger">
          <AlertCircle size={16} className="mt-0.5 shrink-0" />
          <div>
            <div className="font-medium">
              {warnings.length === 1
                ? "1 order could not be read from Veeqo"
                : `${warnings.length} orders could not be read from Veeqo`}
            </div>
            <ul className="mt-1 space-y-1 text-[12px] opacity-90">
              {warnings.map((w) => (
                <li key={`${w.orderId}:${w.message}`}>
                  <span className="font-medium">{w.orderNumber}</span>
                  {w.customerName ? ` · ${w.customerName}` : ""} — {w.message}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {missingInVeeqoError && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-warn/30 bg-warn-tint px-3 py-2 text-[12.5px] text-warn">
          <AlertCircle size={16} className="shrink-0" /> {missingInVeeqoError}
        </div>
      )}
      {missingInVeeqo.map((order) => (
        <section key={order.shopifyOrderId} aria-label={`Still Frozen ${order.orderNumber}`}
          className="mb-3 overflow-hidden rounded-lg border border-warn/40 bg-surface">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule bg-warn-tint px-4 py-2.5 text-[12.5px]">
            <ChannelMark channel="still-frozen" />
            <span className="font-semibold text-ink">Still Frozen {order.orderNumber}</span>
            <span className="text-warn">Paid in Shopify · not in Veeqo yet</span>
            {order.shipDate && <span className="text-ink-2">Ship date {order.shipDate}</span>}
            <a className="ml-auto text-[12px] font-medium text-ink-2 underline underline-offset-2 hover:text-ink"
              href={`https://admin.shopify.com/store/a3de02-41/orders/${order.shopifyOrderId}`}
              target="_blank" rel="noreferrer">Open in Shopify</a>
          </div>
          <ul className="divide-y divide-rule">
            {order.items.map((item) => (
              <li key={item.sku} className="px-4 py-3">
                <div className="text-[14px] text-ink">{item.title}</div>
                <div className="mt-1 text-[11.5px] text-ink-3">SKU: {item.sku}</div>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-ink-2">
                  <span className="rounded-md bg-green-soft px-2 py-1 text-[13px] font-semibold text-green-ink">Buy: {item.buy} pcs</span>
                  <span>{item.quantity} × {item.packLabel ?? item.variantTitle}</span>
                </div>
              </li>
            ))}
          </ul>
          <p className="border-t border-rule px-4 py-2 text-[11.5px] text-ink-3">
            Veeqo has not imported this order, so it cannot be marked bought here or shipped from /shipping. Buy from this list; the regular card replaces it once Veeqo imports the order.
          </p>
        </section>
      ))}

      {packagingStatus === "error" && (
        <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-warn/30 bg-warn-tint px-3 py-2 text-[12.5px] text-warn-strong">
          <div className="flex items-center gap-2">
            <AlertCircle size={15} className="shrink-0" />
            <span>
              {packagingError ?? "Could not load packaging supplies list"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadPackaging()}
            className="shrink-0 font-semibold underline underline-offset-2 hover:opacity-80"
          >
            Retry
          </button>
        </div>
      )}

      {packagingNotice && (
        <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-warn/30 bg-warn-tint px-3 py-2 text-[12.5px] text-warn-strong">
          <div className="flex items-center gap-2">
            <AlertCircle size={15} className="shrink-0" />
            <span>{packagingNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setPackagingNotice(null)}
            aria-label="Dismiss packaging notice"
            className="shrink-0 rounded p-0.5 hover:bg-black/5"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <PackagingBuyCards
        items={packagingNeeds}
        sessionBought={sessionBoughtPackaging}
        sessionPartialUndo={sessionPartialUndoPackaging}
        onDispatch={handlePackagingDispatch}
      />

      {loading && cards.length === 0 ? (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-rule bg-surface px-4 py-12 text-[13px] text-ink-3">
          <Loader2 size={16} className="animate-spin" />
          Loading the list from Veeqo…
        </div>
      ) : !loading &&
        cards.length === 0 &&
        !error &&
        missingInVeeqo.length === 0 &&
        packagingStatus === "ready" &&
        !PACKAGING_CODES.some(
          (code) =>
            packagingNeeds[code].remaining > 0 ||
            sessionBoughtPackaging[code] !== undefined,
        ) ? (
        <div className="rounded-lg border border-rule bg-surface px-4 py-12 text-center text-[13px] text-ink-3">
          The list is empty — everything is bought
        </div>
      ) : (
        cards.length > 0 && (
          <ProcurementList
            cards={sortedCards}
            onAction={handleAction}
            prioritiesBySku={prioritiesBySku}
            selected={selected}
            onToggleSelect={toggleSelect}
            onPrioritiesSaved={(sku, storeNames) =>
              setPrioritiesBySku((prev) => ({ ...prev, [sku]: [...storeNames] }))
            }
            cancellationFlags={cancellationFlags}
            onCancelWalmartOrder={handleCancelWalmartOrder}
            inquiryFlags={inquiryFlags}
            onInquirySent={handleInquirySent}
          />
        )
      )}

      {/* Bulk action bar — appears when 1+ selected */}
      {(selected.size > 0 || bulkProgress) && (
        <div
          className="fixed inset-x-0 bottom-0 z-40 border-t border-rule bg-surface px-4 py-3 shadow-[0_-8px_24px_-12px_rgba(21,32,27,0.18)]"
          style={{
            paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom))",
          }}
        >
          <div className="mx-auto flex max-w-[820px] items-center gap-2">
            {bulkProgress ? (
              <>
                <Loader2
                  size={15}
                  className={cn(
                    "shrink-0",
                    bulkProgress.done < bulkProgress.total &&
                      "animate-spin text-green"
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-ink">
                    {bulkProgress.done < bulkProgress.total
                      ? `Saving… ${bulkProgress.done} of ${bulkProgress.total}`
                      : bulkProgress.errors === 0
                        ? `Done — ${bulkProgress.total} marked`
                        : `${bulkProgress.total - bulkProgress.errors} marked, ${bulkProgress.errors} failed`}
                  </div>
                  {bulkProgress.errors > 0 && (
                    <div className="text-[11.5px] tabular text-danger">
                      Veeqo errors — refresh the page and check what actually
                      got written
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <ShoppingCart size={15} className="shrink-0 text-ink-2" />
                <div className="min-w-0 flex-1 text-[13px] font-semibold text-ink">
                  Selected: {selected.size}{" "}
                  {selected.size === 1 ? "item" : "items"}
                </div>
                <Btn
                  variant="ghost"
                  size="md"
                  onClick={clearSelection}
                  icon={<X size={14} />}
                >
                  Clear
                </Btn>
                <Btn
                  variant="primary"
                  size="md"
                  onClick={handleBulkBought}
                  icon={<Check size={14} />}
                >
                  Bought everything
                </Btn>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
