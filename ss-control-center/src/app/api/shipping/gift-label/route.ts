import { NextRequest, NextResponse } from "next/server";
import { requireModuleAccess } from "@/lib/auth-server";
import { GET as getCarrierPdf } from "../label-pdf/route";
import { getStillFrozenOrder } from "@/lib/still-frozen/order";
import { combineLabelPages } from "@/lib/shipping/gift-print-packet";
import { stillFrozenGiftPdf } from "@/lib/shipping/still-frozen-gift-pdf";
import { loadShippingOrder } from "@/lib/shipping/still-frozen-label";
import { veeqoShipments } from "@/lib/veeqo/tracking";

export async function GET(request: NextRequest) {
  const auth = await requireModuleAccess(request, "shipping");
  if (auth instanceof NextResponse) return auth;
  const { searchParams } = request.nextUrl;
  const orderId = searchParams.get("orderId");
  if (!orderId || !/^\d+$/.test(orderId)) {
    return NextResponse.json({ error: "Numeric order ID required." }, { status: 400 });
  }

  try {
    const order = await loadShippingOrder(orderId);
    const details = await getStillFrozenOrder(order);
    if (details?.cancelled) {
      return NextResponse.json({ error: "This Still Frozen order was cancelled in Shopify." }, { status: 409 });
    }
    if (!details?.gift) {
      return NextResponse.json({ error: "Gift label not found." }, { status: 404 });
    }

    const gift = new Uint8Array(await stillFrozenGiftPdf(details, order));
    const packet = searchParams.get("mode") === "packet";
    let bytes = gift;
    if (packet) {
      const tracking = searchParams.get("tracking");
      const ids = veeqoShipments(order)
        .filter((shipment) => !tracking || shipment.tracking === tracking)
        .map((shipment) => shipment.shipmentId)
        .filter((id) => /^\d+$/.test(id));
      if (ids.length !== 1) {
        return NextResponse.json({ error: "Could not identify a single existing shipping label." }, { status: 409 });
      }
      const url = new URL(request.url);
      url.search = new URLSearchParams({ shipmentId: ids[0] }).toString();
      const carrier = await getCarrierPdf(new NextRequest(url));
      if (!carrier.ok) return carrier;
      bytes = await combineLabelPages([new Uint8Array(await carrier.arrayBuffer()), gift]);
    }
    return new NextResponse(bytes, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${packet ? "shipping-and-gift" : "gift"}-${orderId}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch {
    return NextResponse.json({ error: "Unable to load the gift label. Try again from Shipping Labels." }, { status: 502 });
  }
}
