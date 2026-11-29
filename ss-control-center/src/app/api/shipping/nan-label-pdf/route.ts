import { NextRequest, NextResponse } from "next/server";
import { uploadLabelPdf } from "@/lib/google-drive";
import { prisma, prismaBulk } from "@/lib/prisma";
import { buildFolderPath, buildPdfFilename } from "@/lib/shipping-label-files";
import { todayNY } from "@/lib/shipping/dates";
import { fetchNanLabelPdf } from "@/lib/shipping/nan-bridge";
import { normOrderNumber } from "@/lib/shipping/nan-rates";

export const maxDuration = 60;

interface LabelLock {
  edd?: string | null;
  product?: string;
  qty?: number;
  shipDate?: string;
  labelUrl?: string | null;
}

function parseLock(value: string): LabelLock | null {
  try {
    const lock = JSON.parse(value);
    return lock && typeof lock === "object" && !Array.isArray(lock) ? lock : null;
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  const order = normOrderNumber(request.nextUrl.searchParams.get("order"));
  if (!order) return NextResponse.json({ error: "order is required" }, { status: 400 });

  const lockKey = `nan_label_buy:${order}`;
  const orderNumber = `#${order}`;
  const [lockRow, planItem] = await Promise.all([
    prisma.setting.findUnique({ where: { key: lockKey } }),
    prismaBulk.shippingPlanItem.findFirst({
      where: { orderNumber, channelKind: "Shopify" },
      orderBy: { id: "desc" },
    }),
  ]);
  const lock = lockRow ? parseLock(lockRow.value) : null;

  let fetched;
  try {
    fetched = await fetchNanLabelPdf(order);
  } catch {
    return NextResponse.json({ error: "Could not fetch the NAN label PDF" }, { status: 502 });
  }

  const pdf = Buffer.from(fetched.pdfBase64, "base64");
  if (pdf.toString("utf8", 0, 5) !== "%PDF-") {
    return NextResponse.json({ error: "NAN returned an invalid label PDF" }, { status: 502 });
  }

  const existingUrls = [lock?.labelUrl, planItem?.labelPdfUrl];
  const savedDriveUrl = existingUrls.find((url) => url?.includes("drive.google.com"));
  const existingDriveUrl = savedDriveUrl ?? lock?.labelUrl ?? planItem?.labelPdfUrl;
  let driveFileId: string | null = null;
  let driveUrl: string | null = null;
  let driveError: string | null = null;

  if (!savedDriveUrl) {
    const item = {
      edd: lock?.edd ?? planItem?.edd ?? null,
      deliveryBy: null,
      product: lock?.product || planItem?.product || `NAN #${order}`,
      qty: lock?.qty ?? planItem?.qty ?? 1,
      actualShipDay: lock?.shipDate ?? planItem?.physicalShipDate ?? planItem?.actualShipDay ?? todayNY(),
      channel: "NAN health",
      channelKind: "Shopify",
    };
    try {
      const drive = await uploadLabelPdf({
        folderSegments: buildFolderPath(item).split("/"),
        filename: buildPdfFilename(item),
        pdf,
      });
      if (drive.ok) {
        const { fileId, webViewLink } = drive.result;
        driveFileId = fileId;
        driveUrl = webViewLink;

        // Match the value we read so the backfill cannot overwrite a concurrent lock change.
        await Promise.allSettled([
          lockRow && lock && prisma.setting.updateMany({
            where: { key: lockKey, value: lockRow.value },
            data: { value: JSON.stringify({ ...lock, labelUrl: webViewLink }) },
          }),
          planItem && prismaBulk.shippingPlanItem.updateMany({
            where: { id: planItem.id, labelPdfUrl: planItem.labelPdfUrl },
            data: { labelPdfUrl: webViewLink },
          }),
        ]);
      } else {
        driveError = drive.reason;
      }
    } catch (error) {
      driveError = error instanceof Error ? error.message : String(error);
    }
  }

  const driveSaved = Boolean(driveFileId || savedDriveUrl);
  const labelUrl = driveUrl ?? existingDriveUrl;
  const cacheControl = { "Cache-Control": "private, no-store" };

  if (request.nextUrl.searchParams.get("json") === "1") {
    return NextResponse.json({
      ok: true,
      orderNumber,
      tracking: fetched.tracking,
      driveFileId,
      labelUrl: labelUrl ?? fetched.labelUrl,
      driveSaved,
      driveError,
      pdfBase64: fetched.pdfBase64,
    }, { headers: cacheControl });
  }

  const filenameOrder = order.replace(/[^a-zA-Z0-9._-]/g, "_");
  const headers = new Headers({
    ...cacheControl,
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="NAN-${filenameOrder}.pdf"`,
    "X-Drive-Saved": driveSaved ? "1" : "0",
  });
  if (labelUrl) headers.set("X-Drive-Url", labelUrl);

  return new NextResponse(new Uint8Array(pdf), { headers });
}
