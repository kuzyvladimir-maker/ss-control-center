/**
 * Customer Hub dashboard — what buyers wrote about, how fast we answered and
 * what it cost, for a period and the same-length period before it.
 *
 * `buildHubDashboard` is pure: rows in, figures out (tested with fixtures).
 * `loadHubDashboard` reads bounded sets of rows on demand.
 *
 * Rules the figures follow:
 * - A buyer message is an incoming Amazon row that came by mail. Rows typed
 *   in from a screenshot and our own outgoing replies are not messages.
 * - Days are calendar days in Eastern Time, the clock the hub shows.
 * - Volume counts messages. Everything under "work on mistakes" (types,
 *   products, combinations, Frozen/Dry, shipping) counts ORDERS: a buyer who
 *   writes three times about one thawed box is one mistake, not three.
 * - Money is an estimate from the hub's own decisions, not a payment ledger.
 * - A figure without a source is `null` and the screen leaves it out; zero is
 *   only ever a counted zero.
 */
import { COMPLAINT_CODES, COMPLAINT_TYPES, FOLLOW_UP_CODE, PARTIAL_REFUND_SHARE, conditionalOffer, isComplaint, sentMoneyKind, typeCodes, typeLabel, type ComplaintGroup, type MoneyDecision, type SentDecisionRow } from "./complaint-types";
import { etDay, etDayStart, isDay, messageDate as at, messageDateWhere, shiftDay } from "./hub-days";
import { RESPONSE_WINDOW_H } from "./inbox-rules";

export { HUB_TIME_ZONE, etDay, etDayStart, isDay, shiftDay } from "./hub-days";

export const HUB_PERIODS = [7, 30, 90] as const;
export type HubPeriod = (typeof HUB_PERIODS)[number];
export const HUB_DEFAULT_PERIOD: HubPeriod = 30;
/** Customer Service answers Amazon buyers; Walmart API events are not messages. */
export const HUB_CHANNEL = "Amazon";
/** The queue's own windows (inbox-watch.ts: LOOKBACK_DAYS, ACTIVE_DAYS). */
const QUEUE_LOOKBACK_DAYS = 30;
const QUEUE_ACTIVE_DAYS = 7;
const OPEN_STATUS = ["NEW", "ANALYZED"];
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export function normalizePeriod(value: unknown): HubPeriod {
  const n = Number(value);
  return (HUB_PERIODS as readonly number[]).includes(n) ? (n as HubPeriod) : HUB_DEFAULT_PERIOD;
}

/** "all", empty or junk → every store; "1" → store 1. */
export function parseStore(value: string | null | undefined): number | null {
  return value && /^\d+$/.test(value) ? Number(value) : null;
}

// ── Days ──────────────────────────────────────────────────────────────

export interface PeriodWindow {
  days: number;
  /** First and last day of the period, today included. */
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
}

export function periodWindow(now: Date, days: number): PeriodWindow {
  const to = etDay(now);
  const from = shiftDay(to, -(days - 1));
  const prevTo = shiftDay(from, -1);
  return { days, from, to, prevFrom: shiftDay(prevTo, -(days - 1)), prevTo };
}

// ── Rows ──────────────────────────────────────────────────────────────

export interface HubMessageRow extends SentDecisionRow {
  id: string;
  createdAt: Date;
  receivedAt: Date | null;
  channel: string;
  source: string;
  direction: string;
  storeIndex: number;
  amazonOrderId: string | null;
  gmailThreadId: string | null;
  orderTotal: number | null;
  product: string | null;
  asin: string | null;
  productType: string | null;
  service: string | null;
  problemType: string | null;
  caseStage: string | null;
  status: string;
}

export interface HubClaimRow {
  createdAt: Date;
  claimType: string;
  amazonDecision: string | null;
  amountCharged: number | null;
  decisionDate: string | null;
  storeIndex: number;
}

export const isBuyerMessage = (r: Pick<HubMessageRow, "channel" | "source" | "direction">): boolean => r.channel === HUB_CHANNEL && r.direction === "incoming" && r.source !== "screenshot";


/** One case per order; orderless mail is one case per Gmail thread (as in the queue). */
export const caseKey = (r: Pick<HubMessageRow, "id" | "storeIndex" | "amazonOrderId" | "gmailThreadId">): string => `${r.storeIndex}:${r.amazonOrderId || (r.gmailThreadId ? `t:${r.gmailThreadId}` : r.id)}`;

/** "2× Title (B0XXXXXXXX)" → "Title": the hub stores a product both ways. */
export function cleanProductTitle(product: string | null | undefined): string | null {
  if (!product) return null;
  const t = product
    .replace(/^\s*\d+\s*[×x]\s+/i, "")
    .replace(/\s*\(B0[A-Z0-9]{8}\)\s*$/i, "")
    .trim();
  return t || null;
}

/** "UPS® Ground Saver (Tender to UPS only)" → "UPS Ground Saver". */
export function cleanService(service: string | null | undefined): string | null {
  if (!service) return null;
  const t = service
    .replace(/[®™]/g, "")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t || null;
}

// ── Money ─────────────────────────────────────────────────────────────

export interface LossConfig {
  /** Cost of goods as a percentage of the order total (Setting `cogs_percent`). */
  cogsPercent: number;
  /** Shipping label of a replacement, dollars (Setting `replacement_label_cost`). */
  replacementLabelCost: number;
}

export const DEFAULT_LOSS_CONFIG: LossConfig = { cogsPercent: 40, replacementLabelCost: 12 };

/**
 * What one decision cost, by the rules of the losses estimate: a refund is
 * the order total, a partial refund 30 % of it, a replacement the goods
 * (COGS %) plus a new label.
 */
export function payoutCost(decision: MoneyDecision, orderTotal: number, config: LossConfig): number {
  if (decision === "full_refund") return orderTotal;
  if (decision === "partial_refund") return orderTotal * PARTIAL_REFUND_SHARE;
  if (decision === "replacement") return orderTotal * (config.cogsPercent / 100) + config.replacementLabelCost;
  return 0;
}

export function lossConfigFrom(settings: Array<{ key: string; value: string }>): LossConfig {
  const read = (key: string, fallback: number) => {
    const n = parseFloat(settings.find((s) => s.key === key)?.value ?? "");
    return Number.isFinite(n) ? n : fallback;
  };
  return { cogsPercent: read("cogs_percent", DEFAULT_LOSS_CONFIG.cogsPercent), replacementLabelCost: read("replacement_label_cost", DEFAULT_LOSS_CONFIG.replacementLabelCost) };
}

export type MoneyPartKey = MoneyDecision | "atoz_lost" | "chargeback_lost";

export interface MoneyMessages {
  messageIds: string[];
  messageFrom?: string;
  messageTo?: string;
}

export interface MoneyPart extends MoneyMessages {
  key: MoneyPartKey;
  label: string;
  amount: number | null;
  count: number;
}

export interface MoneySide {
  total: number | null;
  parts: MoneyPart[];
  count: number;
  unpriced: number;
}

export interface HubMoney {
  promised: MoneySide & { previous: number | null };
  offered: MoneyMessages & { count: number; low: number | null; high: number | null; unpriced: number };
  declined: MoneySide;
  claimLosses: MoneyPart[];
  claims: { byRecordDate: number; lastRecordDay: string | null };
  hasEvents: boolean;
  config: LossConfig;
}

const PART_LABEL: Record<MoneyPartKey, string> = {
  full_refund: "Refunds",
  partial_refund: "Partial refunds",
  replacement: "Replacements",
  declined: "Refund declined",
  amazon: "Passed to Amazon",
  atoz_lost: "A-to-z claims lost",
  chargeback_lost: "Chargebacks lost",
};
const PROMISED_KEYS: MoneyPartKey[] = ["full_refund", "partial_refund", "replacement"];
const DECLINED_KEYS: MoneyPartKey[] = ["declined", "amazon"];
const CLAIM_KEYS: MoneyPartKey[] = ["atoz_lost", "chargeback_lost"];

interface MoneyEvent {
  day: string;
  key: MoneyPartKey | "offer";
  amount: number | null;
  maxAmount?: number | null;
  message?: HubMessageRow;
  byRecordDate?: boolean;
}

const sumKnown = (amounts: Array<number | null>): number | null => {
  const known = amounts.filter((n): n is number => n !== null);
  return known.length ? known.reduce((sum, n) => sum + n, 0) : null;
};

function claimDay(c: HubClaimRow): string {
  return isDay(c.decisionDate) ? c.decisionDate : etDay(c.createdAt);
}

/** The latest sent reply stands for the whole order, even across period boundaries. */
export function moneyEvents(messages: HubMessageRow[], claims: HubClaimRow[], config: LossConfig): MoneyEvent[] {
  const events: MoneyEvent[] = [];
  const orders = new Map<string, HubMessageRow[]>();
  for (const message of messages) {
    if (!message.amazonOrderId || message.channel !== HUB_CHANNEL || message.direction !== "incoming") continue;
    const key = caseKey(message);
    const rows = orders.get(key);
    if (rows) rows.push(message);
    else orders.set(key, [message]);
  }
  for (const rows of orders.values()) {
    const sent = rows.flatMap((message) => {
      if (!message.responseSentAt) return [];
      return [{ message, time: message.responseSentAt.getTime(), kind: sentMoneyKind(message) }];
    }).sort((a, b) =>
      b.time - a.time
      // Prefer the verified send row to other incoming rows closed by that same send.
      || Number(b.message.caseStage === "SENT_VERIFIED") - Number(a.message.caseStage === "SENT_VERIFIED")
      || Number(b.kind === "offer") - Number(a.kind === "offer")
      || Number(Boolean(b.message.editedResponse)) - Number(Boolean(a.message.editedResponse))
      || at(b.message).getTime() - at(a.message).getTime()
      || b.message.id.localeCompare(a.message.id),
    );
    const latest = sent[0];
    if (!latest?.kind) continue;
    const { message, time, kind } = latest;
    const orderTotal = message.orderTotal ?? rows.find((m) => m.orderTotal !== null)?.orderTotal ?? null;
    const day = etDay(new Date(time));
    if (kind === "offer") {
      const offer = conditionalOffer(message)!;
      const amount = offer.amount ?? (orderTotal === null ? null : Math.floor(Math.round(orderTotal * 100) * offer.share) / 100);
      events.push({ day, key: kind, amount, maxAmount: offer.twoOptions ? orderTotal : amount, message });
    } else if (kind === "declined" || kind === "amazon") {
      const atStake = rows.some((m) => {
        const codes = typeCodes(m.problemType);
        return isComplaint(codes) || codes.includes("T11") || codes.includes("T13");
      });
      if (atStake) events.push({ day, key: kind, amount: orderTotal, message });
    } else {
      // A conditional offer is its own kind, so it cannot backdate a later promise.
      let first = latest;
      for (let i = 1; i < sent.length; i++) {
        if (sent[i].time !== sent[i - 1].time && sent[i].kind === kind) first = sent[i];
      }
      events.push({ day: etDay(new Date(first.time)), key: kind, amount: orderTotal === null ? null : payoutCost(kind, orderTotal, config), message: first.message });
    }
  }
  for (const c of claims) {
    if (c.amazonDecision !== "AGAINST_US") continue;
    const key = c.claimType === "A_TO_Z" ? "atoz_lost" : c.claimType === "CHARGEBACK" ? "chargeback_lost" : null;
    if (key) events.push({ day: claimDay(c), key, amount: c.amountCharged, byRecordDate: !isDay(c.decisionDate) });
  }
  return events;
}

function moneyMessages(events: MoneyEvent[]): MoneyMessages {
  const messages = events.flatMap((e) => e.message ? [e.message] : []);
  const days = messages.map((m) => etDay(at(m))).sort();
  return { messageIds: messages.map((m) => m.id), messageFrom: days[0], messageTo: days.at(-1) };
}

function moneySide(events: MoneyEvent[], keys: MoneyPartKey[]) {
  const parts: MoneyPart[] = [];
  let unpriced = 0;
  for (const key of keys) {
    const mine = events.filter((e) => e.key === key);
    if (!mine.length) continue;
    const amount = sumKnown(mine.map((e) => e.amount));
    unpriced += mine.filter((e) => e.amount === null).length;
    parts.push({ key, label: PART_LABEL[key], amount, count: mine.length, ...moneyMessages(mine) });
  }
  const count = parts.reduce((sum, p) => sum + p.count, 0);
  return { total: count ? sumKnown(parts.map((p) => p.amount)) : 0, parts, count, unpriced };
}

// ── Figures ───────────────────────────────────────────────────────────

export interface TypeStat {
  code: string;
  label: string;
  group: ComplaintGroup;
  /** Orders with this reason in the period. */
  count: number;
  previous: number | null;
  /** Share of the period's orders. */
  share: number;
}

export interface ProductStat {
  key: string;
  asin: string | null;
  title: string;
  productType: "Frozen" | "Dry" | null;
  /** Orders with a complaint about this product. */
  complaints: number;
  previous: number | null;
  /** Share of all complaint orders. */
  share: number;
  /** Order value of those orders; null when no total is on record. */
  orderValue: number | null;
  /** The problems reported with it, most frequent first (orders). */
  problems: Array<{ code: string; label: string; count: number }>;
}

export interface ComboStat {
  code: string;
  label: string;
  productKey: string;
  asin: string | null;
  title: string;
  /** Orders where this product had this problem. */
  count: number;
}

export interface SeriesBucket {
  from: string;
  to: string;
  messages: number;
  /** Messages about a problem with the order. */
  complaints: number;
}

export interface HubDashboardData {
  generatedAt: string;
  period: PeriodWindow;
  /** First buyer message on record inside the two periods; whether the earlier one can be compared with. */
  coverage: { firstDay: string | null; previousComparable: boolean };
  volume: {
    messages: number;
    prevMessages: number | null;
    /** Distinct orders that wrote. */
    cases: number;
    prevCases: number | null;
    /** Orders with a problem. */
    complaints: number;
    prevComplaints: number | null;
    /** Messages the analyzer has not typed. */
    untyped: number;
  };
  speed: {
    /** Replies sent to messages of the period. */
    replies: number;
    unknownTiming: number;
    timedReplyMessageIds: string[];
    dueMessageIds: string[];
    medianReplyHours: number | null;
    prevMedianReplyHours: number | null;
    /** Replies due: known waits plus open orders past Amazon's 24 hours. */
    due: number;
    within24h: number;
    share24h: number | null;
    prevShare24h: number | null;
  };
  /** The hub's own open cases right now; the queue tab cross-checks them with mail. */
  queue: { waiting: number; overdue: number };
  types: TypeStat[];
  products: ProductStat[];
  combos: ComboStat[];
  /** Complaint orders by storage type; `untagged` have no Veeqo tag on record. */
  storage: { frozen: number; dry: number; untagged: number };
  /** Delivery complaints by shipping service; `services` are the stored spellings behind a row. */
  shipping: { rows: Array<{ service: string; services: string[]; count: number; messageIds: string[] }>; unknown: number };
  series: SeriesBucket[];
  money: HubMoney;
  /** True when the row cap cut the read short — the figures may be incomplete. */
  truncated: boolean;
}

interface Episode {
  day: string;
  messageId: string;
  answered: boolean;
  hours: number | null;
  overdue: boolean;
}

/** One reply per order/thread and send time; open messages share a separate case. */
function episodes(messages: HubMessageRow[], now: Date): Episode[] {
  const groups = new Map<string, { oldest: HubMessageRow; firstBeforeReply: HubMessageRow | null; sentAt: number | null }>();
  for (const m of messages) {
    const sentAt = m.responseSentAt?.getTime() ?? null;
    if (sentAt === null && !OPEN_STATUS.includes(m.status)) continue;
    const key = `${caseKey(m)}|${sentAt ?? "open"}`;
    const g = groups.get(key) ?? { oldest: m, firstBeforeReply: null, sentAt };
    if (at(m) < at(g.oldest)) g.oldest = m;
    if (sentAt !== null && m.receivedAt && m.receivedAt.getTime() <= sentAt &&
        (!g.firstBeforeReply || m.receivedAt < at(g.firstBeforeReply))) g.firstBeforeReply = m;
    groups.set(key, g);
  }
  return [...groups.values()].map(({ oldest, firstBeforeReply, sentAt }) => {
    const row = firstBeforeReply ?? oldest;
    const time = at(row).getTime();
    return {
      day: etDay(at(row)),
      messageId: row.id,
      answered: sentAt !== null,
      hours: sentAt !== null && firstBeforeReply ? (sentAt - time) / HOUR_MS : null,
      overdue: sentAt === null && now.getTime() - time > RESPONSE_WINDOW_H * HOUR_MS,
    };
  });
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function speedOf(list: Episode[]) {
  const timed = list.filter((e): e is Episode & { hours: number } => e.hours !== null);
  const replies = list.filter((e) => e.answered).length;
  const dueRows = list.filter((e) => e.hours !== null || e.overdue);
  const within24h = timed.filter((e) => e.hours <= RESPONSE_WINDOW_H).length;
  return {
    replies, unknownTiming: replies - timed.length, medianReplyHours: median(timed.map((e) => e.hours)),
    due: dueRows.length, within24h, share24h: dueRows.length ? within24h / dueRows.length : null,
    timedReplyMessageIds: timed.map((e) => e.messageId), dueMessageIds: dueRows.map((e) => e.messageId),
  };
}

/** Open cases as the queue counts them: last 30 days, silent buyers older than 7 days set aside. */
export function openCasesNow(rows: HubMessageRow[], now: Date): { waiting: number; overdue: number } {
  const since = now.getTime() - QUEUE_LOOKBACK_DAYS * DAY_MS;
  const cases = new Map<string, { oldest: number; newest: number }>();
  for (const r of rows) {
    if (r.channel !== HUB_CHANNEL || r.direction !== "incoming" || !OPEN_STATUS.includes(r.status) || r.responseSentAt) continue;
    const t = at(r).getTime();
    if (t < since) continue;
    const c = cases.get(caseKey(r));
    if (!c) cases.set(caseKey(r), { oldest: t, newest: t });
    else {
      c.oldest = Math.min(c.oldest, t);
      c.newest = Math.max(c.newest, t);
    }
  }
  let waiting = 0;
  let overdue = 0;
  for (const c of cases.values()) {
    if (now.getTime() - c.newest > QUEUE_ACTIVE_DAYS * DAY_MS) continue;
    waiting++;
    if (now.getTime() - c.oldest >= RESPONSE_WINDOW_H * HOUR_MS) overdue++;
  }
  return { waiting, overdue };
}

interface CaseFacts {
  codes: Set<string>;
  complaint: boolean;
  productKey: string | null;
  asin: string | null;
  title: string | null;
  productType: "Frozen" | "Dry" | null;
  orderTotal: number | null;
  service: string | null;
  deliveryMessageId: string | null;
}

/** The orders of a set of messages: every reason named, and the product they are about. */
function casesOf(messages: HubMessageRow[]): Map<string, CaseFacts> {
  const out = new Map<string, CaseFacts>();
  for (const m of messages) {
    const key = caseKey(m);
    const c: CaseFacts = out.get(key) || { codes: new Set(), complaint: false, productKey: null, asin: null, title: null, productType: null, orderTotal: null, service: null, deliveryMessageId: null };
    const codes = typeCodes(m.problemType);
    for (const code of codes) c.codes.add(code);
    if (codes.some((code) => COMPLAINT_TYPES[code].delivery)) c.deliveryMessageId ??= m.id;
    c.complaint = isComplaint([...c.codes]);
    const title = cleanProductTitle(m.product);
    c.asin ??= m.asin || null;
    // The hub stores some titles cut short: the longest spelling is the whole one.
    if (title && (!c.title || title.length > c.title.length)) c.title = title;
    c.productKey = c.asin || (c.title ? `title:${c.title.toLowerCase()}` : null);
    if (!c.productType && (m.productType === "Frozen" || m.productType === "Dry")) c.productType = m.productType;
    if (c.orderTotal === null && typeof m.orderTotal === "number") c.orderTotal = m.orderTotal;
    c.service ??= m.service || null;
    out.set(key, c);
  }
  // A follow-up is a reason only when the order shows no other in the period.
  for (const c of out.values()) if (c.codes.size > 1) c.codes.delete(FOLLOW_UP_CODE);
  return out;
}

function typeCounts(cases: Map<string, CaseFacts>): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of cases.values()) for (const code of c.codes) out.set(code, (out.get(code) || 0) + 1);
  return out;
}

const problemCodes = (c: CaseFacts): string[] => [...c.codes].filter((code) => COMPLAINT_TYPES[code]?.group === "problem");

function productCounts(cases: Map<string, CaseFacts>): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of cases.values()) if (c.complaint && c.productKey) out.set(c.productKey, (out.get(c.productKey) || 0) + 1);
  return out;
}

function seriesOf(messages: HubMessageRow[], win: PeriodWindow): SeriesBucket[] {
  // A day per bar up to a month; a week per bar beyond, the last one ending today.
  const step = win.days > 31 ? 7 : 1;
  const buckets: SeriesBucket[] = [];
  for (let to = win.to; to >= win.from; to = shiftDay(to, -step)) {
    const from = shiftDay(to, -(step - 1));
    buckets.unshift({ from: from < win.from ? win.from : from, to, messages: 0, complaints: 0 });
  }
  for (const m of messages) {
    const day = etDay(at(m));
    const b = buckets.find((x) => day >= x.from && day <= x.to);
    if (!b) continue;
    b.messages++;
    if (isComplaint(typeCodes(m.problemType))) b.complaints++;
  }
  return buckets;
}

export interface HubDashboardInput {
  rows: HubMessageRow[];
  claims: HubClaimRow[];
  moneyHistory?: HubMessageRow[];
  lastClaimRecordDay?: string | null;
  config: LossConfig;
  now: Date;
  period: number;
  /** Limit to one store; null = every store. */
  storeIndex?: number | null;
  truncated?: boolean;
}

export function buildHubDashboard(input: HubDashboardInput): HubDashboardData {
  const { now, config } = input;
  const win = periodWindow(now, normalizePeriod(input.period));
  const inStore = <T extends { storeIndex: number }>(r: T) => input.storeIndex == null || r.storeIndex === input.storeIndex;
  const rows = input.rows.filter(inStore);
  const claims = input.claims.filter(inStore);
  const buyer = rows.filter(isBuyerMessage);
  const dayOf = (m: HubMessageRow) => etDay(at(m));
  const cur = buyer.filter((m) => dayOf(m) >= win.from && dayOf(m) <= win.to);
  const prev = buyer.filter((m) => dayOf(m) >= win.prevFrom && dayOf(m) <= win.prevTo);

  // The earlier period is compared with only when the hub was already reading
  // mail near its start; a period it joined halfway would read as a jump.
  const firstDay = [...prev, ...cur].reduce<string | null>((min, m) => (min === null || dayOf(m) < min ? dayOf(m) : min), null);
  const previousComparable = firstDay !== null && firstDay <= shiftDay(win.prevFrom, Math.floor(win.days / 4));
  const cmp = <T,>(value: T): T | null => (previousComparable ? value : null);

  const curCases = casesOf(cur);
  const prevCases = casesOf(prev);
  const complaintCases = [...curCases.values()].filter((c) => c.complaint);

  // Types — every reason on record in the period, most frequent first.
  const curTypes = typeCounts(curCases);
  const prevTypes = typeCounts(prevCases);
  const types: TypeStat[] = COMPLAINT_CODES.filter((code) => curTypes.has(code))
    .map((code) => ({
      code,
      label: typeLabel(code),
      group: COMPLAINT_TYPES[code].group,
      count: curTypes.get(code) as number,
      previous: cmp(prevTypes.get(code) || 0),
      share: curCases.size ? (curTypes.get(code) as number) / curCases.size : 0,
    }))
    .sort((a, b) => b.count - a.count);

  // Products — orders with a complaint, by product.
  const prevProducts = productCounts(prevCases);
  const byProduct = new Map<string, CaseFacts[]>();
  for (const c of complaintCases) if (c.productKey) byProduct.set(c.productKey, [...(byProduct.get(c.productKey) || []), c]);
  const products: ProductStat[] = [...byProduct.entries()]
    .map(([key, list]) => {
      const totals = list.map((c) => c.orderTotal).filter((t): t is number => t !== null);
      const codes = new Map<string, number>();
      for (const c of list) for (const code of problemCodes(c)) codes.set(code, (codes.get(code) || 0) + 1);
      return {
        key,
        asin: list.find((c) => c.asin)?.asin ?? null,
        title: list.reduce<string | null>((best, c) => (c.title && (!best || c.title.length > best.length) ? c.title : best), null) ?? key,
        productType: list.find((c) => c.productType)?.productType ?? null,
        complaints: list.length,
        previous: cmp(prevProducts.get(key) || 0),
        share: complaintCases.length ? list.length / complaintCases.length : 0,
        orderValue: totals.length ? totals.reduce((s, t) => s + t, 0) : null,
        problems: [...codes.entries()].sort((a, b) => b[1] - a[1]).map(([code, count]) => ({ code, label: typeLabel(code), count })),
      };
    })
    .sort((a, b) => b.complaints - a.complaints || (b.orderValue ?? 0) - (a.orderValue ?? 0));

  // Product × problem — only what happened more than once is a pattern.
  const comboCount = new Map<string, ComboStat>();
  for (const c of complaintCases) {
    if (!c.productKey) continue;
    for (const code of problemCodes(c)) {
      const k = `${code}|${c.productKey}`;
      const row = comboCount.get(k) || { code, label: typeLabel(code), productKey: c.productKey, asin: c.asin, title: c.title ?? c.productKey, count: 0 };
      row.count++;
      comboCount.set(k, row);
    }
  }
  const combos = [...comboCount.values()].filter((c) => c.count >= 2).sort((a, b) => b.count - a.count);

  const storage = { frozen: 0, dry: 0, untagged: 0 };
  for (const c of complaintCases) storage[c.productType === "Frozen" ? "frozen" : c.productType === "Dry" ? "dry" : "untagged"]++;

  const shipRows = new Map<string, { service: string; services: Set<string>; count: number; messageIds: string[] }>();
  let shipUnknown = 0;
  for (const c of complaintCases) {
    if (!c.deliveryMessageId) continue;
    const service = cleanService(c.service);
    if (!service || !c.service) {
      shipUnknown++;
      continue;
    }
    const row = shipRows.get(service) || { service, services: new Set<string>(), count: 0, messageIds: [] };
    row.services.add(c.service);
    row.messageIds.push(c.deliveryMessageId);
    row.count++;
    shipRows.set(service, row);
  }

  const eps = episodes(buyer, now);
  const curSpeed = speedOf(eps.filter((e) => e.day >= win.from && e.day <= win.to));
  const prevSpeed = speedOf(eps.filter((e) => e.day >= win.prevFrom && e.day <= win.prevTo));

  const events = moneyEvents(input.moneyHistory?.filter(inStore) ?? rows, claims, config);
  const currentEvents = events.filter((e) => e.day >= win.from && e.day <= win.to);
  const previousEvents = events.filter((e) => e.day >= win.prevFrom && e.day <= win.prevTo);
  const promised = moneySide(currentEvents, PROMISED_KEYS);
  const previousPromise = moneySide(previousEvents, PROMISED_KEYS);
  const declined = moneySide(currentEvents, DECLINED_KEYS);
  const offers = currentEvents.filter((e) => e.key === "offer");
  const pricedOffers = offers.filter((e) => e.amount !== null && e.maxAmount != null);
  const claimDays = claims.map((c) => etDay(c.createdAt)).sort();


  return {
    generatedAt: now.toISOString(),
    period: win,
    coverage: { firstDay, previousComparable },
    volume: {
      messages: cur.length,
      prevMessages: cmp(prev.length),
      cases: curCases.size,
      prevCases: cmp(prevCases.size),
      complaints: complaintCases.length,
      prevComplaints: cmp([...prevCases.values()].filter((c) => c.complaint).length),
      untyped: cur.filter((m) => typeCodes(m.problemType).length === 0).length,
    },
    speed: { ...curSpeed, prevMedianReplyHours: previousComparable ? prevSpeed.medianReplyHours : null, prevShare24h: previousComparable ? prevSpeed.share24h : null },
    queue: openCasesNow(rows, now),
    types,
    products,
    combos,
    storage,
    shipping: { rows: [...shipRows.values()].map((r) => ({ service: r.service, services: [...r.services], count: r.count, messageIds: r.messageIds })).sort((a, b) => b.count - a.count), unknown: shipUnknown },
    series: seriesOf(cur, win),
    money: {
      promised: { ...promised, previous: cmp(previousPromise.unpriced ? null : previousPromise.total) },
      offered: { count: offers.length, low: sumKnown(pricedOffers.map((e) => e.amount)), high: sumKnown(pricedOffers.map((e) => e.maxAmount ?? null)), unpriced: offers.length - pricedOffers.length, ...moneyMessages(offers) },
      declined,
      claimLosses: moneySide(currentEvents, CLAIM_KEYS).parts,
      claims: { byRecordDate: currentEvents.filter((e) => e.byRecordDate).length, lastRecordDay: input.lastClaimRecordDay ?? claimDays.at(-1) ?? null },
      hasEvents: currentEvents.length > 0,
      config,
    },
    truncated: Boolean(input.truncated),
  };
}

// ── Loader ────────────────────────────────────────────────────────────

/** Hard caps: a quarter of mail is a few hundred rows; the claims archive a few dozen. */
export const HUB_DASHBOARD_ROW_CAP = 4000;
const CLAIM_CAP = 500;

export const HUB_MESSAGE_SELECT = {
  id: true,
  createdAt: true,
  receivedAt: true,
  channel: true,
  source: true,
  direction: true,
  storeIndex: true,
  amazonOrderId: true,
  gmailThreadId: true,
  orderTotal: true,
  product: true,
  asin: true,
  productType: true,
  service: true,
  problemType: true,
  action: true,
  caseStage: true,
  editedResponse: true,
  suggestedResponse: true,
  status: true,
  responseSentAt: true,
} as const;

const MONEY_ORDER_CHUNK = 150;
const MONEY_HISTORY_CAP = 8000;

/** The receipt window covers the queue; the send window also seeds decisions on older mail. */
export async function loadHubDashboard(opts: { period?: unknown; store?: string | null; now?: Date } = {}): Promise<HubDashboardData> {
  const { prisma } = await import("@/lib/prisma");
  const now = opts.now ?? new Date();
  const period = normalizePeriod(opts.period);
  const storeIndex = parseStore(opts.store);
  const win = periodWindow(now, period);
  const start = etDayStart(win.prevFrom);
  const end = etDayStart(shiftDay(win.to, 1));
  const floor = new Date(Math.min(start.getTime(), now.getTime() - QUEUE_LOOKBACK_DAYS * DAY_MS));
  const byStore = storeIndex === null ? {} : { storeIndex };
  const base = { channel: HUB_CHANNEL, direction: "incoming", ...byStore };
  const [rows, claims, lastClaim, settings] = await Promise.all([
    prisma.buyerMessage.findMany({
      where: { ...base, OR: [...messageDateWhere(floor, end).OR, { responseSentAt: { gte: start, lt: end } }] },
      select: HUB_MESSAGE_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: HUB_DASHBOARD_ROW_CAP + 1,
    }),
    prisma.atozzClaim.findMany({
      where: { ...byStore, OR: [{ decisionDate: { gte: win.prevFrom, lte: win.to } }, { createdAt: { gte: start, lt: end } }] },
      select: { createdAt: true, claimType: true, amazonDecision: true, amountCharged: true, decisionDate: true, storeIndex: true },
      orderBy: { createdAt: "desc" },
      take: CLAIM_CAP + 1,
    }),
    prisma.atozzClaim.findFirst({ where: byStore, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    prisma.setting.findMany({ where: { key: { in: ["cogs_percent", "replacement_label_cost"] } }, select: { key: true, value: true }, take: 2 }),
  ]);

  const windowRows = rows.slice(0, HUB_DASHBOARD_ROW_CAP);
  const ordersByStore = new Map<number, Set<string>>();
  for (const row of windowRows) {
    if (!row.amazonOrderId || !sentMoneyKind(row)) continue;
    const orders = ordersByStore.get(row.storeIndex) ?? new Set<string>();
    orders.add(row.amazonOrderId);
    ordersByStore.set(row.storeIndex, orders);
  }
  const batches = [...ordersByStore].flatMap(([storeIndex, orders]) => {
    const ids = [...orders];
    return Array.from({ length: Math.ceil(ids.length / MONEY_ORDER_CHUNK) }, (_, i) => ({
      storeIndex, ids: ids.slice(i * MONEY_ORDER_CHUNK, (i + 1) * MONEY_ORDER_CHUNK),
    }));
  });
  let truncated = rows.length > HUB_DASHBOARD_ROW_CAP || claims.length > CLAIM_CAP;
  const moneyHistory: HubMessageRow[] = [];
  // Intentionally no lower date bound: the first promise or the original complaint may
  // predate both periods. Indexed order IDs, small IN lists and a global row cap bound this read.
  for (const { storeIndex, ids } of batches) {
    const remaining = MONEY_HISTORY_CAP - moneyHistory.length;
    if (remaining === 0) {
      truncated = true;
      break;
    }
    const batch = await prisma.buyerMessage.findMany({
      where: { ...base, storeIndex, amazonOrderId: { in: ids } },
      select: HUB_MESSAGE_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: remaining + 1,
    });
    if (batch.length > remaining) {
      // An incomplete order could appear to have a different decision date.
      truncated = true;
      break;
    }
    moneyHistory.push(...batch);
  }
  return buildHubDashboard({
    rows: windowRows, moneyHistory, claims: claims.slice(0, CLAIM_CAP),
    lastClaimRecordDay: lastClaim ? etDay(lastClaim.createdAt) : null,
    config: lossConfigFrom(settings), now, period, storeIndex, truncated,
  });
}
