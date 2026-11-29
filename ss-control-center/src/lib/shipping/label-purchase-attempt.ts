import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { cancelErrorInfo, readDiscard } from "./label-discard";
import { veeqoShipments } from "@/lib/veeqo/tracking";

export const stillFrozenAttemptKey = (id: string) => `still_frozen_label_attempt:${id}`;

type Attempt = { key: string; value: string };

export async function takeLabelAttempts(keys: string[]): Promise<Attempt[] | null> {
  if (keys.length === 0) return [];
  const value = randomUUID();
  const attempts = [...new Set(keys)].map((key) => ({ key, value }));
  try {
    // One INSERT. A conflict on any key aborts the whole set.
    await prisma.setting.createMany({ data: attempts });
    return attempts;
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "P2002") return null;
    // A storage timeout can arrive after the insert committed. No carrier call
    // has started, and this token belongs solely to the current request.
    await prisma.setting.deleteMany({ where: { value, key: { in: keys } } })
      .catch(() => console.error("[buy] Could not release unconfirmed purchase reservation"));
    throw error;
  }
}

export async function releaseLabelAttempt(attempt: Attempt) {
  await prisma.setting.deleteMany({ where: attempt });
}

export async function recordLabelAttempt(attempt: Attempt, orderId: string, shipmentId: string, tracking: string) {
  await prisma.setting.updateMany({
    where: attempt,
    data: { value: JSON.stringify({ token: attempt.value, orderId, shipmentId, tracking }) },
  });
}

async function confirmedDiscard(orderId: string, shipmentId: string, tracking: string) {
  const discard = await readDiscard(tracking);
  return discard?.state === "done" && discard.via === "veeqo" &&
    discard.veeqoOrderId === orderId && discard.shipmentId === shipmentId;
}

export async function hasActiveVeeqoLabel(orderId: string, order: unknown) {
  for (const shipment of veeqoShipments(order)) {
    if (!shipment.tracking || !await confirmedDiscard(orderId, shipment.shipmentId, shipment.tracking)) return true;
  }
  return false;
}

export async function releaseDiscardedLabelAttempt(key: string) {
  const marker = await prisma.setting.findUnique({ where: { key }, select: { value: true } });
  if (!marker) return;
  let saved: { orderId?: string; shipmentId?: string; tracking?: string };
  try {
    saved = JSON.parse(marker.value);
  } catch {
    if (/^[0-9a-f-]{36}$/i.test(marker.value)) return;
    // Earlier versions stored the plan item ID. A confirmed discarded row of
    // that exact attempt can be reconciled against its recorded Veeqo discard.
    const item = await prisma.shippingPlanItem.findUnique({
      where: { id: marker.value },
      select: { orderId: true, trackingNumber: true, status: true },
    });
    if (item?.status !== "discarded" || !item.trackingNumber || key !== stillFrozenAttemptKey(item.orderId)) return;
    const discard = await readDiscard(item.trackingNumber);
    if (discard?.state === "done" && discard.via === "veeqo" && discard.veeqoOrderId === item.orderId && discard.shipmentId) {
      await releaseLabelAttempt({ key, value: marker.value });
    }
    return;
  }
  if (saved?.orderId && saved.shipmentId && saved.tracking &&
    await confirmedDiscard(saved.orderId, saved.shipmentId, saved.tracking)) {
    await releaseLabelAttempt({ key, value: marker.value });
  }
}

export function isConfirmedVeeqoPurchaseRefusal(error: unknown) {
  const { status } = cancelErrorInfo(error);
  return status === 400 || status === 422;
}

export async function canReleaseWalmartGroupRefusal(
  error: unknown, purchaseOrderIds: Array<string | null>, readLabels: (id: string) => Promise<unknown[]>,
) {
  const { status } = cancelErrorInfo(error);
  if ((status !== 400 && status !== 422) || !purchaseOrderIds.length || purchaseOrderIds.some(id => !id)) return false;
  try {
    for (const id of new Set(purchaseOrderIds)) {
      if (!id || (await readLabels(id)).length !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function canReleaseVeeqoRefusal(
  orderId: string,
  allocationId: string,
  order: { status?: string; allocations?: Array<{ id?: unknown }> },
) {
  return order.status === "awaiting_fulfillment" &&
    !!order.allocations?.some((allocation) => String(allocation.id) === allocationId) &&
    !await hasActiveVeeqoLabel(orderId, order);
}
