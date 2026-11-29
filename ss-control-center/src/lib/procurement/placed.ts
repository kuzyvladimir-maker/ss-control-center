import {
  getStillFrozenOrder,
  type StillFrozenOrderDetails,
} from "@/lib/still-frozen/order";
import { getInternalNotes } from "@/lib/veeqo/notes";
import { parseProcurementBlock } from "@/lib/veeqo/procurement-notes-parser";
import { PROCUREMENT_TAGS } from "@/lib/veeqo/tags";
import { decideOrderTags } from "./multi-item-status";
import {
  hasValidStillFrozenChannelIdentity,
  isStillFrozenChannelOrder,
  isStillFrozenServiceLine,
  partitionStillFrozenOrderLines,
} from "./still-frozen";

/**
 * Single definition of "procurement is done for this order", shared by
 * Procurement and Shipping Labels.
 *
 * Two signals, either one is enough:
 *   - "tag"   — the Veeqo `Placed` tag (set by Procurement, by the Mark as
 *               Placed button, or by hand in the Veeqo UI);
 *   - "notes" — the [PROCUREMENT] block in employee_notes marks EVERY
 *               procurable line item `bought` (for Still Frozen orders,
 *               the `SF-DLV-*` / `SF delivery code` virtual cooler is not
 *               procurable and never requires `bought`).
 *
 * Why both: Procurement hides a line as soon as the notes say `bought`
 * (the notes are its source of truth), while Shipping used to look at the
 * tag only. Veeqo sometimes answers the tag call 200 yet the tag never
 * lands, so the order dropped into a blind spot — gone from Procurement,
 * stuck at "Waiting for procurement" on Shipping (owner report 2026-10-19,
 * four orders at once). Reading the same notes here closes that gap.
 */
export type PlacedSource = "tag" | "notes" | null;

interface OrderLike {
  channel?: unknown;
  channel_id?: unknown;
  tags?: unknown;
  line_items?: Array<{ id?: string | number | null; [k: string]: unknown }> | null;
  employee_notes?: unknown;
  internal_notes?: unknown;
  notes?: unknown;
  stillFrozen?: StillFrozenOrderDetails | null;
}

function hasPlacedTag(order: OrderLike): boolean {
  const tags = Array.isArray(order.tags) ? order.tags : [];
  return tags.some((t) => {
    const name = typeof t === "string" ? t : (t as { name?: unknown })?.name;
    return (
      String(name ?? "").toLowerCase() === PROCUREMENT_TAGS.PLACED.toLowerCase()
    );
  });
}

function extractAttachedDetails(
  order: OrderLike,
  explicit?: StillFrozenOrderDetails | null,
): StillFrozenOrderDetails | null {
  if (explicit) return explicit;
  const candidate = order.stillFrozen;
  if (
    candidate &&
    typeof candidate === "object" &&
    Array.isArray((candidate as StillFrozenOrderDetails).lines)
  ) {
    return candidate as StillFrozenOrderDetails;
  }
  return null;
}

/**
 * True when the [PROCUREMENT] notes block marks every procurable line item
 * bought. On Still Frozen orders, virtual cooler / delivery service lines
 * (`SF-DLV-*` / `SF delivery code`) do not require `bought`.
 */
export function allLinesBoughtInNotes(
  order: OrderLike,
  stillFrozenDetails?: StillFrozenOrderDetails | null,
): boolean {
  const rawLines = order.line_items ?? [];
  if (rawLines.length === 0) return false;

  let ids: string[];
  const details = extractAttachedDetails(order, stillFrozenDetails);

  if (details && isStillFrozenChannelOrder(order)) {
    if (!hasValidStillFrozenChannelIdentity(order)) return false;
    const partitioned = partitionStillFrozenOrderLines(rawLines, details);
    if (!partitioned.ok) return false;
    ids = partitioned.procurable.map((p) => p.lineItemId);
  } else if (isStillFrozenChannelOrder(order)) {
    if (!hasValidStillFrozenChannelIdentity(order)) return false;
    ids = rawLines
      .filter((li) => !isStillFrozenServiceLine(null, li))
      .map((li) => String(li?.id ?? ""))
      .filter(Boolean);
  } else {
    ids = rawLines.map((li) => String(li?.id ?? "")).filter(Boolean);
  }

  if (ids.length === 0) return false;
  const block = parseProcurementBlock(
    getInternalNotes(order as Record<string, unknown>),
  );
  return decideOrderTags(ids, block.items).addPlaced;
}

export function procurementPlacedSource(
  order: OrderLike | null | undefined,
  stillFrozenDetails?: StillFrozenOrderDetails | null,
): PlacedSource {
  if (!order) return null;
  if (hasPlacedTag(order)) return "tag";
  if (allLinesBoughtInNotes(order, stillFrozenDetails)) return "notes";
  return null;
}

export function isProcurementPlaced(
  order: OrderLike | null | undefined,
  stillFrozenDetails?: StillFrozenOrderDetails | null,
): boolean {
  return procurementPlacedSource(order, stillFrozenDetails) !== null;
}

/**
 * Async variant that loads `StillFrozenOrderDetails` when needed (e.g. when a
 * Still Frozen delivery line is identified solely by Shopify `product_type:
 * "SF delivery code"` without an `SF-DLV-*` SKU in Veeqo). Fails closed to
 * `null` if the order has no `Placed` tag and Still Frozen details are
 * unavailable.
 */
export async function resolveProcurementPlacedSource(
  order: OrderLike | null | undefined,
  loadStillFrozenOrder: (
    rawVeeqoOrder: unknown,
  ) => Promise<StillFrozenOrderDetails | null> = getStillFrozenOrder,
): Promise<PlacedSource> {
  if (!order) return null;
  if (hasPlacedTag(order)) return "tag";
  if (!isStillFrozenChannelOrder(order)) {
    return allLinesBoughtInNotes(order) ? "notes" : null;
  }
  try {
    const details =
      extractAttachedDetails(order) ?? (await loadStillFrozenOrder(order));
    return allLinesBoughtInNotes(order, details) ? "notes" : null;
  } catch {
    return null;
  }
}

export async function isOrderProcurementPlaced(
  order: OrderLike | null | undefined,
  loadStillFrozenOrder: (
    rawVeeqoOrder: unknown,
  ) => Promise<StillFrozenOrderDetails | null> = getStillFrozenOrder,
): Promise<boolean> {
  return (
    (await resolveProcurementPlacedSource(order, loadStillFrozenOrder)) !== null
  );
}
