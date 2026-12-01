import { NextResponse } from "next/server";
import { procurementShipBySortKey } from "@/lib/procurement/still-frozen";
import {
  isVeeqoAuthError,
  VEEQO_KEY_REJECTED_MESSAGE,
} from "@/lib/veeqo/client";
import { fetchProcurementCardsWithWarnings } from "@/lib/veeqo/orders-procurement";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { cards, warnings, missingInVeeqo, missingInVeeqoError } = await fetchProcurementCardsWithWarnings();

    // Default sort: most-urgent ship-by first; orders with no ship-by date
    // sink to the bottom.
    cards.sort(
      (a, b) =>
        procurementShipBySortKey(a.shipBy) - procurementShipBySortKey(b.shipBy),
    );

    return NextResponse.json({ cards, total: cards.length, warnings, missingInVeeqo, missingInVeeqoError });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    console.error("[procurement/items] error", e);
    if (isVeeqoAuthError(e)) {
      return NextResponse.json(
        { error: VEEQO_KEY_REJECTED_MESSAGE },
        { status: 502 },
      );
    }
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
