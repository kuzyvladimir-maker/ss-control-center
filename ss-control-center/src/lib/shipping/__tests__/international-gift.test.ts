import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { parseStillFrozenOrder } from "@/lib/still-frozen/order";
import { stillFrozenGiftPdf } from "../still-frozen-gift-pdf";

test("international text uses the same verified private order and 4×6 monochrome frame", async (t) => {
  const old = process.env.JACKIE_API_TOKEN;
  process.env.JACKIE_API_TOKEN = "test-internal";
  t.after(() => { if (old === undefined) delete process.env.JACKIE_API_TOKEN; else process.env.JACKIE_API_TOKEN = old; });
  const details = parseStillFrozenOrder({ note_attributes: [
    { name: "Gift", value: "Yes" }, { name: "Gift note", value: "誕生日おめでとう！" },
    { name: "From", value: "友人" },
  ], line_items: [] });
  const text = await PDFDocument.create();
  text.addPage([288, 432]);
  const preview = Buffer.from(await text.save()).toString("base64");
  const lookup = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.deepEqual(JSON.parse(String(options.body)), {
      orderNumber: "#37",
      giftTextDigest: createHash("sha256").update(details.giftNote).update("\0").update(details.from).digest("hex"),
    });
    return Response.json({ name: "#37", pdf: preview });
  });
  const output = await PDFDocument.load(await stillFrozenGiftPdf(details, { number: "37" }));
  assert.deepEqual(output.getPages().map(p => [p.getWidth(), p.getHeight()]), [[288, 432]]);
  assert.equal(lookup.mock.callCount(), 1);
  lookup.mock.mockImplementation(async () => new Response(null, { status: 409 }));
  await assert.rejects(stillFrozenGiftPdf(details, { number: 37 }), /409/);
});
