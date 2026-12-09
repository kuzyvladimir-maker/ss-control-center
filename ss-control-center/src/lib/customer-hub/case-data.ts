/**
 * Collects the minimum case data set (case-data-gate.ts) for one buyer
 * message, walking each item's source chain and recording every attempt.
 * Read-only towards marketplaces: SP-API GETs, Veeqo GETs, carrier GETs.
 */
import { prisma } from "@/lib/prisma";
import { MARKETPLACE_ID, spApiGet } from "@/lib/amazon-sp-api/client";
import { getMerchantToken } from "@/lib/amazon-sp-api/sellers";
import { getCatalogContent } from "@/lib/amazon/growth/catalog";
import { getGmailAccountByEmail, readMessage } from "@/lib/gmail-api";
import { parseAmazonBuyerEmail } from "./gmail-parser";
import { inquiryDecision, isListingShippingQuestion, ownListingOffer, reportedShipping, type ListingInquiry } from "./listing-inquiry";
import { getOrderFinancialEvents } from "@/lib/amazon-sp-api/finances";
import { veeqoShipments } from "@/lib/veeqo/tracking";
import { decideFromFacts, type DecisionEvidence } from "./decision-facts";
import { veeqoFetch, getProduct } from "@/lib/veeqo/client";
import { parseTempClass } from "@/lib/shipping/temp-class/classes";
import { getUpsTracking } from "@/lib/carriers/ups-tracking";
import { getFedexTracking } from "@/lib/carriers/fedex-tracking";
import { getUspsTracking } from "@/lib/carriers/usps-tracking";
import { transitFacts, type TransitEvent } from "./transit";
import { cancelFactForOrder } from "./cancel-requests";
import type { CancelRequestFact } from "./cancel-rules";
import { labelFactFromRecords, pacificDay, type PurchasedLabelFact } from "./service-promise";
import { REVIEW_REQUEST_RE, offersReplacement } from "./reply-policy";
import { acceptedPercent, matchSentOffer, ownerIssuanceSource, postedRefundMatches, type AcceptedRefund } from "./accepted-refund";
import {
  type CaseDataItem,
  type CaseDataKey,
  type CaseDataSnapshot,
  type SourceAttempt,
} from "./case-data-gate";

type Msg = NonNullable<Awaited<ReturnType<typeof prisma.buyerMessage.findUnique>>>;

export interface ThreadEntry {
  at: string;
  who: "buyer" | "us" | "amazon";
  text: string;
  /** An Amazon system notice (cancellation request), not a message. */
  notice?: boolean;
}

export interface CollectResult {
  snapshot: CaseDataSnapshot;
  thread: ThreadEntry[];
  /** Fields worth persisting on the message (fresh tracking, product type). */
  patch: { asin?: string; trackingEvents?: string; productType?: string; trackingNumber?: string; carrier?: string; service?: string; orderTotal?: number; orderDate?: string; product?: string; promisedEdd?: string; actualDelivery?: string | null; trackingStatus?: string; carrierEstimatedDelivery?: string | null };
}

// Minimal shape of a Veeqo order line, enough to resolve product id + SKU for
// the M7 Frozen/Dry tag lookup. Veeqo returns far more; we only read these.
type VeeqoLine = {
  sellable?: {
    sku_code?: string;
    sku?: string;
    id?: number;
    product_id?: number;
    product?: { id?: number };
  };
};
type VeeqoOrder = { number?: string; line_items?: VeeqoLine[] };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 120);


function item(
  key: CaseDataKey,
  present: boolean,
  fact: string,
  factRu: string,
  tried: SourceAttempt[]
): CaseDataItem {
  return { key, present, fact: present ? fact : "", factRu: present ? factRu : "", tried };
}

/**
 * Guess the carrier from the tracking number when the stored carrier is
 * ambiguous ("Buy Shipping" is a billing label, not a carrier). USPS numbers
 * are 20–22 digits starting 91/92/93/94 (or the "9400…" IMpb form); UPS starts
 * "1Z"; FedEx is 12/15 digits. Diana's 9334610990150220712718 is USPS — without
 * this it would fall through to the UPS endpoint and return nothing.
 */
function inferCarrier(carrier: string | null, tracking: string): "usps" | "fedex" | "ups" {
  const c = (carrier || "").toLowerCase();
  if (c.includes("usps")) return "usps";
  if (c.includes("fedex")) return "fedex";
  if (c.includes("ups")) return "ups";
  const t = (tracking || "").replace(/\s+/g, "");
  if (/^1Z/i.test(t)) return "ups";
  if (/^9[1-5]\d{18,20}$/.test(t) || /^9400\d{18,}$/.test(t)) return "usps";
  if (/^\d{12}$|^\d{15}$|^\d{20,22}$/.test(t)) return "fedex";
  return "ups";
}

/**
 * Live carrier events plus the carrier's own estimated delivery day. The
 * estimate is compared with Amazon's Deliver by before anything quotes it
 * (addendum edit 17c): null = the carrier gave none.
 */
async function carrierEvents(carrier: string | null, tracking: string): Promise<{ events: TransitEvent[] | null; estimate: string | null }> {
  const which = inferCarrier(carrier, tracking);
  const info =
    which === "fedex"
      ? await getFedexTracking(tracking)
      : which === "usps"
        ? await getUspsTracking(tracking)
        : await getUpsTracking(tracking);
  const estimate = typeof info?.estimatedDelivery === "string" && /^\d{4}-\d{2}-\d{2}/.test(info.estimatedDelivery) ? info.estimatedDelivery.slice(0, 10) : null;
  return { events: info?.events?.length ? info.events : null, estimate };
}

// Older ingests missed the labelled ASIN. Recover only from the exact message in its store mailbox.
async function inquiryListing(m: Msg, buyerText: string, previous?: ListingInquiry): Promise<ListingInquiry | null> {
  let asin = previous?.asin === m.asin ? m.asin : null;
  let title = asin ? previous?.title ?? null : null;
  if (!asin && m.gmailMessageId && m.gmailThreadId && m.storeEmail) {
    const mailbox = m.storeEmail.toLowerCase();
    const account = await getGmailAccountByEmail(mailbox).catch(() => null);
    if (account) {
      const raw = await readMessage(account.refreshToken, m.gmailMessageId).catch(() => null);
      if (raw && raw.id === m.gmailMessageId && raw.threadId === m.gmailThreadId) {
        const parsed = parseAmazonBuyerEmail(raw, new Map([[mailbox, { storeName: m.storeName, storeIndex: m.storeIndex }]]));
        if (parsed?.storeEmail === mailbox && parsed.storeName === m.storeName) {
          if (parsed.amazonOrderId) return null;
          asin = parsed.asin;
        }
      }
    }
  }
  let offer: ListingInquiry["offer"] = null;
  if (asin) {
    const [catalog, pricing, seller] = await Promise.all([
      getCatalogContent(m.storeIndex, asin, AbortSignal.timeout(8000)),
      spApiGet(`/products/pricing/v0/items/${encodeURIComponent(asin)}/offers`, {
        storeId: `store${m.storeIndex}`, params: { MarketplaceId: MARKETPLACE_ID, ItemCondition: "New", CustomerType: "Consumer" },
        retries: 1, signal: AbortSignal.timeout(8000),
      }).catch(() => null),
      getMerchantToken(m.storeIndex, AbortSignal.timeout(8000)).catch(() => null),
    ]);
    title = catalog?.title || title;
    offer = ownListingOffer(pricing?.payload, asin, MARKETPLACE_ID, seller);
  }
  return { asin, title, buyerText, quotedShippingUsd: reportedShipping(buyerText), asksAboutPrime: /\bprime\b/i.test(buyerText), offer };
}

export async function collectCaseData(
  m: Msg,
  prev?: CaseDataSnapshot | null
): Promise<CollectResult> {
  const storeId = `store${m.storeIndex}`;
  const orderId = m.amazonOrderId;
  const patch: CollectResult["patch"] = {};
  const items: CaseDataItem[] = [];

  // ── M1 buyer text ───────────────────────────────────────────────────
  const text = (m.customerMessage || "").replace(/\s*View Message\s*$/i, "").trim();
  items.push(
    item("M1", text.length > 0, `Buyer wrote: "${text.slice(0, 300)}"`, "текст покупателя есть", [
      { source: "Gmail (уведомление Amazon)", ok: text.length > 0, note: text ? undefined : "пустое письмо" },
    ])
  );

  // ── M2 thread ───────────────────────────────────────────────────────
  const thread: ThreadEntry[] = [];
  let acceptedRefund: AcceptedRefund | null = null;
  let offerSentAt: string | null = null;
  const m2tried: SourceAttempt[] = [];
  let cancelRequest: CancelRequestFact | null = null;
  let orderlessMail = !orderId && m.channel === "Amazon" && m.source === "gmail" && !!m.gmailThreadId &&
    !m.orderDate && m.orderTotal == null && !m.trackingNumber && !m.actualDelivery;
  let previousListingQuestion = false;
  try {
    const currentTs = (m.receivedAt || m.createdAt).getTime();
    const rawRows = orderId || orderlessMail
      ? await prisma.buyerMessage.findMany({
          // A row read off the Seller Central screen is the hub's own
          // cross-check of a message already in this list, never a turn of the conversation.
          // Query all messages for this exact order (or gmail thread when orderless) and filter
          // chronologically by receivedAt ?? createdAt so late-synced earlier turns are never lost.
          where: { ...(orderId ? { amazonOrderId: orderId } : { gmailThreadId: m.gmailThreadId, channel: "Amazon" }), storeIndex: m.storeIndex, id: { not: m.id }, NOT: { source: "screenshot" } },
          orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }],
        })
      : [];
    const rows = rawRows
      .filter((r) => (r.receivedAt || r.createdAt).getTime() <= currentTs)
      .sort((a, b) => (a.receivedAt || a.createdAt).getTime() - (b.receivedAt || b.createdAt).getTime());
    for (const r of rows) {
      if (r.amazonOrderId || r.trackingNumber || r.orderDate) orderlessMail = false;
      if (orderlessMail && r.direction === "incoming") {
        previousListingQuestion = isListingShippingQuestion(r.customerMessage || "", previousListingQuestion);
      }
      const amazonCs = /This is Amazon.s Customer Service/i.test(r.customerMessage || "");
      thread.push({
        at: (r.receivedAt || r.createdAt).toISOString(),
        who: r.direction === "outgoing" ? "us" : amazonCs ? "amazon" : "buyer",
        text: (r.customerMessage || "").replace(/\s*View Message\s*$/i, "").trim(),
      });
    }
    m2tried.push({ source: "база хаба", ok: true, note: `${rows.length} сообщ.` });
    // An owner-edit KB example is not proof of sending. Only completed
    // sends / outgoing rows can turn a new request into a follow-up reply.
    // Prefer the exact text on a SENT card when present so stale pre-revision drafts never enter history.
    const sentIncomingIds = rows
      .filter((r) => r.direction === "incoming" && r.responseSentAt && r.responseSentAt.getTime() <= currentTs)
      .map((r) => r.id);
    const sentCardsByMsg = new Map<string, Array<{ id: string; cardJson: string }>>();
    if (sentIncomingIds.length > 0) {
      const sentCards = await prisma.csCard.findMany({
        where: { buyerMessageId: { in: sentIncomingIds }, status: "SENT" },
        orderBy: { version: "desc" },
        select: { id: true, buyerMessageId: true, cardJson: true },
      });
      for (const sc of sentCards) {
        const list = sentCardsByMsg.get(sc.buyerMessageId) || [];
        list.push({ id: sc.id, cardJson: sc.cardJson });
        sentCardsByMsg.set(sc.buyerMessageId, list);
      }
    }
    const sentTextForRow = (r: (typeof rows)[number]): string | null => {
      if (r.editedResponse?.trim()) return r.editedResponse.trim();
      const sentCard = sentCardsByMsg.get(r.id)?.[0];
      if (sentCard) {
        try {
          const parsed = JSON.parse(sentCard.cardJson) as { draftEn?: string };
          if (parsed.draftEn?.trim()) return parsed.draftEn.trim();
        } catch {
          // ignore malformed cardJson
        }
      }
      return r.suggestedResponse?.trim() || null;
    };
    for (const r of rows) {
      if (r.direction !== "incoming" || !r.responseSentAt || r.responseSentAt.getTime() > currentTs) continue;
      const sent = sentTextForRow(r);
      if (sent && !thread.some(t => t.who === "us" && t.text.trim() === sent)) thread.push({ at: r.responseSentAt.toISOString(), who: "us", text: sent });
    }
    m2tried.push({ source: "подтверждённые отправки хаба / outgoing", ok: true, note: `${thread.filter(t => t.who === "us").length}` });
    // Amazon's cancellation notice is part of the order's history (owner,
    // 2026-11-02 — brenda's 17.10 request never reached the hub).
    if (orderId) {
      try {
        cancelRequest = await cancelFactForOrder(orderId, m.storeIndex);
      } catch (e) {
        m2tried.push({ source: "уведомления Amazon об отмене", ok: false, note: errText(e) });
      }
      if (cancelRequest)
        thread.push({
          at: cancelRequest.requestedAt,
          who: "amazon",
          notice: true,
          text:
            cancelRequest.kind === "CANCELLED"
              ? "Amazon notification: the order was cancelled at the buyer's request."
              : "Amazon notification: the buyer submitted an official order cancellation request.",
        });
    }
    thread.sort((a, b) => a.at.localeCompare(b.at));
    const rate = acceptedPercent(text);
    const received = m.receivedAt ?? m.createdAt;
    if (orderId && m.channel === "Amazon" && rate !== null) {
      // Walk backwards across all prior outgoing turns on this order (not only the single last turn),
      // so an intermediate info reply (e.g., shipping-cost explanation) does not hide an earlier open offer.
      const priorOurTurns = thread
        .filter((t) => !t.notice && t.who === "us" && Date.parse(t.at) < received.getTime())
        .reverse();
      for (const turn of priorOurTurns) {
        if (cancelRequest && Date.parse(cancelRequest.requestedAt) >= Date.parse(turn.at)) break;
        const matchedRows = rows.filter((r) => r.channel === m.channel && r.direction === "incoming" && r.responseSentAt &&
          r.responseSentAt < received && sentTextForRow(r) === turn.text.trim() &&
          !(r.customerName && m.customerName && r.customerName.trim().toLowerCase() !== m.customerName.trim().toLowerCase()));
        if (matchedRows.length === 1) {
          const cards = sentCardsByMsg.get(matchedRows[0].id) || [];
          if (cards.length === 1) {
            const match = matchSentOffer(cards[0].id, JSON.parse(cards[0].cardJson), turn.text, rate);
            if (match) {
              acceptedRefund = match;
              offerSentAt = matchedRows[0].responseSentAt!.toISOString();
              break;
            }
          }
        }
      }
    }
  } catch (e) {
    m2tried.push({ source: "база хаба", ok: false, note: errText(e) });
  }
  const m2ok = m2tried.length > 0 && m2tried.every((t) => t.ok);
  items.push(
    item(
      "M2",
      m2ok,
      thread.length
        ? `Earlier on this order: ${thread.length} message(s) — ${thread
            .map((t) => `[${t.at.slice(0, 10)}] ${t.who.toUpperCase()}: ${t.text.replace(/\s+/g, " ").slice(0, 400)}`)
            .join(" | ")}`
        : "No earlier messages in this conversation.",
      `по доступной истории: ${thread.filter(t => !t.notice).length} сообщ., ${thread.filter(t => t.notice).length} уведомлений Amazon; ${thread.some(t => t.who === "us") ? "ответ после нашего сообщения" : "новое обращение"}`,
      m2tried
    )
  );

  if (orderlessMail && isListingShippingQuestion(text, previousListingQuestion)) {
    const listing = await inquiryListing(m, text, prev?.listingInquiry);
    if (listing) {
      if (listing.asin) patch.asin = listing.asin;
      if (listing.title) patch.product = listing.title;
      return {
        snapshot: { collectedAt: new Date().toISOString(), items, listingInquiry: listing,
          decision: inquiryDecision(listing, thread.some(t => t.who === "us")) },
        patch, thread,
      };
    }
  }

  // ── M3 order + M4 dates ─────────────────────────────────────────────
  const m3tried: SourceAttempt[] = [];
  let status: string | null = null;
  let total: string | null = null;
  let purchased: string | null = null;
  let shipBy: string | null = null;
  let deliverBy: string | null = null;
  let itemsLine: string | null = null;
  // The shipping level the BUYER chose at checkout (Standard / Expedited /
  // NextDay …) — a different fact from the service we bought (playbook F7).
  let buyerShippingLevel: string | null = null;
  // Order lines as Amazon reports them — the pack-size rule (addendum edit 10)
  // reads the ordered quantity and the unit size from here, never from a guess.
  let orderLines: Array<{ qty: number | null; title: string }> | undefined;
  if (orderId) {
    try {
      const o = (await spApiGet(`/orders/v0/orders/${orderId}`, { storeId }))?.payload;
      status = o?.OrderStatus ?? null;
      total = o?.OrderTotal?.Amount ? `$${o.OrderTotal.Amount}` : null;
      purchased = o?.PurchaseDate?.slice(0, 10) ?? null;
      // Ship by / Deliver by arrive as the last second of the day in Pacific
      // time, written in UTC ("…-08T07:59:59Z" is the 7th). Cutting the
      // string read both deadlines ONE DAY LATE (verified 2026-11-29 against
      // the Shipping Labels module) — rule E1 compares against these days.
      shipBy = pacificDay(o?.LatestShipDate) ?? null;
      deliverBy = pacificDay(o?.LatestDeliveryDate) ?? null;
      buyerShippingLevel = [o?.ShipmentServiceLevelCategory, o?.ShipServiceLevel].filter((x: unknown) => typeof x === "string" && x).join(" / ") || null;
      m3tried.push({ source: "SP-API Orders", ok: Boolean(status) });
      const its = (await spApiGet(`/orders/v0/orders/${orderId}/orderItems`, { storeId }))?.payload?.OrderItems || [];
      if (its.length)
        orderLines = its.map((i: { QuantityOrdered?: number; Title?: string }) => ({ qty: typeof i.QuantityOrdered === "number" ? i.QuantityOrdered : null, title: (i.Title || "").slice(0, 200) }));
      if (its.length)
        itemsLine = its
          .map((i: { QuantityOrdered?: number; Title?: string; ASIN?: string }) => `${i.QuantityOrdered ?? "?"}× ${(i.Title || "").slice(0, 70)} (${i.ASIN})`)
          .join("; ");
    } catch (e) {
      m3tried.push({ source: "SP-API Orders", ok: false, note: errText(e) });
    }
    if (!status || !shipBy) {
      try {
        const db = await prisma.amazonOrder.findFirst({ where: { amazonOrderId: orderId } });
        if (db) {
          status = status || db.status;
          total = total || (db.orderTotal ? `$${db.orderTotal}` : null);
          purchased = purchased || db.purchaseDate?.toISOString().slice(0, 10) || null;
          shipBy = shipBy || pacificDay(db.latestShipDate) || null;
          deliverBy = deliverBy || pacificDay(db.latestDeliveryDate) || null;
        }
        m3tried.push({ source: "копия заказа в базе", ok: Boolean(db) });
      } catch (e) {
        m3tried.push({ source: "копия заказа в базе", ok: false, note: errText(e) });
      }
    }
    if (!itemsLine && m.product) itemsLine = `${m.quantity ?? "?"}× ${m.product.slice(0, 70)}${m.asin ? ` (${m.asin})` : ""}`;
    deliverBy = deliverBy || m.promisedEdd || null;
  } else {
    m3tried.push({ source: "номер заказа", ok: false, note: "в письме нет номера заказа" });
  }
  const m3ok = Boolean(status && itemsLine && total && purchased);
  items.push(
    item(
      "M3",
      m3ok,
      `Order ${orderId}: status ${status}; items: ${itemsLine}; total ${total}; purchased ${purchased}`,
      `заказ ${status}, ${itemsLine}, ${total}`,
      m3tried
    )
  );
  const datesNotApplicable = status === "Pending" || status === "Canceled";
  items.push(
    item(
      "M4",
      Boolean(shipBy && deliverBy) || datesNotApplicable,
      shipBy && deliverBy
        ? `Ship by ${shipBy}; Deliver by (Amazon window end) ${deliverBy}`
        : datesNotApplicable
          ? `Order status is ${status}; Amazon has not assigned Ship by / Deliver by dates.`
          : `Ship by ${shipBy}; Deliver by (Amazon window end) ${deliverBy}`,
      shipBy && deliverBy
        ? `Ship by ${shipBy}, Deliver by ${deliverBy}`
        : datesNotApplicable
          ? `заказ ${status} — даты Ship by / Deliver by не назначены Amazon`
          : `Ship by ${shipBy}, Deliver by ${deliverBy}`,
      m3tried
    )
  );

  if (total && Number.isFinite(Number(total.replace("$", "")))) patch.orderTotal = Number(total.replace("$", ""));
  if (purchased) patch.orderDate = purchased;
  if (itemsLine) patch.product = itemsLine;
  if (deliverBy) patch.promisedEdd = deliverBy;
  const checkedAt = new Date().toISOString();
  const evidence: DecisionEvidence = {
    receivedAt: (m.receivedAt || m.createdAt).toISOString(),
    threadMode: thread.some(t => t.who === "us" && !t.notice) ? "reply" : "new",
    previousBuyerMessages: thread.filter(t => t.who === "buyer" && !t.notice).length,
    label: { state: "unknown", at: null, checkedAt, source: "Veeqo live exact order / allocations / shipment.created_at" },
    tracking: { live: false, checkedAt, events: [], source: "carrier API" },
    issues: [],
    dates: { purchased, shipBy, deliverBy },
    purchasedLabel: null,
    // Decided from the texts we actually sent, never from the model's memory.
    thread: {
      photosRequested: thread.some((t) => t.who === "us" && /\b(photos?|pictures?|images?)\b/i.test(t.text)),
      reviewRequested: thread.some((t) => t.who === "us" && REVIEW_REQUEST_RE.test(t.text)),
      // A replacement we offered or announced (a refusal "unable to issue a replacement" does not count).
      replacementInThread: thread.some((t) => t.who === "us" && offersReplacement(t.text)),
      // We already gave the "marked as delivered — please check" answer.
      deliveryCheckSent: thread.some((t) => t.who === "us" && /\b(?:was|as|been) delivered\b|\bconfirmed (?:the )?delivery\b|\bdelivery confirmation\b/i.test(t.text) && /\b(?:check|locate|neighbou?rs?|household)\b/i.test(t.text)),
    },
    orderLines,
    carrierEstimate: null,
  };
  let tracking = m.trackingNumber;
  let carrier = m.carrier;
  const m5tried: SourceAttempt[] = [];
  try {
    const orders = orderId ? await veeqoFetch(`/orders?query=${encodeURIComponent(orderId)}&page_size=100`) : [];
    const order = Array.isArray(orders) ? orders.find(o => String(o?.number || "") === orderId) : null;
    if (order && Array.isArray(order.allocations)) {
      const shipments = veeqoShipments(order);
      if (shipments.length > 1) evidence.issues.push("несколько отгрузок: требуется сверка всех треков");
      const sh = shipments[0];
      if (sh) {
        evidence.label = { ...evidence.label, state: "purchased", at: sh.createdAt };
        tracking = sh.tracking || tracking;
        carrier = sh.carrier || carrier;
        if (tracking) patch.trackingNumber = tracking;
        if (carrier) patch.carrier = carrier;
        if (sh.service) patch.service = sh.service;
      } else if (!tracking) {
        evidence.label.state = "absent";
      } else evidence.issues.push("Veeqo не показывает отгрузку, но в хабе есть трек");
    }
    m5tried.push({ source: evidence.label.source, ok: evidence.label.state !== "unknown" });
  } catch (e) { m5tried.push({ source: evidence.label.source, ok: false, note: errText(e) }); }
  // The label we BOUGHT, from our own Shipping Labels record: the service,
  // the delivery date that service promised (rule E1) and whether it came
  // from Amazon Buy Shipping. Read-only. A missing record is reported as
  // missing — no promise date is ever derived from the service name.
  let purchasedLabel: PurchasedLabelFact | null = null;
  if (orderId && evidence.label.state === "purchased") {
    try {
      const rows = await prisma.shippingPlanItem.findMany({
        where: { orderNumber: orderId, status: "bought" },
        select: { trackingNumber: true, service: true, carrier: true, carrierId: true, edd: true, physicalShipDate: true, labelDate: true },
        orderBy: { updatedAt: "desc" },
        take: 10,
      });
      purchasedLabel = labelFactFromRecords(rows, tracking);
      m5tried.push({
        source: "Shipping Labels (купленная этикетка)",
        ok: Boolean(purchasedLabel),
        note: purchasedLabel ? undefined : rows.length ? "запись есть, но трек-номер не совпал" : "записи о покупке нет",
      });
    } catch (e) {
      m5tried.push({ source: "Shipping Labels (купленная этикетка)", ok: false, note: errText(e) });
    }
  }
  evidence.purchasedLabel = purchasedLabel;
  const boughtService = purchasedLabel?.service || patch.service || m.service || null;
  const buyShippingEn = purchasedLabel?.buyShipping === true ? "yes" : purchasedLabel?.buyShipping === false ? "NO" : "not confirmed";
  const buyShippingRu = purchasedLabel?.buyShipping === true ? "да" : purchasedLabel?.buyShipping === false ? "НЕТ" : "не подтверждено";
  items.push(item("M5", evidence.label.state !== "unknown",
    `Label: ${evidence.label.state}, purchased ${evidence.label.at || "not applicable/unknown"}; carrier ${carrier}, tracking ${tracking}; service we bought: ${boughtService || "unknown"}; shipping level the buyer chose: ${buyerShippingLevel || "unknown"}; bought through Amazon Buy Shipping: ${buyShippingEn}; delivery date promised by the purchased service: ${purchasedLabel?.promisedDate || "NOT AVAILABLE"}; checked ${checkedAt}`,
    `Этикетка: ${evidence.label.state}, время ${evidence.label.at || "нет"}; ${carrier || "—"}, трек ${tracking || "нет"}; купленный сервис: ${boughtService || "нет данных"}; покупатель выбрал: ${buyerShippingLevel || "нет данных"}; Amazon Buy Shipping: ${buyShippingRu}; обещанная дата сервиса: ${purchasedLabel?.promisedDate || "НЕИЗВЕСТНА"}; проверено ${checkedAt}`, m5tried));

  // ── M6 carrier tracking ─────────────────────────────────────────────
  const m6tried: SourceAttempt[] = [];
  let events: TransitEvent[] | null = null;
  if (evidence.label.state === "absent") {
    items.push(item("M6", true, "Live Veeqo: no label or tracking; carrier lookup not applicable.", "Veeqo: этикетки и трека нет; запрос перевозчику неприменим", [{ source: evidence.label.source, ok: true }]));
  } else {
    // Fresh carrier data first — the stored events can be days old (a
    // reprinted label may have been scanned since the buyer wrote).
    if (tracking) {
      try {
        const live = await carrierEvents(carrier, tracking);
        events = live.events;
        evidence.carrierEstimate = live.estimate;
        evidence.tracking.live = Boolean(events?.length);
        evidence.tracking.events = events || [];
        evidence.tracking.checkedAt = new Date().toISOString();
        evidence.tracking.source = `${inferCarrier(carrier, tracking).toUpperCase()} API (${tracking})`;
        if (events?.length) patch.trackingEvents = JSON.stringify(events);
        m6tried.push({ source: "API перевозчика (UPS/FedEx/USPS)", ok: Boolean(events?.length) });
      } catch (e) {
        m6tried.push({ source: "API перевозчика (UPS/FedEx/USPS)", ok: false, note: errText(e) });
      }
    }
    if (!events?.length) {
      try {
        events = m.trackingEvents ? (JSON.parse(m.trackingEvents) as TransitEvent[]) : null;
      } catch {
        events = null;
      }
      m6tried.push({ source: "сохранённый трекинг", ok: Boolean(events?.length) });
    }
    const tf = transitFacts(events);
    if (evidence.tracking.live) {
      // The live answer replaces an older estimate stored on the message.
      patch.carrierEstimatedDelivery = tf.delivered ? null : evidence.carrierEstimate ?? null;
      patch.actualDelivery = tf.delivered;
      patch.trackingStatus = tf.delivered ? "delivered" : tf.firstCarrierScan ? "in_transit" : "label_created";
    }
    const ok = evidence.tracking.live;
    // Owner rule (2026-10-25, topic 42, Diana): the card's tracking fact must
    // ALWAYS state the delivery verdict (delivered or NOT), the last scan date
    // + location, and whether the carrier flagged a delay — this is the
    // mandatory minimum a decision is built on. A circling, undelivered,
    // past-window package is a carrier delay, never a reason to offer a cancel.
    const carrierEn = carrier || "carrier";
    const carrierRu = carrier || "перевозчик";
    const last = tf.lastScan
      ? `; last scan ${tf.lastScan}${tf.lastLocation ? ` at ${tf.lastLocation}` : ""}${tf.lastStatus ? ` ("${tf.lastStatus}")` : ""}`
      : "";
    const lastRu = tf.lastScan
      ? `; последний скан ${tf.lastScan}${tf.lastLocation ? `, ${tf.lastLocation}` : ""}${tf.lastStatus ? ` («${tf.lastStatus}»)` : ""}`
      : "";
    const delayedEn = tf.delayed ? "; DELAYED in transit" : "";
    const delayedRu = tf.delayed ? "; задержка в пути" : "";
    let factEn: string;
    let factRu: string;
    if (!tf.firstCarrierScan) {
      factEn = "Live carrier API: label only; no carrier acceptance scan is recorded.";
      factRu = "API перевозчика: только этикетка, скан приёмки не найден";
    } else if (tf.delivered) {
      factEn = `Carrier tracking (${carrierEn}): DELIVERED ${tf.delivered}${tf.deliveryDetail ? ` (${tf.deliveryDetail})` : ""}; accepted ${tf.firstCarrierScan}${tf.transitHours !== null ? `; ~${tf.transitHours} h in transit` : ""}.`;
      factRu = `${carrierRu}: ДОСТАВЛЕНО ${tf.delivered}${tf.deliveryDetail ? ` (${tf.deliveryDetail})` : ""}; принят ${tf.firstCarrierScan}.`;
    } else {
      const routeEn = tf.route ? `; route: ${tf.route}` : "";
      const routeRu = tf.route ? `; маршрут: ${tf.route}` : "";
      factEn = `Carrier tracking (${carrierEn}): NOT delivered${tf.daysInTransit !== null ? ` — ${tf.daysInTransit} days in transit` : ""}${delayedEn}; accepted ${tf.firstCarrierScan}${last}${routeEn}.`;
      factRu = `${carrierRu}: НЕ доставлен${tf.daysInTransit !== null ? `, ${tf.daysInTransit} дн. в пути` : ""}${delayedRu}; принят ${tf.firstCarrierScan}${lastRu}${routeRu}.`;
    }
    items.push(item("M6", ok, factEn, factRu, m6tried));
  }

  // ── M7 product type (Veeqo tags / owner's manual class — never guessed) ──
  // The Frozen/Dry tag lives on the PRODUCT, not on the /orders?query= payload,
  // so we resolve each line's product id and read /products/:id. The old code
  // read `li.sellable.product.tags` straight off the orders-list response —
  // that field is NEVER populated there, so the set was always empty and the
  // hub reported "no Frozen/Dry tag" even when the tag WAS set in Veeqo (the
  // Brenda bug). Precedence matches the shipping card (resolve-class.ts): the
  // owner's manual SkuTemperatureClass → legacy ProductTypeOverride → Veeqo
  // product tag, matched case-insensitively (frozen / chilled / refrigerated
  // all count as the cold chain → "Frozen"). We never guess: no signal → null.
  const m7tried: SourceAttempt[] = [{ source: "теги Veeqo первой позиции", ok: Boolean(m.productType) }];
  let productType = m.productType;
  if (!productType && orderId) {
    try {
      const orders = await veeqoFetch(`/orders?query=${encodeURIComponent(orderId)}&page_size=5`);
      const list: VeeqoOrder[] = Array.isArray(orders) ? (orders as VeeqoOrder[]) : [];
      // Prefer the order whose number matches exactly; otherwise the first hit.
      const order = list.find((o) => String(o?.number || "") === orderId) || null;
      const lines: VeeqoLine[] = order?.line_items || [];
      const productIds = [
        ...new Set(
          lines
            .map((li) => li?.sellable?.product?.id ?? li?.sellable?.product_id ?? li?.sellable?.id)
            .filter((x): x is number => typeof x === "number")
        ),
      ];
      const skus = [
        ...new Set(
          lines.map((li) => String(li?.sellable?.sku_code ?? li?.sellable?.sku ?? "")).filter(Boolean)
        ),
      ];

      // Strictest class across all lines wins, so one frozen line classifies
      // the whole order as Frozen (FROZEN/CHILLED → "Frozen", DRY → "Dry").
      const RANK = { FROZEN: 3, CHILLED: 2, DRY: 1 } as const;
      const classes: Array<keyof typeof RANK> = [];
      const tagsSeen = new Set<string>();

      // 1. Owner's manual class (per SKU) — nothing reads a tag back over it.
      if (skus.length) {
        try {
          const manual = await prisma.skuTemperatureClass.findMany({
            where: { sku: { in: skus } },
            select: { class: true },
          });
          for (const r of manual) {
            const c = parseTempClass(r.class);
            if (c) classes.push(c);
          }
          if (manual.length) m7tried.push({ source: "ручной класс (SkuTemperatureClass)", ok: true });
        } catch {
          /* table missing / read error — fall through to legacy + tags */
        }
      }

      // 2. Legacy ProductTypeOverride, else the Veeqo product tag per product.
      for (const pid of productIds) {
        try {
          const override = await prisma.productTypeOverride.findUnique({ where: { productId: pid } });
          const legacy = parseTempClass(override?.type);
          if (legacy) {
            classes.push(legacy);
            continue;
          }
        } catch {
          /* ignore and try tags */
        }
        try {
          const product = (await getProduct(pid)) as { tags?: Array<string | { name?: string }> };
          for (const t of product?.tags || []) {
            const name = typeof t === "string" ? t : t?.name;
            if (!name) continue;
            tagsSeen.add(name);
            const c = parseTempClass(name);
            if (c) classes.push(c);
          }
        } catch (e) {
          m7tried.push({ source: `теги товара ${pid} (/products/:id)`, ok: false, note: errText(e) });
        }
      }

      const strictest = [...classes].sort((a, b) => RANK[b] - RANK[a])[0] || null;
      productType = strictest ? (strictest === "DRY" ? "Dry" : "Frozen") : null;
      if (productType) patch.productType = productType;
      m7tried.push({
        source: "теги товара Veeqo (/products/:id)",
        ok: Boolean(productType),
        note: productType
          ? undefined
          : tagsSeen.size
            ? `теги не содержат Frozen/Chilled/Dry (нашли: ${[...tagsSeen].join(", ")})`
            : "у товара нет тегов / заказ не найден в Veeqo",
      });
    } catch (e) {
      m7tried.push({ source: "теги Veeqo всех позиций", ok: false, note: errText(e) });
    }
  }
  items.push(item("M7", Boolean(productType), `Product type (Veeqo tag): ${productType}`, `тип ${productType}`, m7tried));

  // ── M8 what was already done ────────────────────────────────────────
  const m8tried: SourceAttempt[] = [];
  const done: string[] = [];
  let financesOk = false;
  if (orderId) {
    try {
      const fe = await getOrderFinancialEvents(orderId, storeId);
      financesOk = true;
      const refunds = fe?.RefundEventList || [];
      if (refunds.length) done.push(`${refunds.length} refund event(s)`);
      if (acceptedRefund && offerSentAt && fe) {
        if (postedRefundMatches(refunds, orderId, offerSentAt, acceptedRefund.amount)) {
          acceptedRefund.issuedBy = "amazon";
        } else if (!refunds.length) {
          // Feedback on another message, even a "similar cases" rule, cannot prove a payment here.
          const feedback = await prisma.csCard.findMany({
            where: { buyerMessageId: m.id, decision: { in: ["rework", "wrong"] }, ownerComment: { not: null } },
            orderBy: { version: "desc" }, select: { id: true, ownerComment: true },
          });
          const ownerCardId = ownerIssuanceSource(feedback, acceptedRefund.percent);
          if (ownerCardId) {
            acceptedRefund.issuedBy = "owner";
            acceptedRefund.ownerCardId = ownerCardId;
          }
        }
      }
      m8tried.push({ source: "SP-API Finances (возвраты)", ok: true });
    } catch (e) {
      m8tried.push({ source: "SP-API Finances (возвраты)", ok: false, note: errText(e) });
    }
    try {
      const claims = await prisma.atozzClaim.findMany({ where: { amazonOrderId: orderId } });
      for (const c of claims) done.push(`${c.claimType} claim (${c.claimReason || "reason n/a"})`);
      m8tried.push({ source: "A-to-Z / chargeback в базе", ok: true });
    } catch (e) {
      m8tried.push({ source: "A-to-Z / chargeback в базе", ok: false, note: errText(e) });
    }
    const ourReplies = thread.filter((t) => t.who === "us");
    if (ourReplies.length) done.push(`${ourReplies.length} earlier reply/replies from us`);
    m8tried.push({ source: "наши ответы по заказу", ok: true });
  }
  items.push(
    item(
      "M8",
      financesOk && m8tried.every(t => t.ok),
      `Already done on this order: ${done.length ? done.join("; ") : "nothing (no refunds, claims or replies)"}`,
      done.length ? `уже было: ${done.join("; ")}` : "возвратов, претензий и ответов не было",
      m8tried
    )
  );

  // ── Merge a finished VPS read-only lookup ───────────────────────────
  const vpsLookup = prev?.vpsLookup ?? null;
  const vr = (vpsLookup?.result || {}) as Record<string, unknown>;
  for (const it of items) {
    const v = vr[it.key];
    if (!["M5", "M6"].includes(it.key) && vpsLookup?.status === "DONE" && Date.now() - Date.parse(vpsLookup.at) < 2 * 3600_000 && !it.present && typeof v === "string" && v.trim()) {
      it.present = true;
      it.fact = `${it.key} (Seller Central): ${v.trim().slice(0, 400)}`;
      it.factRu = v.trim().slice(0, 200);
      it.tried.push({ source: "Seller Central через VPS", ok: true });
    } else if (!it.present && vpsLookup) {
      it.tried.push({ source: "Seller Central через VPS", ok: false, note: vpsLookup.status === "DONE" ? "не нашли" : vpsLookup.status });
    }
  }

  if (acceptedRefund && evidence.thread && m2ok) evidence.thread.acceptedRefund = acceptedRefund;
  const decision = decideFromFacts({ customerMessage: text, productType, orderTotal: patch.orderTotal ?? m.orderTotal, evidence, cancelRequest });
  return {
    snapshot: { collectedAt: new Date().toISOString(), items, vpsLookup, cancelRequest, evidence, decision },
    thread,
    patch,
  };
}
