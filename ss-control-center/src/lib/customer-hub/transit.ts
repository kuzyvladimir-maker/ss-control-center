/**
 * Transit facts from carrier tracking events — pure.
 *
 * In seven months of owner-approved ChatGPT answers (see
 * docs/wiki/customer-hub-owner-playbook.md) the strongest single argument
 * was transit time in hours: "picked up Tuesday 14:06, delivered Thursday
 * 15:34, about 49 hours". The analyzer prompt only had ship/delivery dates,
 * so it could not say this. These helpers derive it from the events.
 *
 * Event times are local to each scan location, so the hour count is an
 * approximation (± a couple of hours across time zones) — the prompt says
 * "approximately".
 */

export interface TransitEvent {
  date?: string | null;
  time?: string | null;
  description?: string | null;
  status?: string | null;
  location?: string | null;
  /**
   * The carrier's ORIGINAL timestamp with its UTC offset
   * ("2026-08-05T01:30:00-04:00"), when the carrier gives one (FedEx). `date`
   * and `time` stay local to the scan; this is the only field that can be
   * compared with a deadline in another time zone.
   */
  instant?: string | null;
}

export interface TransitFacts {
  /** First scan where the carrier actually had the package. */
  firstCarrierScan: string | null;
  delivered: string | null;
  /**
   * Hours between the first carrier scan and the delivery scan, rounded for
   * display. Null unless BOTH scans carry a time of day: a missing time is
   * never replaced by a guessed one (a noon substitute once turned an unknown
   * trip into "51 hours" and flipped the decision).
   */
  transitHours: number | null;
  /** The same figure before rounding — the one every threshold is compared with. */
  transitHoursExact: number | null;
  /** The first carrier scan's original timestamp with its UTC offset, when the carrier gave one. */
  firstCarrierScanInstant: string | null;
  /** Delivered-event wording worth quoting ("Left at front door", "Received by …"). */
  deliveryDetail: string | null;
  /** Most recent scan (any event), "YYYY-MM-DD HH:MM" — the latest known position. */
  lastScan: string | null;
  /** Location of the most recent scan ("Flint, MI"). */
  lastLocation: string | null;
  /** Wording of the most recent scan ("Arrived at a carrier facility", "Package delayed in transit"). */
  lastStatus: string | null;
  /** Carrier flagged the package delayed somewhere in its history. */
  delayed: boolean;
  /** Distinct scan locations in order ("Portland, OR → Indianapolis, IN → Flint, MI") — shows looping. */
  route: string | null;
  /** Number of carrier scans (movement events), to spot a package bouncing around. */
  scanCount: number;
  /**
   * Days the carrier has held the package: first scan → delivery, or first
   * scan → `now` when still undelivered (so "12 days and counting" is a fact,
   * not a guess). Null without a carrier scan.
   */
  daysInTransit: number | null;
}

const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** A timestamp string that carries its own UTC offset, or null. */
export function instantWithOffset(value: string | null | undefined): string | null {
  const s = (value || "").trim();
  return s && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && OFFSET_RE.test(s) && Number.isFinite(Date.parse(s)) ? s : null;
}

/**
 * ORDERING key only. An event without a time of day is placed at noon of its
 * day so the list can be sorted; that noon is never used as a fact.
 */
function at(e: TransitEvent): number | null {
  const instant = instantWithOffset(e.instant);
  if (instant) return Date.parse(instant);
  if (!e.date) return null;
  const t = Date.parse(`${e.date}T${(e.time || "12:00").slice(0, 5)}:00Z`);
  return Number.isNaN(t) ? null : t;
}

/** The moment of a scan as a FACT: null when the scan has no time of day. */
function moment(e: TransitEvent): { t: number; kind: "instant" | "local" } | null {
  const instant = instantWithOffset(e.instant);
  if (instant) return { t: Date.parse(instant), kind: "instant" };
  if (!e.date || !e.time || !/^\d{2}:\d{2}/.test(e.time)) return null;
  const t = Date.parse(`${e.date}T${e.time.slice(0, 5)}:00Z`);
  return Number.isNaN(t) ? null : { t, kind: "local" };
}

const LABEL_ONLY_RE =
  /label created|created a label|has not received|label has been created|shipment information sent|awaiting item|pre-shipment|shipping label created/i;

function isCarrierScan(e: TransitEvent): boolean {
  if ((e.status || "").toUpperCase() === "M") return false;
  return !LABEL_ONLY_RE.test(e.description || "");
}

/**
 * "Delivered to UPS Access Point for customer pickup" is the carrier's word
 * for a parcel that is WAITING for the buyer, not one the buyer has. Counting
 * it as delivered told the buyer "your package was delivered" while it sat in
 * a shop (playbook B1/B4, seven such cases).
 */
const HANDED_TO_PICKUP_POINT_RE = /access point|for (?:customer )?pick ?-?up|available for pick ?-?up|held for pick ?-?up/i;

const PICKUP_PLACE = "access point|pick ?-?up (?:point|location)|parcel locker|locker|post office|will call|customer center";
/** "Picked up by customer at UPS Access Point" — the buyer HAS it, whatever the status code says. */
const COLLECTED_RE =
  /picked up by (?:the )?(?:customer|recipient|consignee|addressee|receiver)|collected by (?:the )?(?:customer|recipient|consignee|addressee|receiver)|(?:customer|recipient|consignee) (?:has )?(?:picked up|collected)/i;
/** "Departed UPS Access Point" — the parcel is no longer there; nobody can collect it. */
const LEFT_POINT_RE = new RegExp(
  `\\b(?:departed|departing|leaving|removed from|picked up from|collected from|returned from|returning from)\\b[^.]{0,40}\\b(?:${PICKUP_PLACE})\\b` +
    `|\\b(?:has |have )?left (?!at\\b|in\\b|inside\\b|with\\b|on\\b|by\\b|for\\b)(?:from )?(?:the |a |an )?(?:[A-Za-z]+ ){0,2}?(?:${PICKUP_PLACE})\\b` +
    `|\\b(?:${PICKUP_PLACE})\\b[^.]{0,40}\\b(?:return(?:ed|ing)? to (?:the )?(?:sender|shipper)|no longer (?:at|available|held)|not (?:collected|picked up)|hold (?:period|time) (?:has )?expired)\\b`,
  "i"
);

/**
 * What ONE scan says about a pickup point. Three different states that used
 * to be read as one ("waiting"):
 *   waiting   — the parcel sits at the point for the buyer to collect;
 *   collected — the buyer picked it up there: that is a delivery;
 *   left      — the parcel departed the point (returned, moved on): the buyer
 *               must not be sent there.
 */
export type PickupPointState = "waiting" | "collected" | "left";

export function pickupPointState(description: string | null | undefined): PickupPointState | null {
  const text = description || "";
  if (COLLECTED_RE.test(text)) return "collected";
  if (LEFT_POINT_RE.test(text)) return "left";
  if (PICKUP_HOLD_RE.test(text)) return "waiting";
  return null;
}

function isDelivered(e: TransitEvent): boolean {
  const text = e.description || "";
  // The buyer collected it: a delivery, with or without the carrier's code "D".
  if (COLLECTED_RE.test(text)) return true;
  // Handed to a pickup point, or already gone from it: not with the buyer.
  if (LEFT_POINT_RE.test(text) || HANDED_TO_PICKUP_POINT_RE.test(text)) return false;
  return (e.status || "").toUpperCase() === "D" || (/\bdelivered\b/i.test(text) && !/not (?:be )?delivered|undelivered|delivery attempt/i.test(text));
}

function label(e: TransitEvent): string {
  return [e.date, e.time].filter(Boolean).join(" ");
}

const DELAY_RE = /delay|held|exception|not be delivered|rescheduled|return to sender|undeliverable/i;

export function transitFacts(
  events: TransitEvent[] | null | undefined,
  now: Date = new Date(),
): TransitFacts {
  const list = (events || []).filter((e) => at(e) !== null);
  list.sort((a, b) => (at(a) as number) - (at(b) as number));
  const first = list.find(isCarrierScan) || null;
  const delivered = [...list].reverse().find(isDelivered) || null;
  const last = list.length ? list[list.length - 1] : null;
  // Hours are a fact only when both scans carry a time of day, measured the
  // same way (both with a UTC offset, or both local to their scan).
  let transitHoursExact: number | null = null;
  if (first && delivered) {
    const a = moment(first);
    const b = moment(delivered);
    if (a && b && a.kind === b.kind) {
      const h = (b.t - a.t) / 3_600_000;
      transitHoursExact = h >= 0 ? h : null;
    }
  }
  const transitHours = transitHoursExact === null ? null : Math.round(transitHoursExact);
  let daysInTransit: number | null = null;
  if (first) {
    const end = delivered ? (at(delivered) as number) : now.getTime();
    const d = (end - (at(first) as number)) / 86_400_000;
    daysInTransit = d >= 0 ? Math.round(d) : null;
  }
  const detail = delivered
    ? [delivered.description, delivered.location].map((s) => (s || "").trim()).filter(Boolean).join(" @ ")
    : null;
  // Route = distinct scan locations in order (consecutive duplicates collapsed),
  // so a package bouncing Portland → Indianapolis → Pontiac → Flint is visible.
  const scans = list.filter(isCarrierScan);
  const locs: string[] = [];
  for (const e of scans) {
    const loc = (e.location || "").trim();
    if (loc && loc !== locs[locs.length - 1]) locs.push(loc);
  }
  return {
    firstCarrierScan: first ? label(first) : null,
    delivered: delivered ? label(delivered) : null,
    transitHours,
    transitHoursExact,
    firstCarrierScanInstant: first ? instantWithOffset(first.instant) : null,
    deliveryDetail: detail || null,
    lastScan: last ? label(last) : null,
    lastLocation: (last?.location || "").trim() || null,
    lastStatus: (last?.description || "").trim() || null,
    delayed: list.some((e) => DELAY_RE.test(e.description || "")),
    daysInTransit,
    route: locs.length ? locs.join(" → ") : null,
    scanCount: scans.length,
  };
}

/**
 * Is the parcel physically waiting for the buyer at a post office, a parcel
 * locker or a carrier access point? Only then may a reply send the buyer to
 * the carrier's location (owner default, 2026-11-29; playbook B1/B4 — seven
 * cases). Everything else still goes through Amazon, never the carrier.
 */
const PICKUP_HOLD_RE =
  /access point|held (?:at|for)|hold (?:at|for)|holding (?:at|for)|available for pick ?-?up|ready for pick ?-?up|awaiting (?:customer )?pick ?-?up|customer pick ?-?up|notice (?:was )?left|parcel locker|at (?:the )?(?:local )?post office|pick ?-?up location|will call/i;

export interface PickupHold {
  /** The parcel is at the point NOW, for the buyer to collect. */
  waiting: boolean;
  /**
   * waiting / collected (the buyer picked it up — a delivery) / left (the
   * parcel departed the point). Null when no pickup point is involved.
   */
  state: PickupPointState | null;
  /** Some scan in the history placed the parcel at a pickup point. */
  everAtPickupPoint: boolean;
  /** "YYYY-MM-DD HH:MM" of the scan the state is read from. */
  at: string | null;
  /** Carrier wording, quoted as is. */
  wording: string | null;
  location: string | null;
}

export function pickupHold(events: TransitEvent[] | null | undefined): PickupHold {
  const none: PickupHold = { waiting: false, state: null, everAtPickupPoint: false, at: null, wording: null, location: null };
  const list = (events || []).filter((e) => at(e) !== null);
  if (!list.length) return none;
  list.sort((a, b) => (at(a) as number) - (at(b) as number));
  const everAtPickupPoint = list.some((e) => pickupPointState(e.description) === "waiting" || HANDED_TO_PICKUP_POINT_RE.test(e.description || ""));
  const describe = (e: TransitEvent, state: PickupPointState, waiting: boolean): PickupHold => ({
    waiting,
    state,
    everAtPickupPoint,
    at: label(e),
    wording: (e.description || "").trim() || null,
    location: (e.location || "").trim() || null,
  });
  const delivered = [...list].reverse().find(isDelivered);
  if (delivered) return pickupPointState(delivered.description) === "collected" ? describe(delivered, "collected", false) : { ...none, everAtPickupPoint };
  // The state must be the carrier's latest word: a parcel that moved on after a
  // "notice left" scan is no longer waiting anywhere.
  const last = list[list.length - 1];
  const state = pickupPointState(last.description);
  if (state === "left") return describe(last, "left", false);
  if (state !== "waiting") return { ...none, everAtPickupPoint };
  return describe(last, "waiting", true);
}

/**
 * Last-mile facts read from the carrier's own scan wording (addendum edit 17,
 * cases N2 and N4). Nothing here is inferred from the address or the service
 * name: a fact the scans do not state is simply absent.
 */
export interface LastMile {
  /** A scan says the parcel was handed to the post office for final delivery. */
  handedToUsps: boolean;
  /** The most recent failed delivery attempt, if any. */
  failedAttempt: { at: string; wording: string; businessClosed: boolean } | null;
  /** The delivery scan names a parcel locker, a mailbox or a post office. */
  deliveredTo: "locker" | "mailbox" | "post_office" | null;
  deliveredWording: string | null;
}

const HANDED_TO_USPS_RE =
  /(?:transferred|tendered|handed|turned over|released)\b[^.]{0,30}\b(?:post office|usps|postal service)|post office (?:attempted delivery|delivery attempt|will deliver|has (?:received|the package))|(?:delivered|delivery) by (?:the )?(?:local )?post office|postal service for (?:final )?delivery/i;
const FAILED_ATTEMPT_RE =
  /attempted delivery|delivery attempt(?:ed)?|attempt(?:ed)? to deliver|unable to deliver|could not (?:be )?delivered?|notice (?:was )?left|receiver (?:was )?not (?:available|in)|customer (?:was )?not available|business (?:was |is )?closed|receiving business|no access to delivery location/i;
const BUSINESS_CLOSED_RE = /receiving business|business (?:was |is )?(?:closed|not open)|company (?:was )?closed/i;

export function lastMile(events: TransitEvent[] | null | undefined): LastMile {
  const list = (events || []).filter((e) => at(e) !== null);
  list.sort((a, b) => (at(a) as number) - (at(b) as number));
  const text = (e: TransitEvent) => `${e.description || ""}`;
  const delivered = [...list].reverse().find(isDelivered) || null;
  const failed = [...list].reverse().find((e) => !isDelivered(e) && FAILED_ATTEMPT_RE.test(text(e))) || null;
  const place = delivered ? `${delivered.description || ""} ${delivered.location || ""}` : "";
  const deliveredTo = !delivered
    ? null
    : /\blocker\b/i.test(place)
      ? "locker"
      : /mail ?box|mail ?room|p\.?o\.? box/i.test(place)
        ? "mailbox"
        : // "Delivered by Local Post Office" is a delivery to the address, not a parcel at the counter.
          /\b(?:at|to)\s+(?:the\s+|a\s+)?(?:local\s+)?post office\b|postal (?:facility|store)/i.test(place)
          ? "post_office"
          : null;
  return {
    handedToUsps: list.some((e) => HANDED_TO_USPS_RE.test(text(e))),
    failedAttempt: failed ? { at: label(failed), wording: text(failed).trim(), businessClosed: BUSINESS_CLOSED_RE.test(text(failed)) } : null,
    deliveredTo,
    deliveredWording: deliveredTo && delivered ? text(delivered).trim() || null : null,
  };
}

/** ISO dates the owner wrote in a correction: 2026-10-20, 20.10(.2026), 10/20. */
export function ownerStatedDates(text: string | null | undefined, refIso?: string | null): string[] {
  if (!text) return [];
  const year = (refIso || new Date().toISOString()).slice(0, 4);
  const pad = (n: string) => n.padStart(2, "0");
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) out.add(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of text.matchAll(/\b(\d{1,2})\.(\d{2})(?:\.(20\d{2}))?\b/g))
    if (+m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31) out.add(`${m[3] || year}-${pad(m[2])}-${pad(m[1])}`);
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}))?\b/g))
    if (+m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= 31) out.add(`${m[3] || year}-${pad(m[1])}-${pad(m[2])}`);
  return [...out];
}
