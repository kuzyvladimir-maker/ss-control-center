/**
 * Delivery-promise facts for the carrier-delay rule — pure, no DB.
 *
 * Owner ruling E1 (2026-11-29): a carrier delay is delivery LATER THAN THE
 * PROMISED DATE OF THE SHIPPING SERVICE WE PAID FOR. When that promise is
 * broken, and we handed the parcel over on time on an Amazon-bought label, the
 * buyer is sent to Amazon's A-to-z Guarantee; we neither refund nor replace.
 * The old "more than 3 days in transit" test is gone.
 *
 * Evidence, best first:
 *   1. the Shipping Labels record of the label we bought (ShippingPlanItem,
 *      status "bought"): `edd` is the delivery date the purchased rate promised
 *      (Veeqo `delivery_promise_date`), `carrierId` says whether the label came
 *      from Amazon Buy Shipping. Verified read-only on 2026-11-29: all 561
 *      labels bought in the previous 30 days carry both.
 *   2. nothing else. A date is NEVER derived from the service name or the
 *      transit time — when the record is missing the assessment says so and the
 *      card repeats it.
 *
 * Amazon's own deadline (Deliver by) stays a second, independent test: a
 * delivery after it is late whatever the service promised (owner, f0184).
 */

/**
 * Amazon gives Ship by / Deliver by as the last second of the day in Pacific
 * time, expressed in UTC ("2026-12-08T07:59:59Z" is 7 December). Cutting the
 * string at ten characters reads it one day late — verified against the
 * Shipping Labels module's own dates on 2026-11-29.
 */
export function pacificDay(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** What we know about the label we bought (Shipping Labels record). */
export interface PurchasedLabelFact {
  service: string | null;
  carrier: string | null;
  /** YYYY-MM-DD the purchased rate promised; null when the record has none. */
  promisedDate: string | null;
  /** true = Amazon Buy Shipping; false = bought elsewhere; null = not known. */
  buyShipping: boolean | null;
  /**
   * The day the rate was bought FOR (planned hand-over). The promise holds
   * only if the carrier got the parcel that day: a label bought for the 25th
   * and handed over on the 30th makes a "late" delivery our own doing, not the
   * carrier's (playbook f0075–0085, accepted by the owner).
   */
  plannedShipDay?: string | null;
  /** Where the fact came from, for the card. */
  source: string;
}

/** Veeqo's carrier id for a label bought through Amazon Buy Shipping. */
export const AMAZON_BUY_SHIPPING_CARRIER_ID = "amazon_shipping_v2";

export interface LabelRecordRow {
  trackingNumber: string | null;
  service: string | null;
  carrier: string | null;
  carrierId: string | null;
  edd: string | null;
  physicalShipDate?: string | null;
  labelDate?: string | null;
}

/**
 * Pick the label record that belongs to THIS shipment. With a tracking number
 * only an exact match counts; without one a single record is accepted and
 * several are ambiguous (null) — a promise date is never borrowed from another
 * parcel of the same order.
 */
export function labelFactFromRecords(rows: LabelRecordRow[], tracking: string | null | undefined): PurchasedLabelFact | null {
  const norm = (s: string | null | undefined) => (s || "").replace(/\s+/g, "").toUpperCase();
  const want = norm(tracking);
  const row = want ? rows.find((r) => norm(r.trackingNumber) === want) : rows.length === 1 ? rows[0] : undefined;
  if (!row) return null;
  const isoDay = (v: string | null | undefined) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  const edd = isoDay(row.edd);
  return {
    plannedShipDay: isoDay(row.physicalShipDate) || isoDay(row.labelDate),
    service: row.service?.trim() || null,
    carrier: row.carrier?.trim() || null,
    promisedDate: edd,
    buyShipping: row.carrierId ? row.carrierId === AMAZON_BUY_SHIPPING_CARRIER_ID : null,
    source: "Shipping Labels: запись о купленной этикетке",
  };
}

/**
 * Speed class of a shipping service BY ITS NAME — used only to flag a frozen
 * order that went out on a non-expedited service (addendum edit 3; the owner's
 * default for frozen is two-day, chat message 193). It decides nothing by
 * itself: the slow-service branch is selected from transit hours against the
 * packaging's hold time. A name the lists do not know is "unknown", never a
 * guess.
 */
export type ServiceClass = "expedited" | "non_expedited" | "unknown";

const THREE_DAY_NAMES_RE = /express saver|3\s*-?\s*day|three[- ]day/i;
const EXPEDITED_NAMES_RE = /next\s*-?\s*day|overnight|2nd\s*-?\s*day|second\s*-?\s*day|2\s*-?\s*day|two[- ]day|same\s*-?\s*day|priority mail express|\bexpress\b/i;
const NON_EXPEDITED_NAMES_RE = /ground|saver|sure\s?post|smart\s?post|economy|parcel select|home delivery|media mail|\bstandard\b/i;

export function serviceClass(service: string | null | undefined): ServiceClass {
  const s = (service || "").replace(/[®™]/g, "").trim();
  if (!s) return "unknown";
  if (THREE_DAY_NAMES_RE.test(s)) return "non_expedited";
  if (EXPEDITED_NAMES_RE.test(s)) return "expedited";
  if (NON_EXPEDITED_NAMES_RE.test(s)) return "non_expedited";
  return "unknown";
}

/** Calendar days between two YYYY-MM-DD days; null when either is missing. */
export function calendarDaysBetween(from: string | null | undefined, to: string | null | undefined): number | null {
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}/.test(from) || !/^\d{4}-\d{2}-\d{2}/.test(to)) return null;
  const a = Date.parse(`${from.slice(0, 10)}T12:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(a) || Number.isNaN(b) ? null : Math.round((b - a) / 86_400_000);
}

export interface DeliveryAssessmentInput {
  /** "YYYY-MM-DD HH:MM" of the first real carrier scan, or null. */
  firstCarrierScan: string | null;
  /**
   * The first scan's original timestamp WITH its UTC offset, when the carrier
   * gives one (FedEx). With it the Ship by test is exact; without it the scan
   * is known only as a local calendar day.
   */
  firstCarrierScanInstant?: string | null;
  /** "YYYY-MM-DD HH:MM" of the delivery scan, or null. */
  delivered: string | null;
  /** Amazon deadlines as Pacific calendar days. */
  shipBy: string | null;
  deliverBy: string | null;
  label: PurchasedLabelFact | null;
  /** Today as a Pacific calendar day (the Amazon window closes on that clock). */
  today: string;
}

export interface DeliveryAssessment {
  service: string | null;
  promisedServiceDate: string | null;
  deliverBy: string | null;
  shipBy: string | null;
  /** Past the purchased service's promised date. null = the date is not known. */
  lateVsService: boolean | null;
  /** Past Amazon's Deliver by. null = the date is not known. */
  lateVsDeliverBy: boolean | null;
  /** First carrier scan on or before Ship by. null = not provable. */
  shippedOnTime: boolean | null;
  /** First carrier scan on the day the rate was bought for. null = not provable. */
  handedOverAsPlanned: boolean | null;
  buyShipping: boolean | null;
  delivered: boolean;
  /** Speed class of the purchased service by its name (flag only). */
  serviceClass?: ServiceClass;
  /** Days the purchased rate promised: promised date − the day it was bought for. */
  promisedTransitDays?: number | null;
  /**
   * Could the service we bought meet Amazon's Deliver by at all? false = its
   * own promised date was later than Deliver by, so a delivery after Deliver
   * by is our choice of service, not a carrier delay (owner, chat message 72:
   * "although we bought a service that should have fit that date").
   */
  serviceFitsWindow?: boolean | null;
  /** Facts the rule needs and the hub does not have — shown on the card. */
  missingRu: string[];
  /** One Russian line for the card, one English line for the writer. */
  factRu: string;
  factEn: string;
}

const day = (stamp: string | null) => (stamp ? stamp.slice(0, 10) : null);
const ru = (iso: string | null) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}` : "нет данных");

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/i;
const withOffset = (v: string | null | undefined) => (v && OFFSET_RE.test(v.trim()) && Number.isFinite(Date.parse(v.trim())) ? v.trim() : null);

/**
 * Did the carrier have the parcel by Ship by? Ship by ends at midnight
 * Pacific.
 *   • The scan carries its UTC offset (`instant`) → the answer is exact: the
 *     scan's own moment is turned into a Pacific calendar day and compared.
 *     A FedEx scan on 5 Aug 01:30 Eastern is 4 Aug 22:30 Pacific — on time for
 *     Ship by 4 Aug; the same day at 17:48 Eastern is late.
 *   • The scan is local with no offset (UPS, USPS) → a scan dated the next
 *     calendar day may still be inside the deadline. That one day stays
 *     unproven instead of being called either way.
 */
export function handedOverOnTime(firstCarrierScan: string | null, shipBy: string | null, instant?: string | null): boolean | null {
  if (!shipBy) return null;
  const exact = withOffset(instant);
  if (exact) {
    const pacific = pacificDay(new Date(exact));
    return pacific ? pacific <= shipBy : null;
  }
  const scan = day(firstCarrierScan);
  if (!scan) return null;
  if (scan <= shipBy) return true;
  if (scan > addDays(shipBy, 1)) return false;
  return null;
}

/**
 * Did the carrier get the parcel on the day the rate was bought for? That day
 * is a calendar day of our own plan with no stated time zone, so the exact
 * timestamp can only settle it one way: on or before the planned day by the
 * scan's own local date → yes; after it even by the Pacific clock → no; the
 * hours in between stay unproven.
 */
export function handedOverOnPlannedDay(firstCarrierScan: string | null, plannedShipDay: string | null, instant?: string | null): boolean | null {
  if (!plannedShipDay) return null;
  const exact = withOffset(instant);
  if (!exact) return handedOverOnTime(firstCarrierScan, plannedShipDay);
  if (exact.slice(0, 10) <= plannedShipDay) return true;
  const pacific = pacificDay(new Date(exact));
  return pacific && pacific > plannedShipDay ? false : null;
}

export function assessDelivery(i: DeliveryAssessmentInput): DeliveryAssessment {
  const promised = i.label?.promisedDate ?? null;
  const reached = day(i.delivered);
  const compare = reached || i.today;
  const lateVsService = promised ? compare > promised : null;
  const lateVsDeliverBy = i.deliverBy ? compare > i.deliverBy : null;
  const shippedOnTime = handedOverOnTime(i.firstCarrierScan, i.shipBy, i.firstCarrierScanInstant);
  const plannedShipDay = i.label?.plannedShipDay ?? null;
  const handedOverAsPlanned = handedOverOnPlannedDay(i.firstCarrierScan, plannedShipDay, i.firstCarrierScanInstant);
  const buyShipping = i.label?.buyShipping ?? null;
  const service = i.label?.service ?? null;
  const speed = serviceClass(service);
  const promisedTransitDays = calendarDaysBetween(plannedShipDay, promised);
  const serviceFitsWindow = promised && i.deliverBy ? promised <= i.deliverBy : null;

  const missingRu: string[] = [];
  if (!i.label) missingRu.push("обещанная дата доставки купленного сервиса — запись о покупке этикетки в Shipping Labels не найдена (дату не выдумываем)");
  else if (!promised) missingRu.push("обещанная дата доставки купленного сервиса — в записи об этикетке её нет (дату не выдумываем)");
  if (buyShipping === null) missingRu.push("куплена ли этикетка через Amazon Buy Shipping — не подтверждено");
  if (i.firstCarrierScan && shippedOnTime === null)
    missingRu.push(i.shipBy ? "передали ли перевозчику в срок — первый скан на границе суток с Ship by, не доказано" : "передали ли перевозчику в срок — нет даты Ship by");
  if (promised && i.firstCarrierScan && handedOverAsPlanned === null)
    missingRu.push(plannedShipDay ? "передали ли перевозчику в день, на который куплен тариф — скан на границе суток, не доказано" : "на какой день отгрузки куплен тариф — в записи об этикетке нет даты");

  const state = reached ? `доставлено ${ru(reached)}` : `не доставлено на ${ru(i.today)}`;
  const vsService = lateVsService === null ? "сравнить не с чем" : lateVsService ? "ПОЗЖЕ обещанного" : "в срок";
  const vsWindow = lateVsDeliverBy === null ? "нет данных" : lateVsDeliverBy ? "ПОЗЖЕ срока" : "в срок";
  const factRu =
    `Купленный сервис: ${service || "нет данных"}; обещанная дата сервиса ${promised ? ru(promised) : "НЕИЗВЕСТНА"} (${vsService}); ` +
    `Deliver by ${ru(i.deliverBy)} (${vsWindow}); ${state}; ` +
    `передано перевозчику в срок: ${shippedOnTime === null ? "не доказано" : shippedOnTime ? "да" : "НЕТ"}` +
    `${plannedShipDay ? ` (тариф куплен на ${ru(plannedShipDay)}: ${handedOverAsPlanned === null ? "не доказано" : handedOverAsPlanned ? "передано в этот день" : "передано ПОЗЖЕ"})` : ""}; ` +
    `Amazon Buy Shipping: ${buyShipping === null ? "не подтверждено" : buyShipping ? "да" : "НЕТ"}`;
  const factEn =
    `Purchased service: ${service || "unknown"}; promised delivery date of that service: ${promised || "NOT AVAILABLE — do not state or imply one"}` +
    `${lateVsService === null ? "" : lateVsService ? " (BREACHED)" : " (met)"}; ` +
    `Amazon Deliver by: ${i.deliverBy || "unknown"}${lateVsDeliverBy === null ? "" : lateVsDeliverBy ? " (BREACHED)" : " (met)"}; ` +
    `${reached ? `delivered ${reached}` : `not delivered as of ${i.today}`}; ` +
    `handed to the carrier by Ship by (${i.shipBy || "unknown"}): ${shippedOnTime === null ? "not proven" : shippedOnTime ? "yes" : "NO"}; ` +
    `handed over on the day the rate was bought for (${plannedShipDay || "unknown"}): ${handedOverAsPlanned === null ? "not proven" : handedOverAsPlanned ? "yes" : "NO"}; ` +
    `label bought through Amazon Buy Shipping: ${buyShipping === null ? "not confirmed" : buyShipping ? "yes" : "NO"}.`;

  return {
    service,
    promisedServiceDate: promised,
    deliverBy: i.deliverBy,
    shipBy: i.shipBy,
    lateVsService,
    lateVsDeliverBy,
    shippedOnTime,
    handedOverAsPlanned,
    buyShipping,
    delivered: Boolean(reached),
    serviceClass: speed,
    promisedTransitDays,
    serviceFitsWindow,
    missingRu,
    factRu,
    factEn,
  };
}

/**
 * "Shipped on time" is a COMPUTED fact (addendum edit 4, case N2): true only
 * when the carrier's first scan is on or before Ship by. False or unknown →
 * no buyer text may say it. Case N2 sent "We shipped your order on time" for a
 * parcel the carrier picked up 2.5 days after Ship by.
 */
export function onTimeClaimAllowed(d: Pick<DeliveryAssessment, "shippedOnTime"> | null | undefined): boolean {
  return d?.shippedOnTime === true;
}

/** "…on time using Amazon Buy Shipping" additionally needs the confirmed Buy Shipping label. */
export function buyShippingClaimAllowed(d: Pick<DeliveryAssessment, "shippedOnTime" | "buyShipping"> | null | undefined): boolean {
  return d?.shippedOnTime === true && d?.buyShipping === true;
}
