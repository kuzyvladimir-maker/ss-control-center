import { createHash } from "node:crypto";
import { readStillFrozenPacking, stillFrozenOrderNumber, type StillFrozenOrderDetails } from "@/lib/still-frozen/order";
import { createGiftLabelPdf, decorateShapedGiftPage, detectGiftTheme, GiftLabelError } from "./gift-label-pdf";

/** Use the warehouse's private shaping service only when the bundled fonts cannot print a note. */
export async function stillFrozenGiftPdf(details: StillFrozenOrderDetails, order: unknown): Promise<Uint8Array> {
  try {
    return await createGiftLabelPdf(details);
  } catch (error) {
    if (!(error instanceof GiftLabelError) || error.code !== "UNSUPPORTED_CHARACTERS") throw error;
  }

  const digest = createHash("sha256").update(details.giftNote).update("\0").update(details.from).digest("hex");
  const result = await readStillFrozenPacking(stillFrozenOrderNumber(order), digest);
  if (typeof result.pdf !== "string") throw new Error("International gift text unavailable.");
  return decorateShapedGiftPage(Buffer.from(result.pdf, "base64"), detectGiftTheme(details.giftNote + " " + details.from));
}
