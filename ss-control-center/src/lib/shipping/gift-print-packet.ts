import { PDFDocument } from "pdf-lib";

export async function combineLabelPages(
  labels: readonly Uint8Array[],
): Promise<Uint8Array<ArrayBuffer>> {
  const packet = await PDFDocument.create();
  for (const label of labels) {
    const source = await PDFDocument.load(label);
    const pages = await packet.copyPages(source, source.getPageIndices());
    for (const page of pages) packet.addPage(page);
  }
  return new Uint8Array(await packet.save());
}

// Use the PDF from the successful purchase when available. If it was missing,
// the read-only archive endpoint locates the original label using its tracking.
export async function loadGiftPrintPacket(orderId: string, tracking: string, carrier: Uint8Array | null) {
  const params = new URLSearchParams({ orderId });
  if (!carrier) {
    params.set("mode", "packet");
    params.set("tracking", tracking);
  }
  const result = await fetch(`/api/shipping/gift-label?${params}`, { cache: "no-store" });
  if (!result.ok || !result.headers.get("content-type")?.includes("application/pdf")) {
    throw new Error("Gift printing unavailable");
  }
  const bytes = new Uint8Array(await result.arrayBuffer());
  return carrier ? combineLabelPages([carrier, bytes]) : bytes;
}
