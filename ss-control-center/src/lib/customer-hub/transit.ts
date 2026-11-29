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
}

export interface TransitFacts {
  /** First scan where the carrier actually had the package. */
  firstCarrierScan: string | null;
  delivered: string | null;
  transitHours: number | null;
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

function at(e: TransitEvent): number | null {
  if (!e.date) return null;
  const t = Date.parse(`${e.date}T${(e.time || "12:00").slice(0, 5)}:00Z`);
  return Number.isNaN(t) ? null : t;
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

function isDelivered(e: TransitEvent): boolean {
  const text = e.description || "";
  // "Picked up by customer at UPS Access Point" — the buyer HAS it: a delivery.
  const collected = /picked up by (?:the )?(?:customer|recipient|consignee|addressee)|collected by/i.test(text);
  if (HANDED_TO_PICKUP_POINT_RE.test(text) && !collected) return false;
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
  let transitHours: number | null = null;
  if (first && delivered) {
    const h = ((at(delivered) as number) - (at(first) as number)) / 3_600_000;
    transitHours = h >= 0 ? Math.round(h) : null;
  }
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
  waiting: boolean;
  /** "YYYY-MM-DD HH:MM" of the hold scan. */
  at: string | null;
  /** Carrier wording, quoted as is. */
  wording: string | null;
  location: string | null;
}

export function pickupHold(events: TransitEvent[] | null | undefined): PickupHold {
  const none: PickupHold = { waiting: false, at: null, wording: null, location: null };
  const list = (events || []).filter((e) => at(e) !== null);
  if (!list.length) return none;
  list.sort((a, b) => (at(a) as number) - (at(b) as number));
  if (list.some(isDelivered)) return none;
  // The hold must be the carrier's latest word: a parcel that moved on after a
  // "notice left" scan is no longer waiting anywhere.
  const last = list[list.length - 1];
  if (!PICKUP_HOLD_RE.test(last.description || "")) return none;
  return {
    waiting: true,
    at: label(last),
    wording: (last.description || "").trim() || null,
    location: (last.location || "").trim() || null,
  };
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
