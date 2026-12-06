/**
 * Structured summary of one buyer case for the owner's decision screen.
 *
 * The decision card used to print the hub's fact strings and the analyzer's
 * brief as they were written — one block of prose the owner did not read
 * (2026-11-29). This module turns the BuyerMessage row and its case-data
 * snapshot into the three things he used to paste as screenshots — the buyer's
 * message, the order, the delivery — plus the proposed decision split into
 * headline / reasons / what the reply leaves out.
 *
 * Pure: no DB, no clock except `now`, no model. Rules:
 *   • structured data first (snapshot → message row); prose is split only for
 *     the analyzer's brief, by its own markers, and a brief that does not
 *     follow them is returned whole (`structured: false`);
 *   • nothing is invented: an unknown value is null / "unknown", never a guess;
 *   • dates leave here as the hub stores them (calendar days, carrier-local
 *     scan stamps, ISO instants) — the screen formats them.
 */
import type { CaseDataSnapshot } from "./case-data-gate";
import type { ListingInquiry } from "./listing-inquiry";
import type { OrderLine } from "./decision-facts";
import { pacificDay, serviceClass, type ServiceClass } from "./service-promise";
import { instantWithOffset, lastMile, transitFacts, type TransitEvent } from "./transit";

export type Tri = "yes" | "no" | "unknown";
/** A promise that is still running: not delivered yet and not late yet. */
export type PromiseState = Tri | "pending";

export type TimelineKind = "label" | "first_scan" | "handoff" | "attempt" | "delay" | "out_for_delivery" | "delivered" | "latest";

export interface TimelineStep {
  kind: TimelineKind;
  /** Calendar day of the scan as the carrier reports it, YYYY-MM-DD. */
  date: string;
  /** "HH:MM" local to the scan; null when the carrier gave no time of day. */
  time: string | null;
  /** The scan's own timestamp with its UTC offset, when the carrier gives one. */
  instant: string | null;
  /** The carrier's wording, as is. */
  description: string;
  location: string | null;
}

export interface CardSummary {
  listingInquiry?: ListingInquiry | null;
  /** When the hub collected these facts (ISO). */
  collectedAt: string | null;
  buyer: {
    name: string | null;
    /** The message is an Amazon Customer Service relay, not the buyer's own words. */
    viaAmazonSupport: boolean;
    receivedAt: string | null;
    /** Earlier buyer messages in this thread; null = not known. */
    previousMessages: number | null;
    /** Official cancellation request (Amazon notice), if there is one. */
    cancelRequest: { requestedAt: string | null; beforeLabel: boolean | null } | null;
  };
  order: {
    orderId: string | null;
    store: string | null;
    /** Amazon's dates as calendar days, YYYY-MM-DD. */
    purchasedOn: string | null;
    shipBy: string | null;
    deliverBy: string | null;
    lines: OrderLine[];
    asin: string | null;
    total: number | null;
    productType: "Frozen" | "Dry" | null;
    /** The delivery speed the buyer chose at checkout. */
    requestedService: string | null;
  };
  delivery: {
    state: "delivered" | "in_transit" | "label_only" | "no_label" | "unknown";
    carrier: string | null;
    /** Purchased service, short form ("UPS Ground Saver"). */
    service: string | null;
    /** The service exactly as the label record names it. */
    serviceFull: string | null;
    serviceClass: ServiceClass;
    trackingNumber: string | null;
    buyShipping: Tri;
    /** ISO instant the label was bought. */
    labelPurchasedAt: string | null;
    /** "YYYY-MM-DD HH:MM", carrier-local. */
    firstCarrierScan: string | null;
    deliveredAt: string | null;
    lastScan: { at: string; description: string | null; location: string | null } | null;
    /** Hours between the first carrier scan and delivery; null unless both scans carry a time. */
    transitHours: number | null;
    /** Days with the carrier so far (or until delivery). */
    daysInTransit: number | null;
    /** Promised delivery day of the service we bought. */
    promisedServiceDate: string | null;
    /** The carrier's own estimate for a parcel still on its way. */
    carrierEstimate: string | null;
    /** First carrier scan on or before Ship by. */
    handedOverOnTime: Tri;
    /** First carrier scan on the day the rate was bought for. */
    handedOverAsPlanned: Tri;
    plannedShipDay: string | null;
    /** Against the purchased service's own promised date. */
    withinServicePromise: PromiseState;
    /** Against Amazon's Deliver by. */
    withinDeliverBy: PromiseState;
    handedToPostOffice: boolean;
    /** Key scans only, oldest first. */
    timeline: TimelineStep[];
    /** Every scan the carrier returned, oldest first (for the details section). */
    scans: Array<{ date: string; time: string | null; description: string; location: string | null }>;
    trackingSource: string | null;
    trackingCheckedAt: string | null;
  };
  decision: DecisionSplit & {
    /** clarify | no_refund | full_refund | replacement | redirect_amazon | investigate | none | reassure. */
    action: string | null;
    /** us | amazon | carrier | buyer | none. */
    whoPays: string | null;
    /** Rule identifier (DecisionPattern). */
    pattern: string | null;
    /** Problem type the analyzer assigned, in its own words. */
    problem: string | null;
  };
  /** Things the owner must see before approving. `note` = context, not a risk. */
  warnings: Array<{ tone: "danger" | "warn" | "note"; text: string }>;
  /** Why no reply is proposed: the facts the hub could not get. */
  missing: string[];
  details: {
    facts: DetailFact[];
    /** The facts the rule was chosen on, each known or said to be unknown. */
    ruleFacts: string[];
    /** Facts the hub has no source for. */
    unknown: string[];
  };
}

export interface DetailFact {
  label: string | null;
  value: string;
  sources: string[];
}

export interface DecisionSplit {
  /** False = the brief does not follow its markers; show `raw` whole. */
  structured: boolean;
  /** The decision in one line. */
  headline: string | null;
  /** Further sentences of the decision: usually what the owner has to do next. */
  next: string[];
  reasons: string[];
  /** What the reply deliberately does not say. */
  notSaid: string[];
  /** The rule in the hub's own words. */
  rule: string | null;
  /** An action word the brief opened its decision with ("clarify"), if any. */
  actionWord: string | null;
  raw: string;
}

/** The message fields the summary reads (a subset of the BuyerMessage row). */
export interface SummaryMessage {
  customerName?: string | null;
  customerMessage?: string | null;
  amazonOrderId?: string | null;
  storeName?: string | null;
  receivedAt?: Date | string | null;
  product?: string | null;
  asin?: string | null;
  productType?: string | null;
  quantity?: number | null;
  orderDate?: string | null;
  orderTotal?: number | null;
  carrier?: string | null;
  service?: string | null;
  trackingNumber?: string | null;
  trackingStatus?: string | null;
  trackingEvents?: string | null;
  promisedEdd?: string | null;
  requestedShippingService?: string | null;
  actualShippingService?: string | null;
  carrierEstimatedDelivery?: string | null;
  shippedOnTime?: boolean | null;
  action?: string | null;
  whoShouldPay?: string | null;
  problemTypeName?: string | null;
  caseDataJson?: string | null;
}

/** The card fields the summary reads (CsCard.cardJson). */
export interface SummaryPayload {
  revision?: { fromVersion: number };
  mainRefund?: boolean;
  alertRu?: string | null;
  dataRu?: string[] | null;
  missingRu?: string | null;
  decisionRu?: string | null;
  priority?: { amazonRelay?: boolean } | null;
}

// ── Small helpers ─────────────────────────────────────────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const calendarDay = (v: unknown): string | null => (typeof v === "string" && DAY_RE.test(v.trim().slice(0, 10)) ? v.trim().slice(0, 10) : null);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const tri = (v: boolean | null | undefined): Tri => (v === true ? "yes" : v === false ? "no" : "unknown");
const iso = (v: Date | string | null | undefined): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function parseSnapshot(json: string | null | undefined): CaseDataSnapshot | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as CaseDataSnapshot;
    return s && typeof s === "object" && Array.isArray(s.items) ? s : null;
  } catch {
    return null;
  }
}

function parseEvents(json: string | null | undefined): TransitEvent[] {
  if (!json) return [];
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? (list as TransitEvent[]) : [];
  } catch {
    return [];
  }
}

/** "UPS Ground Saver (Tender to UPS only)" → "UPS Ground Saver". Veeqo's hand-over hint is not part of the service name. */
export function shortService(service: string | null | undefined): string | null {
  const s = text(service);
  return s ? s.replace(/\s*\(Tender to [^)]*\)/i, "").replace(/®/g, "").trim() || s : null;
}

/** The carrier a service name states ("FedEx 2Day" → FedEx). Null when the name states none. */
export function carrierFromService(service: string | null | undefined): string | null {
  const m = /\b(UPS|FedEx|USPS|DHL|OnTrac|Amazon Shipping)\b/i.exec(service || "");
  if (!m) return null;
  const hit = m[1].toLowerCase();
  return hit === "ups" ? "UPS" : hit === "fedex" ? "FedEx" : hit === "usps" ? "USPS" : hit === "dhl" ? "DHL" : hit === "ontrac" ? "OnTrac" : "Amazon Shipping";
}

/** "1× Smucker's … (B0HDY9JWFB)" → { qty: 1, title: "Smucker's …" }. */
function lineFromProduct(product: string | null | undefined, quantity: number | null | undefined): OrderLine[] {
  const p = text(product);
  if (!p) return [];
  const m = /^(\d+)\s*[×x]\s*(.+)$/.exec(p);
  const title = (m ? m[2] : p).replace(/\s*\([A-Z0-9]{10}\)\s*$/, "").trim();
  return [{ qty: m ? Number(m[1]) : (quantity ?? null), title }];
}

// ── The analyzer's brief ──────────────────────────────────────────────

type Marker = "Факты" | "Решение" | "Чего не пишем" | "Правило";
const MARKER_RE = /^[ \t]*(Факты|Решение|Чего не пишем|Правило)[ \t]*:[ \t]*/gm;
const ACTION_WORD_RE = /^(clarify|reassure|none|investigate|no_refund|full_refund|replacement|redirect_amazon)\s*(?:[,:;]|[—–-])\s*/i;

/** Lines of a section: bullets ("- …", "• …") with their continuation lines; plain lines otherwise. */
function linesOf(body: string): string[] {
  const out: string[] = [];
  let bulleted = false;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const bullet = /^[-•–—]\s+(.*)$/.exec(line);
    if (bullet) {
      bulleted = true;
      out.push(bullet[1].trim());
    } else if (bulleted && out.length) {
      out[out.length - 1] = `${out[out.length - 1]} ${line}`;
    } else {
      out.push(line);
    }
  }
  return out.filter(Boolean);
}

/** Sentences of a short Russian paragraph. A full stop inside a number ($115.69) never splits. */
function sentences(paragraph: string): string[] {
  return paragraph
    .split(/(?<=[.!?])\s+(?=[A-ZА-ЯЁ«"(])/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The engine's rule identifiers, as the owner would say them. */
const PATTERN_WORDS: Record<string, string> = {
  OWNER_CASE_OFFER: "предложение по вашему комментарию",
  ACCEPTED_PARTIAL_REFUND: "покупатель принял предложенный возврат",
  MISSING_FACTS: "не хватает фактов",
  POLICY_CONFLICT: "конфликт правил",
  CANCEL_BEFORE_LABEL: "отмена до покупки этикетки",
  CANCEL_MESSAGE_HOLD: "просьба об отмене до отгрузки",
  CANCEL_MESSAGE_SHIPPED: "просьба об отмене после отгрузки",
  CANCEL_LABEL_HOLD: "этикетка куплена, посылка ещё не передана",
  MIXED_COMPLAINT_OWNER: "смешанная жалоба",
  CARRIER_DELAY_ATOZ: "задержка перевозчика, A-to-z",
  CARRIER_DELAY_OWNER: "задержка перевозчика, решение за вами",
  CARRIER_DAMAGE_ATOZ: "повреждение перевозчиком, A-to-z",
  CARRIER_DAMAGE_OWNER: "повреждение перевозчиком, решение за вами",
  CONDITION_PHOTOS_FIRST: "состояние товара: сначала фото",
  CONDITION_HOLD: "состояние товара: держим позицию",
  CONDITION_OWNER: "состояние товара: решение за вами",
  SLOW_SERVICE_OWNER: "медленный сервис доставки",
  ATOZ_BLOCKED_OWNER: "A-to-z недоступен",
  REPLACEMENT_NOT_RECEIVED_OWNER: "замена не получена",
  DELIVERED_NOT_RECEIVED: "доставлено, но не получено",
  PACK_SIZE_RULE: "размер упаковки",
  PACK_SIZE_PHOTO: "размер упаковки: фото",
  FOOD_CHANGE_OF_MIND: "передумал, продукт питания",
  BUYER_SATISFIED: "покупатель доволен",
  MATRIX_PATTERN: "строка матрицы",
};
const PATTERN_RE = new RegExp(`\\b(${Object.keys(PATTERN_WORDS).join("|")})\\b`, "g");

/**
 * A line of the brief as the owner reads it on the screen: rule identifiers
 * become words («случай „отмена до покупки этикетки“»), and a bare "Z" after a
 * time says UTC. The brief itself is kept untouched under "Details".
 */
export function plainWords(line: string): string {
  return line.replace(PATTERN_RE, (id) => `случай «${PATTERN_WORDS[id]}»`).replace(/\b(\d{1,2}:\d{2})Z\b/g, "$1 UTC");
}

/**
 * Split the brief ("Факты: … Решение: … Чего не пишем: … Правило: …") into its
 * parts. A brief without a "Решение:" line is not split at all — the screen
 * shows it whole rather than a guessed structure.
 */
export function splitDecision(brief: string | null | undefined): DecisionSplit {
  const raw = (brief || "").trim();
  const whole: DecisionSplit = { structured: false, headline: null, next: [], reasons: [], notSaid: [], rule: null, actionWord: null, raw };
  if (!raw) return whole;
  const hits = [...raw.matchAll(MARKER_RE)];
  const parts = new Map<Marker, string>();
  hits.forEach((hit, i) => {
    const name = hit[1] as Marker;
    const from = (hit.index ?? 0) + hit[0].length;
    const to = i + 1 < hits.length ? (hits[i + 1].index ?? raw.length) : raw.length;
    // A marker repeated lower in the text belongs to the first one's story.
    if (!parts.has(name)) parts.set(name, raw.slice(from, to).trim());
  });
  const decisionBody = parts.get("Решение");
  if (!decisionBody) return whole;

  const decisionLines = linesOf(decisionBody);
  const all = decisionLines.flatMap(sentences);
  let headline = all[0] || null;
  let actionWord: string | null = null;
  if (headline) {
    const m = ACTION_WORD_RE.exec(headline);
    const rest = m ? headline.slice(m[0].length).trim() : "";
    // Only when something readable is left: "clarify." alone stays as written.
    if (m && rest.length > 3) {
      actionWord = m[1].toLowerCase();
      headline = capitalize(rest);
    }
  }
  // "T10 «в пути» — …": the matrix row number is a rule identifier, kept in `raw` and in the rule line.
  if (headline) {
    const rest = headline.replace(/^T\d{1,2}[\s:—–-]+(?=\S)/u, "");
    if (rest !== headline && rest.length > 3) headline = rest;
    headline = capitalize(headline);
  }
  const preamble = hits.length && (hits[0].index ?? 0) > 0 ? raw.slice(0, hits[0].index).trim() : "";
  return {
    structured: true,
    headline: headline ? plainWords(headline) : headline,
    next: all.slice(1).map(plainWords),
    reasons: [...(preamble ? linesOf(preamble) : []), ...linesOf(parts.get("Факты") || "")].map(plainWords),
    notSaid: linesOf(parts.get("Чего не пишем") || "").map(plainWords),
    rule: parts.get("Правило")?.replace(/\s*\n\s*/g, " ").trim() || null,
    actionWord,
    raw,
  };
}

// ── Facts for the details section ─────────────────────────────────────

const DETAIL_LABEL: Record<string, string> = {
  M1: "Buyer's text",
  M2: "Thread",
  M3: "Order",
  M4: "Amazon dates",
  M5: "Shipment",
  M6: "Tracking",
  M7: "Product type",
  M8: "Already done",
};

/** "… [источник: A; B; 2026-11-29T22:05:02.922Z]" → value + sources. A line without the tail is returned as is. */
export function splitFactLine(line: string): DetailFact {
  const m = /^([\s\S]*?)\s*\[источник:\s*([^\]]*)\]\s*$/.exec(line.trim());
  if (!m) return { label: null, value: line.trim(), sources: [] };
  const sources = m[2]
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s && !/^\d{4}-\d{2}-\d{2}T/.test(s));
  return { label: null, value: m[1].trim(), sources };
}

function detailFacts(snap: CaseDataSnapshot | null, payload: SummaryPayload | null): DetailFact[] {
  if (snap?.items?.length) {
    const facts: DetailFact[] = snap.items
      .filter((i) => i.present && i.factRu && i.key !== "M1")
      .map((i) => ({ label: DETAIL_LABEL[i.key] || i.key, value: i.factRu, sources: i.tried.filter((t) => t.ok).map((t) => t.source) }));
    const listing = snap.listingInquiry;
    if (listing?.asin) facts.push({ label: "Товар в обращении", value: listing.asin, sources: ["Уведомление Amazon"] });
    if (listing?.quotedShippingUsd != null) facts.push({ label: "Сумма со слов покупателя", value: `$${listing.quotedShippingUsd.toFixed(2)}`, sources: ["Сообщение покупателя"] });
    if (listing?.offer?.shippingUsd != null) facts.push({ label: "Доставка в предложении магазина", value: `$${listing.offer.shippingUsd.toFixed(2)}`, sources: ["Amazon Product Pricing"] });
    return facts;
  }
  return (payload?.dataRu || []).filter((l) => typeof l === "string" && l.trim()).map(splitFactLine);
}

// ── Timeline ──────────────────────────────────────────────────────────

const LABEL_ONLY_RE = /label created|created a label|has not received|label has been created|shipment information sent|awaiting item|pre-shipment|shipping label created/i;
const HANDOFF_RE = /post office|postal service|\busps\b/i;
const ATTEMPT_RE = /attempted delivery|delivery attempt|attempt(?:ed)? to deliver|unable to deliver|could not (?:be )?deliver|notice (?:was )?left|not available|business (?:was |is )?closed|no access to delivery location/i;
const DELAY_RE = /delay|exception|rescheduled|return to sender|undeliverable|held/i;
const OUT_RE = /out for delivery|on (?:fedex |ups )?vehicle for delivery/i;

/** The same "date time" label transit.ts gives a scan — the key its facts are matched by. */
const stamp = (e: TransitEvent) => [e.date, e.time].filter(Boolean).join(" ");
/** Ordering only: the scan's own instant when it has one, else its local date and time. */
const order = (e: TransitEvent): number => {
  const instant = instantWithOffset(e.instant);
  if (instant) return Date.parse(instant);
  const t = Date.parse(`${e.date}T${(e.time || "12:00").slice(0, 5)}:00Z`);
  return Number.isNaN(t) ? 0 : t;
};
const byTime = (events: TransitEvent[]) => events.filter((e) => calendarDay(e.date)).sort((a, b) => order(a) - order(b));

function buildTimeline(events: TransitEvent[], first: string | null, delivered: string | null): TimelineStep[] {
  const sorted = byTime([...events]);
  const steps: TimelineStep[] = [];
  const seen = new Set<TransitEvent>();
  const add = (e: TransitEvent, kind: TimelineKind) => {
    if (seen.has(e)) return;
    seen.add(e);
    steps.push({
      kind,
      date: calendarDay(e.date) as string,
      time: /^\d{2}:\d{2}/.test(e.time || "") ? (e.time as string).slice(0, 5) : null,
      instant: instantWithOffset(e.instant),
      description: (e.description || "").trim(),
      location: text(e.location),
    });
  };
  sorted.forEach((e, i) => {
    const d = e.description || "";
    const at = stamp(e);
    const status = (e.status || "").toUpperCase();
    if (delivered && at === delivered && (status === "D" || /deliver|picked up|collected/i.test(d))) add(e, "delivered");
    else if (status === "M" || LABEL_ONLY_RE.test(d)) {
      // One "label created" line is enough: keep the first.
      if (!steps.some((s) => s.kind === "label")) add(e, "label");
    } else if (first && at === first && !steps.some((s) => s.kind === "first_scan")) add(e, "first_scan");
    else if (ATTEMPT_RE.test(d)) add(e, "attempt");
    else if (HANDOFF_RE.test(d)) add(e, "handoff");
    else if (OUT_RE.test(d)) add(e, "out_for_delivery");
    else if (DELAY_RE.test(d)) add(e, "delay");
    else if (!delivered && i === sorted.length - 1) add(e, "latest");
  });
  return steps;
}

// ── The summary ───────────────────────────────────────────────────────

const AMAZON_RELAY_RE = /This is Amazon.s Customer Service|Amazon.s Customer Service team|on behalf of (?:the|a|our) (?:customer|buyer)/i;
/** A note that only repeats what the delivery block already shows. */
const CONTEXT_NOTE_RE = /передана почте USPS|забрал получатель в пункте выдачи|ответ называет скан доставки/i;
const HANDOFF_NOTE_RE = /передана почте USPS/i;

export function buildCardSummary(
  message: SummaryMessage,
  opts: { buyerName?: string | null; payload?: SummaryPayload | null; now?: Date } = {},
): CardSummary {
  const now = opts.now ?? new Date();
  const payload = opts.payload ?? null;
  const snap = parseSnapshot(message.caseDataJson);
  const ev = snap?.evidence;
  const plan = snap?.decision;
  const assessed = plan?.delivery ?? null;
  const label = ev?.purchasedLabel ?? null;

  // Scans: the snapshot the decision was made on, else the stored tracking.
  const events = ev?.tracking?.events?.length ? ev.tracking.events : parseEvents(message.trackingEvents);
  const tf = transitFacts(events, now);
  const mile = events.length ? lastMile(events) : null;

  const serviceFull = text(assessed?.service) || text(label?.service) || text(message.actualShippingService) || text(message.service);
  const rowCarrier = text(message.carrier);
  const carrier = text(label?.carrier) || carrierFromService(serviceFull) || (rowCarrier && !/buy shipping/i.test(rowCarrier) ? rowCarrier : null);
  const labelState = ev?.label?.state ?? null;
  const trackingNumber = text(message.trackingNumber);

  const state: CardSummary["delivery"]["state"] = tf.delivered
    ? "delivered"
    : tf.firstCarrierScan
      ? "in_transit"
      : labelState === "absent"
        ? "no_label"
        : labelState === "purchased" || trackingNumber
          ? "label_only"
          : "unknown";

  const shipBy = calendarDay(ev?.dates?.shipBy) || calendarDay(assessed?.shipBy);
  const deliverBy = calendarDay(ev?.dates?.deliverBy) || calendarDay(assessed?.deliverBy) || calendarDay(message.promisedEdd);
  const promisedServiceDate = calendarDay(assessed?.promisedServiceDate) || calendarDay(label?.promisedDate);

  // Late / on time: the engine's own assessment when there is one; otherwise
  // only what two known calendar days prove.
  const reachedDay = tf.delivered ? tf.delivered.slice(0, 10) : null;
  const against = (late: boolean | null | undefined, promised: string | null): PromiseState => {
    if (assessed) {
      if (late === null || late === undefined) return "unknown";
      return late ? "no" : tf.delivered ? "yes" : "pending";
    }
    if (!promised) return "unknown";
    if (reachedDay) return reachedDay <= promised ? "yes" : "no";
    // Not delivered: late once today (Pacific, Amazon's clock) is past the day.
    const today = pacificDay(now);
    return today ? (today > promised ? "no" : "pending") : "unknown";
  };

  const planEstimate = plan?.carrierEstimate?.date ?? null;
  const carrierEstimate = tf.delivered ? null : calendarDay(planEstimate) || calendarDay(ev?.carrierEstimate) || calendarDay(message.carrierEstimatedDelivery);

  const lines = ev?.orderLines?.length ? ev.orderLines.filter((l) => text(l.title)) : lineFromProduct(message.product, message.quantity);
  const productType = message.productType === "Frozen" || message.productType === "Dry" ? message.productType : null;

  const split = splitDecision(payload?.decisionRu);
  const warnings: CardSummary["warnings"] = [];
  if (text(payload?.alertRu)) warnings.push({ tone: "danger", text: (payload?.alertRu as string).trim() });
  const timeline = buildTimeline(events, tf.firstCarrierScan, tf.delivered);
  const handoffShown = timeline.some((t) => t.kind === "handoff");
  for (const note of plan?.notesRu || []) {
    if (!text(note)) continue;
    // The timeline already shows the hand-off to the post office.
    if (handoffShown && HANDOFF_NOTE_RE.test(note)) continue;
    warnings.push({ tone: CONTEXT_NOTE_RE.test(note) ? "note" : "warn", text: note.trim() });
  }

  // The brief often repeats an owner note word for word; the callout keeps it.
  const same = (a: string, b: string) => a.replace(/[\s.]+$/u, "").trim().toLowerCase() === b.replace(/[\s.]+$/u, "").trim().toLowerCase();
  const reasons = split.reasons.filter((r) => !warnings.some((w) => same(r, w.text)));

  const cancel = snap?.cancelRequest ?? null;

  return {
    collectedAt: iso(snap?.collectedAt),
    listingInquiry: snap?.listingInquiry ?? null,
    buyer: {
      name: text(opts.buyerName) || text(message.customerName),
      viaAmazonSupport: Boolean(plan?.priority?.amazonRelay ?? payload?.priority?.amazonRelay ?? AMAZON_RELAY_RE.test(message.customerMessage || "")),
      receivedAt: iso(ev?.receivedAt) || iso(message.receivedAt),
      previousMessages: typeof ev?.previousBuyerMessages === "number" ? ev.previousBuyerMessages : null,
      cancelRequest: cancel ? { requestedAt: iso(cancel.requestedAt), beforeLabel: typeof cancel.beforeShipment === "boolean" ? cancel.beforeShipment : null } : null,
    },
    order: {
      orderId: text(message.amazonOrderId),
      store: text(message.storeName),
      purchasedOn: calendarDay(ev?.dates?.purchased) || calendarDay(message.orderDate),
      shipBy,
      deliverBy,
      lines,
      asin: text(message.asin),
      total: typeof message.orderTotal === "number" && Number.isFinite(message.orderTotal) ? message.orderTotal : null,
      productType,
      requestedService: text(message.requestedShippingService),
    },
    delivery: {
      state,
      carrier,
      service: shortService(serviceFull),
      serviceFull,
      serviceClass: assessed?.serviceClass ?? serviceClass(serviceFull),
      trackingNumber,
      buyShipping: tri(assessed ? assessed.buyShipping : (label?.buyShipping ?? null)),
      labelPurchasedAt: labelState === "purchased" ? iso(ev?.label?.at) : null,
      firstCarrierScan: tf.firstCarrierScan,
      deliveredAt: tf.delivered,
      lastScan: tf.lastScan ? { at: tf.lastScan, description: tf.lastStatus, location: tf.lastLocation } : null,
      transitHours: tf.transitHours,
      daysInTransit: tf.daysInTransit,
      promisedServiceDate,
      carrierEstimate,
      handedOverOnTime: tri(assessed ? assessed.shippedOnTime : (message.shippedOnTime ?? null)),
      handedOverAsPlanned: tri(assessed?.handedOverAsPlanned),
      plannedShipDay: calendarDay(label?.plannedShipDay),
      withinServicePromise: against(assessed?.lateVsService, promisedServiceDate),
      withinDeliverBy: against(assessed?.lateVsDeliverBy, deliverBy),
      handedToPostOffice: Boolean(plan?.lastMile?.handedToUsps ?? mile?.handedToUsps),
      timeline,
      scans: byTime([...events]).map((e) => ({ date: calendarDay(e.date) as string, time: /^\d{2}:\d{2}/.test(e.time || "") ? (e.time as string).slice(0, 5) : null, description: (e.description || "").trim(), location: text(e.location) })),
      trackingSource: text(ev?.tracking?.source),
      trackingCheckedAt: iso(ev?.tracking?.checkedAt),
    },
    decision: {
      ...split,
      reasons,
      action: payload?.revision && payload.mainRefund ? "partial_refund" : text(plan?.action) || text(message.action) || split.actionWord,
      whoPays: text(message.whoShouldPay),
      pattern: payload?.revision && payload.mainRefund ? "OWNER_CASE_OFFER" : text(plan?.pattern),
      problem: text(message.problemTypeName),
    },
    warnings,
    missing: (payload?.missingRu || "")
      .split("\n")
      .map((l) => l.replace(/^[•\-–]\s*/, "").trim())
      .filter(Boolean),
    details: {
      facts: detailFacts(snap, payload),
      ruleFacts: (plan?.factsRu || []).filter((f) => text(f)),
      unknown: [...(assessed?.missingRu || []), ...(plan?.unknownRu || [])].filter((f) => text(f)),
    },
  };
}
