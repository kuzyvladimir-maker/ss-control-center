import { canReleaseVeeqoRefusal, canReleaseWalmartGroupRefusal, hasActiveVeeqoLabel, isConfirmedVeeqoPurchaseRefusal, recordLabelAttempt, releaseDiscardedLabelAttempt, releaseLabelAttempt, stillFrozenAttemptKey, takeLabelAttempts } from "@/lib/shipping/label-purchase-attempt";
// POST /api/shipping/merge/buy   { groupId, rate }
//
// Buy ONE label for a merged group and put its tracking on every order in it.
//
// ── The shape of the operation ──────────────────────────────────────────
// One real label is purchased against the PRIMARY member — the earliest order,
// which carries the tightest dispatch deadline. Every other member is then
// ship-confirmed with that same tracking number, which is exactly what Veeqo's
// own merge does internally: verified 2026-07-31 on order #P-1988529619, where
// the paid parent shipment carried a $10.30 charge and each original order
// received a zero-cost shipment with the identical tracking half a second
// later.
//
// ── Why the purchase is channel-specific ────────────────────────────────
// Amazon  → Veeqo. Veeqo is Amazon's own subsidiary, so a label bought through
//           it keeps Amazon's Buy Shipping protections, and Amazon labels
//           cannot be bought directly through their API anyway.
// Walmart → Ship with Walmart, never Veeqo. Walmart's rates are materially
//           cheaper and SWW carries delivery-defect protection that a label
//           bought on Veeqo's own carrier accounts does not.
//
// ── Known, accepted cost (owner's decision, 2026-07-31) ─────────────────
// SWW protections attach to the purchase order the label was bought for. The
// SIBLING Walmart orders in a group are ship-confirmed with a tracking number
// belonging to the primary's label, so they do not carry SWW's lost-parcel
// cover or on-time-delivery protection. The owner accepted this trade against
// the saved label. Recorded here so nobody has to re-derive it later.
//
// ── Safety ──────────────────────────────────────────────────────────────
// One label, one POST, zero retries: an unknown purchase outcome is never
// re-sent. The tracking is persisted BEFORE any fan-out, so a fan-out failure
// can never lead to buying a second label. Fan-out runs one order at a time and
// records its result per member; a member already marked synced is skipped, so
// re-running finishes the remainder instead of double-shipping what succeeded.

import { getStillFrozenOrder } from "@/lib/still-frozen/order";
import { loadShippingOrder, stillFrozenLabelBlock } from "@/lib/shipping/still-frozen-label";
import {
  isTikTokVeeqoOrder,
  normalizeTikTokOrderId,
  resolveTikTokStoreFromStrings,
  resolveTikTokStoreFromVeeqoOrder,
  syncTikTokTracking,
  tiktokBuyBlockReason,
} from "@/lib/shipping/tiktok-sync";
import { NextRequest, NextResponse, after } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  buyShippingLabel as buyVeeqoLabel,
  getShippingRates,
  extractVasFromRate,
  updateAllocationPackage,
  createManualShipment,
  updateOrderDispatchDate,
} from "@/lib/veeqo";
import { todayNY } from "@/lib/shipping/dates";
import { confirmAmazonOrderShipment } from "@/lib/shipping/amazon-confirm-shipment";
import { fetchLiveRatesWithRetry } from "@/lib/shipping/rate-requote-retry";
import { matchLiveRate } from "@/lib/shipping/requote-match";
import { getWalmartClient } from "@/lib/walmart/client";
import { WalmartOrdersApi } from "@/lib/walmart/orders";
import {
  buyShippingLabel as buyWalmartLabel,
  downloadLabelPdf as downloadWalmartLabelPdf,
} from "@/lib/walmart/shipping";
import type { WalmartShipLineInput } from "@/lib/walmart/types";
import { resolveBoxDimensions } from "@/lib/shipping/box-presets";
import { uploadLabelPdf } from "@/lib/google-drive";
import { buildFolderPath, buildPdfFilename } from "@/lib/shipping-label-files";

export const maxDuration = 300;

interface RateSelection {
  // Veeqo path
  serviceType?: string | null;
  service?: string | null;
  subCarrierId?: string | null;
  carrier?: string | null;
  price?: number | null;
  edd?: string | null;
  // Walmart path
  carrierName?: string | null;
  carrierServiceType?: string | null;
  // The physical day the rate was quoted for. Set when the Frozen Monday-shift
  // picked a later ship day than today — see the dual-date dance below.
  shipDate?: string | null;
}

export async function POST(request: NextRequest) {
  let attempts: NonNullable<Awaited<ReturnType<typeof takeLabelAttempts>>> = [];
  let purchaseStarted = false;
  let refusalTarget: { orderId: string; allocationId: string } | undefined;
  try {
    const body = await request.json();
    const groupId = String(body.groupId ?? "");
    const rate: RateSelection = body.rate ?? {};
    if (!groupId) {
      return NextResponse.json({ error: "groupId is required" }, { status: 400 });
    }

    const group = await prisma.mergeGroup.findUnique({
      where: { id: groupId },
      include: { members: true },
    });
    if (!group) {
      return NextResponse.json({ error: "Group not found" }, { status: 404 });
    }
    // A bought group already has a real label and a real tracking number on the
    // marketplaces. Buying again would spend money twice for one box.
    if (group.status === "bought") {
      return NextResponse.json(
        {
          error:
            "This group's label is already bought. Use Resend tracking if some orders still need it.",
          alreadyBought: true,
        },
        { status: 409 },
      );
    }
    if (group.status !== "open") {
      return NextResponse.json(
        { error: `Group is ${group.status}` },
        { status: 409 },
      );
    }
    if (group.weight == null || !group.boxSize || !group.productType) {
      return NextResponse.json(
        { error: "Set the type, weight and box for the merged package first" },
        { status: 409 },
      );
    }
    const dims = resolveBoxDimensions(group.boxSize);
    if (!dims) {
      return NextResponse.json(
        { error: `Could not resolve box size "${group.boxSize}"` },
        { status: 409 },
      );
    }
    const primary = group.members.find((m) => m.orderId === group.primaryOrderId);
    if (!primary) {
      return NextResponse.json(
        { error: "Group has no primary member" },
        { status: 409 },
      );
    }

    // Open groups can predate the gift workflow. Check every member against
    // current source data before either carrier path can buy or ship anything.
    const liveMembers = await Promise.all(group.members.map(async (member) => ({
      member,
      order: await loadShippingOrder(member.orderId),
    })));
    const memberStoreByOrderId = new Map<string, string | null | undefined>(
      liveMembers.map(({ member, order }) => [member.orderId, order.channel?.name]),
    );
    for (const { member, order } of liveMembers) {
      if (order.merged_to_id != null || order.merged_order === true || /^#?P-\d+$/.test(String(order.number))) {
        return NextResponse.json({ error: "A member already belongs to a Veeqo merge." }, { status: 409 });
      }
      const details = await getStillFrozenOrder(order);
      const block = stillFrozenLabelBlock(details, true);
      if (block) {
        return NextResponse.json({ error: `${member.orderNumber} — ${block}` }, { status: 409 });
      }
    }
    const verifyTikTokMembers = async (): Promise<string | null> => {
      for (const { member, order } of liveMembers) {
        if (!isTikTokVeeqoOrder(order) && group.channelKind.toLowerCase() !== "tiktok") {
          continue;
        }
        const rawOrderNum =
          order.number != null && String(order.number).trim()
            ? String(order.number)
            : member.orderNumber;
        const orderNum = normalizeTikTokOrderId(rawOrderNum);
        if (!orderNum) {
          return "A TikTok Shop member is missing a valid TikTok order ID — label NOT bought.";
        }
        try {
          const ttStore =
            resolveTikTokStoreFromVeeqoOrder(order) ??
            resolveTikTokStoreFromStrings({
              storeName: group.storeName,
              channelName: order.channel?.name,
              channelId: order.channel?.id ?? order.channel_id,
            });
          const ttStatus = await syncTikTokTracking(orderNum, {
            store: ttStore,
            push: false,
            ignoreGrace: false,
            verifyLive: true,
          });
          const ttBlock = tiktokBuyBlockReason(ttStatus, { requireLive: true });
          if (ttBlock) return `${orderNum} — ${ttBlock}`;
        } catch (ttErr) {
          const reason = ttErr instanceof Error ? ttErr.message : String(ttErr);
          return `Could not verify live TikTok Shop order ${orderNum} — label NOT bought. (${reason})`;
        }
      }
      return null;
    };
    const initialTikTokBlock = await verifyTikTokMembers();
    if (initialTikTokBlock) {
      return NextResponse.json({ error: initialTikTokBlock }, { status: 409 });
    }
    const groupKey = `shipping_merge_label_attempt:${groupId}`;
    const orderKeys = group.members.map((member) => stillFrozenAttemptKey(member.orderId));
    for (const key of orderKeys) await releaseDiscardedLabelAttempt(key);
    const claimed = await takeLabelAttempts([groupKey, ...orderKeys]);
    if (!claimed) {
      return NextResponse.json({ error: "A group member has a label or purchase attempt that needs verification." }, { status: 409 });
    }
    attempts = claimed;
    const currentGroup = await prisma.mergeGroup.findUnique({
      where: { id: groupId },
      select: { status: true, updatedAt: true },
    });
    if (currentGroup?.status !== "open" || currentGroup.updatedAt.getTime() !== group.updatedAt.getTime()) {
      return NextResponse.json({ error: "The group changed. Refresh before buying." }, { status: 409 });
    }
    for (const { member: { orderId: id } } of liveMembers) {
      const order = await loadShippingOrder(id);
      const purchased = await prisma.shippingPlanItem.findFirst({
        where: { orderId: id, status: "bought" }, select: { id: true },
      });
      if (id === primary.orderId && group.channelKind !== "walmart" &&
          !order.allocations?.some((allocation: { id: unknown }) => String(allocation.id) === primary.allocationId)) {
        return NextResponse.json({ error: "The primary allocation changed. Refresh before buying." }, { status: 409 });
      }
      if (order.merged_to_id != null || purchased || await hasActiveVeeqoLabel(id, order)) {
        return NextResponse.json({ error: "A group member already has a shipping label." }, { status: 409 });
      }
    }

    let tracking = "";
    let carrier = "";
    let service = "";
    let price: number | null = null;
    // Reuse the purchased shipment's numeric carrier for Veeqo channel
    // fulfilment only when it represents a real carrier.
    let veeqoCarrierId: number | undefined;
    // The purchased shipment's id — the only handle on the label PDF, which
    // is the thing the operator physically needs. Captured here and turned
    // into a Drive file (and a proxy link) below.
    let veeqoShipmentId: string | null = null;

    if (group.channelKind === "walmart") {
      // ── Walmart: Ship with Walmart on the primary purchase order ──────
      if (!primary.walmartPurchaseOrderId) {
        return NextResponse.json(
          { error: "Primary member has no Walmart purchase order id" },
          { status: 409 },
        );
      }
      if (!rate.carrierName || !rate.carrierServiceType) {
        return NextResponse.json(
          { error: "Pick a Walmart rate first (carrierName + carrierServiceType)" },
          { status: 400 },
        );
      }
      const client = getWalmartClient();
      const api = new WalmartOrdersApi(client);
      const primaryOrder = await api.getOrderById(primary.walmartPurchaseOrderId);
      // The label is bought against the primary PO, so its declared contents
      // are that PO's lines. The physical box also holds the siblings' items —
      // the carrier prices on weight and dimensions, which are the combined
      // ones we set here.
      const boxItems = primaryOrder.orderLines.map((l) => ({
        sku: l.sku,
        quantity: l.orderedQty,
        lineNumber: l.lineNumber,
      }));
      purchaseStarted = true;
      const label = await buyWalmartLabel(client, {
        purchaseOrderId: primary.walmartPurchaseOrderId,
        carrierName: rate.carrierName,
        carrierServiceType: rate.carrierServiceType,
        box: {
          length: dims.length,
          width: dims.width,
          height: dims.height,
          weight: group.weight,
        },
        boxItems,
      }).catch(async (error: unknown) => {
        const ids = group.members.map(member => member.walmartPurchaseOrderId);
        purchaseStarted = !await canReleaseWalmartGroupRefusal(error, ids, id => api.getLabelsByPurchaseOrder(id));
        throw error;
      });
      tracking = label.trackingNumber;
      carrier = label.carrierName;
      service = label.carrierServiceType;
    } else {
      // ── Veeqo (Amazon and every other Veeqo-shipped channel) ──────────
      if (!primary.allocationId) {
        return NextResponse.json(
          { error: "Primary member has no Veeqo allocation" },
          { status: 409 },
        );
      }
      // Set the COMBINED package on the allocation before quoting. Veeqo buys
      // against the allocation's package, not against anything in the purchase
      // body, so this has to land first or the label prints the wrong box.
      await updateAllocationPackage(primary.allocationId, {
        weightLbs: group.weight,
        lengthIn: dims.length,
        widthIn: dims.width,
        heightIn: dims.height,
      });

      // ── Dual-date dance (v3.3 §13), same as the single-order buy ────────
      //
      //   labelDate         what Amazon sees on the label. Drives the Late
      //                     Shipment Rate, so it stays today.
      //   physicalShipDate  the day the box actually leaves. Pushed to Monday
      //                     when the Frozen rule picked Monday's pool.
      //
      // If the two diverge we move dispatch_date to the physical day so Veeqo
      // regenerates THAT day's rate pool (otherwise the re-quote below can't
      // find the Monday service we're buying), then move it straight back so
      // the label still prints with today's date.
      const labelDate = todayNY();
      const physicalShipDate = (rate.shipDate ?? "").match(/^\d{4}-\d{2}-\d{2}$/)
        ? String(rate.shipDate)
        : labelDate;
      const trickApplies = physicalShipDate !== labelDate;

      if (trickApplies) {
        try {
          await updateOrderDispatchDate(
            primary.orderId,
            `${physicalShipDate}T06:59:59.000Z`,
          );
        } catch (e) {
          console.warn(
            `[merge/buy] Could not pre-shift dispatch_date for ${primary.orderNumber} to ${physicalShipDate}:`,
            e instanceof Error ? e.message : e,
          );
        }
      }

      // Re-quote against the package we just set and buy the matching service.
      // Buying on a stale quote is what produced wrong-dimension labels before.
      const allocationId = primary.allocationId;
      const { rates, emptyDiag } = await fetchLiveRatesWithRetry(
        () => getShippingRates(allocationId),
      ).finally(async () => {
        // Restore dispatch_date before buying, including when quoting fails.
        // The rate selected against Monday's pool stays valid across the
        // restore (verified 2026-05-15 on the single-order path).
        if (trickApplies) {
          try {
            await updateOrderDispatchDate(
              primary.orderId,
              `${labelDate}T06:59:59.000Z`,
            );
          } catch (e) {
            console.warn(
              `[merge/buy] Could not restore dispatch_date to ${labelDate} for ${primary.orderNumber}:`,
              e instanceof Error ? e.message : e,
            );
          }
        }
      });
      const m = matchLiveRate(rates, {
        serviceType: rate.serviceType?.trim() || null,
        // Existing MergeGroupCard payloads put the Veeqo service title here.
        service: rate.service?.trim() || rate.carrier?.trim() || null,
        subCarrierId: rate.subCarrierId ?? null,
        price: rate.price ?? null,
        edd: rate.edd ?? null,
      });
      const match = m.rate;

      if (!match) {
        return NextResponse.json(
          {
            error:
              "Could not re-quote the chosen service at the combined package size — " +
              "label NOT bought. Refresh the rates and try again." +
              (m.reason ? ` ${m.reason}` : "") +
              (emptyDiag ? ` DIAG: ${emptyDiag}` : ""),
          },
          { status: 409 },
        );
      }

      // Final fail-closed TikTok live check right before the paid Veeqo POST
      // so a cancellation/fulfillment during rate shopping is never charged.
      const finalTikTokBlock = await verifyTikTokMembers();
      if (finalTikTokBlock) {
        return NextResponse.json({ error: finalTikTokBlock }, { status: 409 });
      }

      const str = (v: unknown, fallback = "") => (v != null ? String(v) : fallback);
      refusalTarget = { orderId: primary.orderId, allocationId };
      purchaseStarted = true;
      const shipment = await buyVeeqoLabel({
        allocationId: primary.allocationId,
        carrierId: str(match.carrier),
        remoteShipmentId: str(match.remote_shipment_id),
        serviceType: str(match.name),
        subCarrierId: str(match.sub_carrier_id),
        serviceCarrier: str(match.service_carrier),
        totalNetCharge: str(match.total_net_charge),
        baseRate: str(match.base_rate),
        vas: extractVasFromRate(match),
      });
      refusalTarget = undefined;
      tracking = pickTracking(shipment) ?? "";
      carrier = str(match.sub_carrier_id);
      service = str(match.title);
      price = match.total_net_charge != null ? parseFloat(String(match.total_net_charge)) : null;
      const s = shipment as {
        carrier_id?: number;
        carrier?: string | { name?: string };
        carrier_name?: string;
        id?: number | string;
        shipment?: {
          id?: number | string;
          carrier?: string | { name?: string };
          carrier_name?: string;
        };
      } | null;
      const buyShipping = [
        match.carrier,
        typeof s?.carrier === "string" ? s.carrier : s?.carrier?.name,
        typeof s?.shipment?.carrier === "string" ? s.shipment.carrier : s?.shipment?.carrier?.name,
        s?.carrier_name,
        s?.shipment?.carrier_name,
      ].some((name) => /^(amazon_shipping_v2|buy shipping)$/i.test(str(name).trim()));
      if (!buyShipping && typeof s?.carrier_id === "number") veeqoCarrierId = s.carrier_id;
      const sid = s?.id ?? s?.shipment?.id ?? null;
      if (sid != null && /^\d+$/.test(String(sid))) veeqoShipmentId = String(sid);
    }

    if (!tracking) {
      // The purchase call returned without a tracking number. We do NOT retry —
      // the label may well exist. Record nothing as bought and let the operator
      // check the carrier/marketplace before acting.
      return NextResponse.json(
        {
          error:
            "The label call returned no tracking number. Do NOT buy again — " +
            "check the order in Veeqo/Walmart first, the label may already exist.",
        },
        { status: 502 },
      );
    }

    // Retain each claim through fan-out, including when a mirror write is
    // ambiguous. The paid label is associated with the primary shipment.
    if (veeqoShipmentId) {
      for (const attempt of attempts) {
        await recordLabelAttempt(attempt, primary.orderId, veeqoShipmentId, tracking)
          .catch(() => console.error("[merge/buy] Could not record group purchase marker"));
      }
    }

    // Persist BEFORE fan-out. From here on, a failure can only leave tracking
    // un-mirrored — never a second label bought for the same box.
    await prisma.mergeGroup.update({
      where: { id: groupId },
      data: {
        status: "bought",
        trackingNumber: tracking,
        carrier,
        service,
        price,
        boughtAt: new Date(),
      },
    });

    // ── The label itself ──────────────────────────────────────────────────
    // A bought label nobody can print is not a bought label. The single-order
    // path has saved the PDF to Drive since day one; the merged path never
    // did, so the operator was left with a tracking number and no way to put
    // it on the box. Best-effort: a failure here never undoes the purchase,
    // and the base64 copy in the response means the operator can still open
    // and print it even when Drive is down.
    const pdf = await fetchLabelPdf({
      channelKind: group.channelKind,
      veeqoShipmentId,
      carrier,
      tracking,
    });
    let labelPdfUrl: string | null = null;
    let driveError: string | null = null;
    if (pdf) {
      const memberNumbers = group.members.map((m) => m.orderNumber);
      try {
        const drive = await uploadLabelPdf({
          folderSegments: buildFolderPath({
            actualShipDay: todayNY(),
            channel: group.storeName ?? group.channelKind,
            channelKind: group.channelKind,
          }).split("/"),
          filename: buildPdfFilename({
            edd: null,
            deliveryBy: null,
            product: `MERGED ${memberNumbers.join(" + ")}`,
            qty: memberNumbers.length,
          }),
          pdf,
        });
        if (drive.ok) labelPdfUrl = drive.result.webViewLink;
        else driveError = drive.reason;
      } catch (e) {
        driveError = e instanceof Error ? e.message : String(e);
      }
    }
    // Drive is the durable copy; the Veeqo proxy is the always-available one.
    // Keep the proxy as the fallback link so the group card can offer "Open
    // PDF" even when Drive isn't configured or refused the upload.
    if (!labelPdfUrl && veeqoShipmentId) {
      labelPdfUrl = `/api/shipping/label-pdf?shipmentId=${veeqoShipmentId}`;
    }
    if (labelPdfUrl) {
      await prisma.mergeGroup.update({
        where: { id: groupId },
        data: { labelPdfUrl },
      });
    }

    // ── Fan the tracking out, one order at a time ─────────────────────────
    const results: Array<{
      orderNumber: string;
      ok: boolean;
      skipped?: boolean;
      error?: string;
    }> = [];

    for (const m of group.members) {
      if (m.shipmentSyncedAt) {
        results.push({ orderNumber: m.orderNumber, ok: true, skipped: true });
        continue;
      }
      // Veeqo's own purchase already shipped the primary and pushed it to the
      // marketplace; only the siblings need a mirror shipment. On Walmart,
      // buying a label deliberately does NOT ship-confirm, so every member —
      // primary included — still needs one.
      const primaryAlreadyShipped =
        group.channelKind !== "walmart" && m.orderId === group.primaryOrderId;
      if (primaryAlreadyShipped) {
        await prisma.mergeGroupMember.update({
          where: { id: m.id },
          data: { shipmentSyncedAt: new Date(), shipmentSyncError: null },
        });
        results.push({ orderNumber: m.orderNumber, ok: true });
        continue;
      }

      try {
        if (group.channelKind === "walmart") {
          if (!m.walmartPurchaseOrderId) {
            throw new Error("member has no Walmart purchase order id");
          }
          const client = getWalmartClient();
          const api = new WalmartOrdersApi(client);
          const order = await api.getOrderById(m.walmartPurchaseOrderId);
          const shipDateTime = new Date();
          const lines: WalmartShipLineInput[] = order.orderLines.map((l) => ({
            lineNumber: l.lineNumber,
            quantity: l.orderedQty,
            shipDateTime,
            carrierName: carrier,
            methodCode: "Standard",
            trackingNumber: tracking,
          }));
          if (lines.length === 0) throw new Error("order has no lines to ship");
          await api.shipOrderLines(m.walmartPurchaseOrderId, lines, {
            // The operator explicitly merged and bought — that is a deliberate
            // "ship anyway" even if the buyer has since requested cancellation.
            intentToCancelOverride: true,
          });
        } else if (group.channelKind === "amazon") {
          await confirmAmazonOrderShipment({
            amazonOrderId: m.orderNumber,
            storeName: memberStoreByOrderId.get(m.orderId) ?? group.storeName,
            carrier,
            service,
            trackingNumber: tracking,
          });

          // Amazon owns the confirmation. Veeqo only mirrors it locally.
          try {
            if (!m.allocationId) throw new Error("member has no Veeqo allocation");
            const order = await loadShippingOrder(m.orderId);
            const allocation = order.allocations?.find(
              (a: { id: unknown }) => String(a.id) === m.allocationId,
            );
            if (!allocation) throw new Error("member's Veeqo allocation no longer exists");
            if (!await hasActiveVeeqoLabel(m.orderId, { allocations: [allocation] })) {
              await createManualShipment({
                orderId: m.orderId,
                allocationId: m.allocationId,
                trackingNumber: tracking,
                updateRemoteOrder: false,
              });
            }
          } catch (e) {
            console.warn(
              `[merge/buy] Veeqo mirror failed for ${m.orderNumber}:`,
              e instanceof Error ? e.message : String(e),
            );
          }
        } else {
          if (!m.allocationId) throw new Error("member has no Veeqo allocation");
          await createManualShipment({
            orderId: m.orderId,
            allocationId: m.allocationId,
            trackingNumber: tracking,
            ...(veeqoCarrierId === undefined ? {} : { carrierId: veeqoCarrierId }),
            updateRemoteOrder: true,
          });
        }
        await prisma.mergeGroupMember.update({
          where: { id: m.id },
          data: { shipmentSyncedAt: new Date(), shipmentSyncError: null },
        });
        results.push({ orderNumber: m.orderNumber, ok: true });
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        console.error(
          `[merge/buy] tracking fan-out failed for ${m.orderNumber}:`,
          reason,
        );
        await prisma.mergeGroupMember.update({
          where: { id: m.id },
          data: { shipmentSyncError: group.channelKind === "amazon" ? reason : reason.slice(0, 500) },
        }).catch((updateError: unknown) => {
          console.error(
            `[merge/buy] could not record sync error for ${m.orderNumber}:`,
            updateError instanceof Error ? updateError.message : String(updateError),
          );
        });
        results.push({ orderNumber: m.orderNumber, ok: false, error: reason });
        // Keep going: the remaining orders are independent, and stopping here
        // would leave more of them un-shipped than necessary.
      }
    }

    const failed = results.filter((r) => !r.ok);
    after(() => {
      console.log(
        `[merge/buy] group=${groupId} channel=${group.channelKind} ` +
          `tracking=${tracking} members=${results.length} failed=${failed.length}`,
      );
    });

    return NextResponse.json({
      ok: failed.length === 0,
      groupId,
      tracking,
      carrier,
      service,
      price,
      labelPdfUrl,
      // The bytes themselves, so the card can open/print the label even if
      // Drive failed AND the proxy link isn't usable (Walmart has no proxy).
      pdfBase64: pdf && !labelPdfUrl ? pdf.toString("base64") : null,
      driveError,
      members: results,
      // Said plainly, because a half-mirrored group is the one state that needs
      // a human: the box ships either way, but a marketplace order without its
      // tracking will read as late.
      warning:
        failed.length > 0
          ? `Label bought, but ${failed.length} order(s) did not receive the tracking. ` +
            "Fix the cause and use Resend tracking — do NOT buy another label."
          : null,
    });
  } catch (e) {
    if (purchaseStarted && refusalTarget && isConfirmedVeeqoPurchaseRefusal(e)) {
      try {
        const { orderId, allocationId } = refusalTarget;
        const current = await loadShippingOrder(orderId);
        purchaseStarted = !await canReleaseVeeqoRefusal(orderId, allocationId, current);
      } catch {
        // Keep every claim when the readback is unavailable.
      }
    }
    const reason = e instanceof Error ? e.message : String(e);
    console.error("[shipping/merge/buy] failed:", reason);
    return NextResponse.json({ error: reason }, { status: 500 });
  } finally {
    if (!purchaseStarted) {
      for (const attempt of attempts) {
        await releaseLabelAttempt(attempt)
          .catch(() => console.error("[merge/buy] Could not release unused purchase marker"));
      }
    }
  }
}

// Pull the purchased label's PDF bytes from whichever channel bought it.
// Best-effort by contract: every failure returns null and is logged, because
// the label is already paid for and nothing here may look like a reason to
// buy a second one.
//
// The magic-byte guard matters: Veeqo's label endpoint without `format=pdf`
// answers with a tiny JSON counter (`{"labels_count":1}`), and uploading that
// to Drive would file a fake label the operator later can't print.
async function fetchLabelPdf(args: {
  channelKind: string;
  veeqoShipmentId: string | null;
  carrier: string;
  tracking: string;
}): Promise<Buffer | null> {
  try {
    let buf: Buffer | null = null;
    if (args.channelKind === "walmart") {
      const client = getWalmartClient();
      const res = await downloadWalmartLabelPdf(client, args.carrier, args.tracking);
      if (!res.ok) {
        console.warn(`[merge/buy] Walmart label PDF: HTTP ${res.status}`);
        return null;
      }
      const raw = Buffer.from(await res.arrayBuffer());
      // Walmart answers either with the PDF itself or with JSON carrying a
      // base64 `labelImage` — both shapes are in the wild.
      if (raw.subarray(0, 5).toString("ascii") === "%PDF-") {
        buf = raw;
      } else {
        const text = raw.toString("utf-8");
        const m = text.match(/"label(?:Image|Data)"\s*:\s*"([^"]+)"/);
        if (m) buf = Buffer.from(m[1], "base64");
      }
    } else if (args.veeqoShipmentId) {
      const base = process.env.VEEQO_BASE_URL || "https://api.veeqo.com";
      const res = await fetch(
        `${base}/shipping/labels?shipment_ids%5B%5D=${args.veeqoShipmentId}&format=pdf`,
        {
          headers: {
            "x-api-key": process.env.VEEQO_API_KEY || "",
            Accept: "application/pdf",
          },
        },
      );
      if (!res.ok) {
        console.warn(`[merge/buy] Veeqo label PDF: HTTP ${res.status}`);
        return null;
      }
      buf = Buffer.from(await res.arrayBuffer());
    }
    if (!buf) return null;
    if (buf.length < 1000 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
      console.warn(
        `[merge/buy] label response is not a PDF (${buf.length} bytes)`,
      );
      return null;
    }
    return buf;
  } catch (e) {
    console.warn(
      "[merge/buy] label PDF fetch failed:",
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

// Veeqo's tracking field varies by carrier: a plain string, an object with
// `value`/`number`, or nested under `shipment`.
function pickTracking(shipment: unknown): string | null {
  if (!shipment || typeof shipment !== "object") return null;
  const s = shipment as Record<string, unknown>;
  const inner = s.shipment as Record<string, unknown> | undefined;
  for (const c of [s.tracking_number, s.trackingNumber, inner?.tracking_number]) {
    if (typeof c === "string" && c.trim()) return c;
    if (c && typeof c === "object") {
      const o = c as Record<string, unknown>;
      const v =
        (typeof o.tracking_number === "string" && o.tracking_number) ||
        (typeof o.value === "string" && o.value) ||
        (typeof o.number === "string" && o.number);
      if (v) return v;
    }
  }
  return null;
}
