import {
  getStillFrozenOrder,
  type StillFrozenOrderDetails,
} from "@/lib/still-frozen/order";
import { isVeeqoTransientError, veeqoFetch } from "@/lib/veeqo/client";
import { isMalformedVeeqoOrder, WRITE_FIELDS } from "@/lib/veeqo/normalize";
import {
  getOrderTags,
  PROCUREMENT_TAGS,
  bulkTagOrders,
  bulkUntagOrders,
  getTagId,
} from "@/lib/veeqo/tags";
import { getInternalNotes } from "@/lib/veeqo/notes";
import {
  parseProcurementBlock,
  serializeProcurementBlock,
  type LineItemStatus,
  type ProcurementBlock,
} from "@/lib/veeqo/procurement-notes-parser";
import { decideOrderTags } from "./multi-item-status";
import { partitionStillFrozenOrderLines } from "./still-frozen";

export type ProcurementAction =
  | { kind: "bought" }
  | { kind: "partial"; remaining: number }
  | { kind: "undo" };

interface VeeqoOrder {
  id?: string | number;
  tags?: unknown;
  line_items?: Array<{
    id?: string | number;
    remote_id?: string | number | null;
    sku?: string;
    sellable?: {
      sku_code?: string;
      sku?: string;
      title?: string;
      product_title?: string;
      product?: { title?: string; name?: string };
    };
  }>;
  [k: string]: unknown;
}

export interface ProcurementActionDeps {
  fetchVeeqo?: (path: string, init?: RequestInit) => Promise<unknown>;
  loadStillFrozenOrder?: (
    rawVeeqoOrder: unknown,
  ) => Promise<StillFrozenOrderDetails | null>;
  resolveTagId?: (name: string) => Promise<number | null>;
  addOrderTags?: (orderIds: string[], tagIds: number[]) => Promise<unknown>;
  removeOrderTags?: (orderIds: string[], tagIds: number[]) => Promise<unknown>;
  verifyRetryDelayMs?: number;
}

/**
 * Refuse to write anything unless Veeqo gave us THIS order in a readable
 * shape. 2026-11-17: Veeqo flapped between a normal body and one whose
 * `line_items` was another customer's whole order; a guessed item list let a
 * "Bought" write a note + Placed tag onto order 113-4365835-6488256 for a line
 * that belongs to 114-8255419-4685824. Nothing is written in either case.
 */
export function assertOrderReadable(order: unknown, orderId: string): void {
  const o = (order ?? {}) as Record<string, unknown>;
  if (String(o.id ?? "") !== String(orderId)) {
    throw new Error(
      `Veeqo answered with a different order (asked ${orderId}, got ${String(o.id ?? "nothing")}) — nothing was saved. Refresh and try again.`,
    );
  }
  if (isMalformedVeeqoOrder(order, WRITE_FIELDS)) {
    throw new Error(
      `Veeqo sent order ${String(o.number ?? orderId)} with an unreadable item list or tags — nothing was saved. Refresh in a minute, or check the order in Veeqo.`,
    );
  }
}

const MANAGED_TAGS: ReadonlyArray<string> = [
  PROCUREMENT_TAGS.PLACED,
  PROCUREMENT_TAGS.NEED_MORE,
];

/** Short, human-readable name to put inside the [PROCUREMENT] block line. */
function shortNameFor(
  li: NonNullable<VeeqoOrder["line_items"]>[number],
  overrideTitle?: string | null,
): string {
  const sellable = li.sellable ?? {};
  const product = sellable.product ?? {};
  const raw =
    (overrideTitle?.trim() || null) ??
    product.title ??
    product.name ??
    sellable.product_title ??
    sellable.title ??
    `li-${li.id ?? "?"}`;
  return raw.length > 40 ? raw.slice(0, 37).trimEnd() + "…" : raw;
}

/**
 * Apply a procurement action to an order and persist it back to Veeqo.
 *
 * Two side effects, sent as separate API calls because Veeqo handles them
 * via different endpoints:
 *
 *   1. employee_notes — appended via PUT /orders/{id} with the Rails
 *      nested-attributes shape:
 *        { order: { employee_notes_attributes: [{ text: "[PROCUREMENT]…" }] } }
 *      Notes are append-only; the parser picks the LAST [PROCUREMENT] block.
 *
 *   2. tags — POST/DELETE /bulk_tagging with { order_ids, tag_ids }.
 *      tags_attributes / tag_list / etc. on /orders/{id} return 200 but
 *      silently no-op (verified empirically — see docs/wiki/veeqo-quirks.md).
 *      The /bulk_tagging endpoint is the only working path for adding /
 *      removing tags on existing orders.
 */
export async function applyProcurementAction(
  orderId: string,
  lineItemId: string,
  action: ProcurementAction,
  deps: ProcurementActionDeps = {},
): Promise<{
  lineItemId: string;
  newStatus: LineItemStatus | null;
  managedTags: string[];
  tagsVerified: boolean;
  veeqoResponse?: unknown;
}> {
  const fetchVeeqo = deps.fetchVeeqo ?? veeqoFetch;
  const loadStillFrozen = deps.loadStillFrozenOrder ?? getStillFrozenOrder;
  const resolveTagId = deps.resolveTagId ?? getTagId;
  const addOrderTags = deps.addOrderTags ?? bulkTagOrders;
  const removeOrderTags = deps.removeOrderTags ?? bulkUntagOrders;
  const verifyRetryDelayMs = deps.verifyRetryDelayMs ?? 1000;

  // --- 1. Fetch current order state ---------------------------------------
  const order = (await fetchVeeqo(`/orders/${orderId}`)) as VeeqoOrder;
  assertOrderReadable(order, orderId);
  const lineItems = Array.isArray(order.line_items) ? order.line_items : [];
  const allLineItemIds = lineItems
    .map((li) => String(li.id ?? ""))
    .filter(Boolean);

  if (!allLineItemIds.includes(lineItemId)) {
    throw new Error(
      `Line item ${lineItemId} not found on order ${orderId}`
    );
  }

  // For Still Frozen orders, load Shopify line metadata BEFORE mutating notes
  // or tags. If Still Frozen is unreachable, `loadStillFrozen` throws and we
  // fail closed without touching Veeqo. Excluded `SF-DLV-*` / `SF delivery code`
  // lines are omitted from `procurableLineItemIds` so buying the real item(s)
  // transitions the order cleanly to `Placed` instead of sticking on `Need More`.
  const stillFrozen = await loadStillFrozen(order);
  let procurableLineItemIds = allLineItemIds;
  const sfTitleByLineId = new Map<string, string>();
  if (stillFrozen !== null) {
    const partitioned = partitionStillFrozenOrderLines(lineItems, stillFrozen);
    if (!partitioned.ok) {
      throw new Error(`${partitioned.error} Nothing was saved.`);
    }
    if (
      action.kind !== "undo" &&
      partitioned.excludedServiceLineIds.has(lineItemId)
    ) {
      throw new Error(
        `Line item ${lineItemId} is a Still Frozen delivery code on order ${orderId} and does not require procurement.`,
      );
    }
    procurableLineItemIds = partitioned.procurable.map((p) => p.lineItemId);
    for (const p of partitioned.procurable) {
      if (p.sfLine.title.trim()) {
        sfTitleByLineId.set(p.lineItemId, p.sfLine.title.trim());
      }
    }
  }

  const currentNotes = getInternalNotes(order as Record<string, unknown>);
  const block = parseProcurementBlock(currentNotes);

  // --- 2. Mutate the [PROCUREMENT] block for this line --------------------
  const newStatuses = new Map(block.items);
  let newStatusForLine: LineItemStatus | null;

  if (action.kind === "bought") {
    newStatusForLine = { kind: "bought" };
    newStatuses.set(lineItemId, newStatusForLine);
  } else if (action.kind === "partial") {
    if (
      !Number.isFinite(action.remaining) ||
      action.remaining <= 0 ||
      !Number.isInteger(action.remaining)
    ) {
      throw new Error("partial.remaining must be a positive integer");
    }
    newStatusForLine = { kind: "remain", remaining: action.remaining };
    newStatuses.set(lineItemId, newStatusForLine);
  } else {
    newStatuses.delete(lineItemId);
    newStatusForLine = null;
  }

  const newBlock: ProcurementBlock = { items: newStatuses };

  const shortNames = new Map<string, string>();
  for (const li of lineItems) {
    const id = String(li.id ?? "");
    if (!id) continue;
    shortNames.set(id, shortNameFor(li, sfTitleByLineId.get(id)));
  }

  const newBlockText = serializeProcurementBlock(newBlock, shortNames);

  // --- 3. Decide the order-level managed tags -----------------------------
  const { addPlaced, addNeedMore } = decideOrderTags(
    procurableLineItemIds,
    newStatuses
  );
  const desiredManagedTags = new Set<string>();
  if (addPlaced) desiredManagedTags.add(PROCUREMENT_TAGS.PLACED);
  if (addNeedMore) desiredManagedTags.add(PROCUREMENT_TAGS.NEED_MORE);

  const currentTags = getOrderTags(order as never);
  const currentManaged = new Set(
    currentTags
      .filter((t) => MANAGED_TAGS.includes(t.name))
      .map((t) => t.name)
  );
  const tagsToAdd: string[] = [];
  const tagsToRemove: string[] = [];
  for (const name of desiredManagedTags) {
    if (!currentManaged.has(name)) tagsToAdd.push(name);
  }
  for (const name of currentManaged) {
    if (!desiredManagedTags.has(name)) tagsToRemove.push(name);
  }

  // --- 4. Persist notes (PUT /orders/{id}) --------------------------------
  const notesPayload: Record<string, unknown> = {};
  if (newBlockText) {
    // APPEND a new note containing the latest [PROCUREMENT] state. The parser
    // picks the LAST block found in concatenated notes, so older blocks
    // become inert.
    notesPayload.employee_notes_attributes = [{ text: newBlockText }];
  } else if (currentNotes.includes("[PROCUREMENT]")) {
    // Undo to empty state — just append an empty marker so the latest block
    // is empty (parser returns no items).
    notesPayload.employee_notes_attributes = [
      { text: "[PROCUREMENT]\n[/PROCUREMENT]" },
    ];
  }

  let veeqoResponse: unknown = undefined;
  if (Object.keys(notesPayload).length > 0) {
    veeqoResponse = await putNotesOnce(
      orderId,
      notesPayload,
      newStatuses,
      fetchVeeqo,
    );
  }

  // --- 5. Persist managed tags via /bulk_tagging --------------------------
  // Resolve names to ids. If a tag doesn't exist in Veeqo yet we silently
  // skip (rather than fail the whole action) — the notes block is the
  // source of truth, the tag is just visual sugar.
  if (tagsToAdd.length > 0) {
    const ids: number[] = [];
    for (const name of tagsToAdd) {
      const id = await resolveTagId(name);
      if (id != null) ids.push(id);
    }
    if (ids.length > 0) await addOrderTags([orderId], ids);
  }
  if (tagsToRemove.length > 0) {
    const ids: number[] = [];
    for (const name of tagsToRemove) {
      const id = await resolveTagId(name);
      if (id != null) ids.push(id);
    }
    if (ids.length > 0) await removeOrderTags([orderId], ids);
  }

  // --- 6. Verify the tags actually landed --------------------------------
  // Veeqo has answered /bulk_tagging with 200 while the tag never appeared
  // (2026-10-19: four orders vanished from Procurement yet sat at "Waiting
  // for procurement" on Shipping). Re-read, re-apply the missing part once,
  // and report. Shipping no longer depends on the tag alone — it reads the
  // notes too (src/lib/procurement/placed.ts) — so a residual mismatch is
  // logged, not thrown.
  let tagsVerified = true;
  if (tagsToAdd.length > 0 || tagsToRemove.length > 0) {
    tagsVerified = await verifyManagedTags(
      orderId,
      desiredManagedTags,
      fetchVeeqo,
      resolveTagId,
      addOrderTags,
      removeOrderTags,
      verifyRetryDelayMs,
    );
  }

  return {
    lineItemId,
    newStatus: newStatusForLine,
    managedTags: Array.from(desiredManagedTags),
    tagsVerified,
    veeqoResponse,
  };
}

function sameStatuses(
  a: ReadonlyMap<string, LineItemStatus>,
  b: ReadonlyMap<string, LineItemStatus>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, s] of a) {
    const o = b.get(id);
    if (!o || o.kind !== s.kind) return false;
    if (s.kind === "remain" && o.kind === "remain" && o.remaining !== s.remaining)
      return false;
  }
  return true;
}

/** Append the [PROCUREMENT] note, surviving a Veeqo gateway blip.
 *  The PUT appends a note, so it is never blindly re-sent: after a 5xx /
 *  network failure the outcome is unknown, so re-read the order and send
 *  again only when the latest block does not already hold `desired`
 *  (2026-10-26: a 502 HTML page failed a "bought" click on /procurement). */
export async function putNotesOnce(
  orderId: string,
  notesPayload: Record<string, unknown>,
  desired: ReadonlyMap<string, LineItemStatus>,
  fetchVeeqo: (path: string, init?: RequestInit) => Promise<unknown> = veeqoFetch,
): Promise<unknown> {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchVeeqo(`/orders/${orderId}`, {
        method: "PUT",
        body: JSON.stringify({ order: notesPayload }),
      });
    } catch (e) {
      if (!isVeeqoTransientError(e) || attempt >= MAX_ATTEMPTS) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      const order = (await fetchVeeqo(`/orders/${orderId}`)) as VeeqoOrder;
      const landed = parseProcurementBlock(
        getInternalNotes(order as Record<string, unknown>),
      ).items;
      if (sameStatuses(landed, desired)) return null;
      console.warn("[procurement] notes PUT failed and did not land, re-sending", {
        orderId,
        attempt,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

function managedDiff(
  order: VeeqoOrder,
  desired: ReadonlySet<string>,
): { add: string[]; remove: string[] } {
  const present = new Set(
    getOrderTags(order as never)
      .map((t) => t.name)
      .filter((n) => MANAGED_TAGS.includes(n)),
  );
  return {
    add: [...desired].filter((n) => !present.has(n)),
    remove: [...present].filter((n) => !desired.has(n)),
  };
}

async function tagIdsFor(
  names: string[],
  resolveTagId: (name: string) => Promise<number | null>,
): Promise<number[]> {
  const ids: number[] = [];
  for (const name of names) {
    const id = await resolveTagId(name);
    if (id != null) ids.push(id);
  }
  return ids;
}

/** Re-read the order; if the managed tags differ from `desired`, re-apply
 *  the difference once and re-check. Never throws — returns whether the
 *  order ended up with exactly the desired managed tags. */
async function verifyManagedTags(
  orderId: string,
  desired: ReadonlySet<string>,
  fetchVeeqo: (path: string, init?: RequestInit) => Promise<unknown>,
  resolveTagId: (name: string) => Promise<number | null>,
  addOrderTags: (orderIds: string[], tagIds: number[]) => Promise<unknown>,
  removeOrderTags: (orderIds: string[], tagIds: number[]) => Promise<unknown>,
  retryDelayMs: number,
): Promise<boolean> {
  try {
    const first = (await fetchVeeqo(`/orders/${orderId}`)) as VeeqoOrder;
    const diff = managedDiff(first, desired);
    if (diff.add.length === 0 && diff.remove.length === 0) return true;

    console.warn("[procurement] tag did not land, re-applying", {
      orderId,
      ...diff,
    });
    const addIds = await tagIdsFor(diff.add, resolveTagId);
    if (addIds.length > 0) await addOrderTags([orderId], addIds);
    const removeIds = await tagIdsFor(diff.remove, resolveTagId);
    if (removeIds.length > 0) await removeOrderTags([orderId], removeIds);

    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    const second = (await fetchVeeqo(`/orders/${orderId}`)) as VeeqoOrder;
    const left = managedDiff(second, desired);
    const ok = left.add.length === 0 && left.remove.length === 0;
    if (!ok) {
      console.error("[procurement] tag still missing after retry", {
        orderId,
        ...left,
      });
    }
    return ok;
  } catch (e) {
    console.error("[procurement] tag verification failed", {
      orderId,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}
