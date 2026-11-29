import { hasTag, PROCUREMENT_TAGS } from "@/lib/veeqo/tags";
import { isFulfillmentOnlyStore } from "./excluded-stores";
import { isProcurementPlaced } from "./placed";

/**
 * Decide whether a Veeqo order should appear in the Procurement list.
 *
 * Excluded if any of these apply:
 *   - Placed (tag OR notes-only Placed where every procurable line is `bought`;
 *     on Still Frozen orders the virtual cooler never requires `bought`)
 *                        → Vladimir already bought it; Shipping Labels owns it now
 *   - canceled           → won't be fulfilled
 *   - need to adjast     → can't be bought anywhere; needs marketplace adjustment
 *
 * Also excluded: orders from fulfillment-only stores (e.g. "NAN health"
 * whose stock Vladimir already holds and just packs/ships, not buys).
 *
 * NOT exclusionary:
 *   - Заказано у Майка   → ordered through Mike (Publix) rather than online.
 *     They stay in the list, flagged `fromMike` so the UI paints them with a
 *     bright "From Mike" badge and keeps them OUT of the buy pool.
 *   - Need More          → "still buying, partially completed", which is
 *     exactly what Procurement shows.
 */
export function shouldIncludeOrderInProcurement(order: unknown): boolean {
  if (isProcurementPlaced(order as never)) return false;
  if (hasTag(order as never, PROCUREMENT_TAGS.CANCELED)) return false;
  if (hasTag(order as never, PROCUREMENT_TAGS.NEED_TO_ADJUST)) return false;
  if (isFulfillmentOnlyStore(order as never)) return false;
  return true;
}
