import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { confirmAmazonOrderShipment } from "@/lib/shipping/amazon-confirm-shipment";
import { hasActiveVeeqoLabel } from "@/lib/shipping/label-purchase-attempt";
import { loadShippingOrder } from "@/lib/shipping/still-frozen-label";
import { createManualShipment } from "@/lib/veeqo";
import { getWalmartClient } from "@/lib/walmart/client";
import { WalmartOrdersApi } from "@/lib/walmart/orders";
import type { WalmartShipLineInput } from "@/lib/walmart/types";

export const maxDuration = 300;

type MemberResult =
  | { orderNumber: string; ok: true; skipped?: boolean; alreadyShipped?: boolean; amazonConfirmed?: true }
  | { orderNumber: string; ok: false; error: string };

export async function POST(request: NextRequest) {
  const body: { groupId?: unknown; force?: unknown } | null = await request.json().catch(() => null);
  const groupId = typeof body?.groupId === "string" ? body.groupId.trim() : "";
  if (!groupId) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }
  if (body?.force !== undefined && typeof body.force !== "boolean") {
    return NextResponse.json({ error: "force must be a boolean" }, { status: 400 });
  }
  const force = body?.force === true;

  try {
    const query = { where: { id: groupId }, include: { members: true } } as const;
    const group = await prisma.mergeGroup.findUnique(query);
    if (!group) {
      return NextResponse.json({ error: "Group not found" }, { status: 404 });
    }
    const tracking = group.trackingNumber;
    if (group.status !== "bought" || !tracking?.trim()) {
      return NextResponse.json({ error: "Group has no purchased tracking number" }, { status: 409 });
    }

    const results: MemberResult[] = [];
    for (const member of group.members) {
      const { id, orderId, orderNumber, allocationId } = member;
      const primary = group.channelKind !== "walmart" && orderId === group.primaryOrderId;
      if (member.shipmentSyncedAt && !force && (primary || !member.shipmentSyncError)) {
        results.push({ orderNumber, ok: true, skipped: true });
        continue;
      }

      try {
        let amazonResult: { alreadyShipped: boolean; amazonConfirmed: true } | undefined;
        if (group.channelKind === "amazon") {
          const order = await loadShippingOrder(orderId).catch((e: unknown) => {
            console.warn(`[merge/resend] Veeqo order lookup failed for ${orderNumber}:`, errorMessage(e));
            return null;
          });
          const confirmation = await confirmAmazonOrderShipment({
            amazonOrderId: orderNumber,
            storeName: order?.channel?.name ?? group.storeName,
            carrier: group.carrier,
            service: group.service,
            trackingNumber: tracking,
            shipDate: group.boughtAt,
          });
          amazonResult = { alreadyShipped: confirmation.alreadyShipped, amazonConfirmed: true };

          // A failed read leaves the allocation's shipment state unknown.
          if (!primary && order) {
            try {
              await createVeeqoShipmentIfMissing(order, orderId, allocationId, tracking, false);
            } catch (e) {
              console.warn(`[merge/resend] Veeqo mirror failed for ${orderNumber}:`, errorMessage(e));
            }
          }
        } else if (group.channelKind === "walmart") {
          await resendWalmartTracking(member.walmartPurchaseOrderId, group.carrier, tracking);
        } else if (!primary) {
          const order = await loadShippingOrder(orderId);
          await createVeeqoShipmentIfMissing(order, orderId, allocationId, tracking, true);
        }

        await prisma.mergeGroupMember.update({
          where: { id },
          data: { shipmentSyncedAt: new Date(), shipmentSyncError: null },
        });
        results.push({ orderNumber, ok: true, ...amazonResult });
      } catch (e) {
        const reason = errorMessage(e);
        console.error(`[merge/resend] tracking sync failed for ${orderNumber}:`, reason);
        await prisma.mergeGroupMember.update({
          where: { id },
          data: { shipmentSyncError: reason.slice(0, 500) },
        }).catch((updateError: unknown) => {
          console.error(`[merge/resend] could not record sync error for ${orderNumber}:`, errorMessage(updateError));
        });
        results.push({ orderNumber, ok: false, error: reason });
      }
    }

    const failed = results.filter((result) => !result.ok);
    const updatedGroup = await prisma.mergeGroup.findUnique(query);
    return NextResponse.json({
      ok: failed.length === 0,
      groupId,
      tracking,
      group: updatedGroup,
      members: results,
      warning: failed.length > 0
        ? `Tracking sync failed for ${failed.length} order(s). Check the errors and use Resend tracking.`
        : null,
    });
  } catch (e) {
    const reason = errorMessage(e);
    console.error("[merge/resend] failed:", reason);
    return NextResponse.json({ error: reason }, { status: 500 });
  }
}

async function createVeeqoShipmentIfMissing(
  order: { allocations?: Array<{ id: unknown }> },
  orderId: string,
  allocationId: string | null,
  trackingNumber: string,
  updateRemoteOrder: boolean,
) {
  if (!allocationId) throw new Error("member has no Veeqo allocation");
  const allocation = order.allocations?.find((a) => String(a.id) === allocationId);
  if (!allocation) throw new Error("member's Veeqo allocation no longer exists");
  if (await hasActiveVeeqoLabel(orderId, { allocations: [allocation] })) return;
  await createManualShipment({ orderId, allocationId, trackingNumber, updateRemoteOrder });
}

async function resendWalmartTracking(
  purchaseOrderId: string | null,
  carrierName: string | null,
  trackingNumber: string,
) {
  if (!purchaseOrderId) throw new Error("member has no Walmart purchase order id");
  const api = new WalmartOrdersApi(getWalmartClient());
  const order = await api.getOrderById(purchaseOrderId);
  if (order.orderLines.length === 0) throw new Error("order has no lines to ship");

  // A prior shipment may have reached Walmart before its local write failed.
  const shipDateTime = new Date();
  const lines: WalmartShipLineInput[] = [];
  for (const line of order.orderLines) {
    let quantity = line.orderedQty;
    for (const status of line.statuses) {
      if (status.status === "Cancelled") {
        throw new Error(`Walmart line ${line.lineNumber} has a cancelled quantity`);
      }
      if (status.status !== "Shipped" && status.status !== "Delivered") continue;
      if (status.trackingInfo?.trackingNumber !== trackingNumber || status.statusQuantity <= 0) {
        throw new Error(`Walmart line ${line.lineNumber} has a shipment that does not match the group's tracking`);
      }
      quantity -= status.statusQuantity;
    }
    if (quantity <= 0) continue;
    if (!carrierName) throw new Error("group has no Walmart carrier");
    lines.push({
      lineNumber: line.lineNumber,
      quantity,
      shipDateTime,
      carrierName,
      methodCode: "Standard",
      trackingNumber,
    });
  }
  if (lines.length > 0) {
    await api.shipOrderLines(purchaseOrderId, lines, { intentToCancelOverride: true });
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
