import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { combineLabelPages, loadGiftPrintPacket } from "../gift-print-packet";
import { createGiftLabelPdf } from "../gift-label-pdf";

async function carrierLabel(width: number): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.addPage([width, 432]);
  return pdf.save();
}

test("bulk printing preserves each carrier label followed by its own gift page", async () => {
  const first = await carrierLabel(287);
  const second = await carrierLabel(286);
  const third = await carrierLabel(285);
  const firstOriginal = first.slice();
  const gift = await createGiftLabelPdf({ giftNote: "Happy holidays!", from: "Sam" });
  const firstPacket = await combineLabelPages([first, gift]);
  const secondPacket = await combineLabelPages([second, gift]);
  const batch = await PDFDocument.load(await combineLabelPages([firstPacket, third, secondPacket]));

  assert.deepEqual(batch.getPages().map((page) => page.getWidth()), [287, 288, 285, 286, 288]);
  assert.deepEqual(first, firstOriginal);
  assert.equal((await PDFDocument.load(gift)).getPageCount(), 1);
});

test("auto-print reads the gift separately from the purchase receipt and never re-buys", async (t) => {
  const carrier = await carrierLabel(287);
  const gift = await carrierLabel(288);
  const combined = await combineLabelPages([carrier, gift]);
  const urls: string[] = [];
  const read = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    urls.push(url);
    assert.equal(options.method ?? "GET", "GET");
    return new Response(new Uint8Array(url.includes("mode=packet") ? combined : gift), {
      headers: { "Content-Type": "application/pdf" },
    });
  });
  for (const original of [carrier, null]) {
    const packet = await PDFDocument.load(await loadGiftPrintPacket("17", "ABC", original));
    assert.deepEqual(packet.getPages().map(p => p.getWidth()), [287, 288]);
  }
  assert.deepEqual(urls, ["/api/shipping/gift-label?orderId=17", "/api/shipping/gift-label?orderId=17&mode=packet&tracking=ABC"]);
  read.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(loadGiftPrintPacket("17", "ABC", carrier), /unavailable/);
});
