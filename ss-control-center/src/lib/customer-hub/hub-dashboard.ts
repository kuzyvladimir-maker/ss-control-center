/**
 * Customer Hub dashboard — what buyers wrote about, how fast we answered and
 * what it cost, for a period and the same-length period before it.
 *
 * `buildHubDashboard` is pure: rows in, figures out (tested with fixtures).
 * `loadHubDashboard` reads the rows — three narrow selects, no polling.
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
import { COMPLAINT_CODES, COMPLAINT_TYPES, FOLLOW_UP_CODE, PAYOUT_DECISIONS, isComplaint, moneyDecision, typeCodes, typeLabel, type ComplaintGroup, type MoneyDecision } from "./complaint-types";
import { etDay, shiftDay } from "./hub-days";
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
const CLOSED_STATUS = ["SENT", "RESOLVED"];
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

export interface HubMessageRow {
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
  action: string | null;
  whoShouldPay: string | null;
  status: string;
  responseSentAt: Date | null;
}

export interface HubClaimRow {
  createdAt: Date;
  claimType: string;
  amazonDecision: string | null;
  amountCharged: number | null;
  amountSaved: number | null;
  storeIndex: number;
}

export const isBuyerMessage = (r: Pick<HubMessageRow, "channel" | "source" | "direction">): boolean => r.channel === HUB_CHANNEL && r.direction === "incoming" && r.source !== "screenshot";

const at = (r: Pick<HubMessageRow, "receivedAt" | "createdAt">): Date => r.receivedAt || r.createdAt;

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
/** A partial refund is booked as this share of the order until the real amount is recorded. */
export const PARTIAL_REFUND_SHARE = 0.3;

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

export type MoneyPartKey = MoneyDecision | "atoz_lost" | "chargeback_lost" | "claims_won";

export interface MoneyPart {
  key: MoneyPartKey;
  label: string;
  amount: number;
  /** Orders (or claims) behind the amount. */
  count: number;
  /** The buyer messages whose decision this is (none for claims), newest first. */
  messageIds: string[];
}

export interface MoneySide {
  total: number;
  /** The same figure for the period before; null when that period is not on record. */
  previous: number | null;
  parts: MoneyPart[];
  /** Decisions of this kind whose order total is not on record — not in the total. */
  unpriced: number;
}

export interface HubMoney {
  lost: MoneySide;
  saved: MoneySide;
  /** A-to-z and chargeback archive: records dated inside the period, and the newest record at all. */
  claims: { inPeriod: number; lastRecordDay: string | null };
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
  claims_won: "Claims won",
};
const LOST_ORDER: MoneyPartKey[] = ["full_refund", "partial_refund", "replacement", "atoz_lost", "chargeback_lost"];
const SAVED_ORDER: MoneyPartKey[] = ["declined", "amazon", "claims_won"];

interface MoneyEvent {
  day: string;
  side: "lost" | "saved";
  key: MoneyPartKey;
  /** null = the amount is not on record. */
  amount: number | null;
  /** The buyer message that carries the decision; null for a claim. */
  messageId: string | null;
  at: number;
}

/**
 * Every money event of the cases, one per order and kind:
 * - lost  — a sent decision to refund, partly refund or replace. The same
 *   decision repeated on a follow-up of the same order is one payout;
 * - saved — an order we answered with "no refund" or passed to Amazon, that
 *   has no payout and nothing still waiting. Its order total is the saving.
 */
export function moneyEvents(messages: HubMessageRow[], claims: HubClaimRow[], config: LossConfig): MoneyEvent[] {
  const events: MoneyEvent[] = [];
  const cases = new Map<string, HubMessageRow[]>();
  for (const m of messages) cases.set(caseKey(m), [...(cases.get(caseKey(m)) || []), m]);
  for (const list of cases.values()) {
    list.sort((a, b) => at(a).getTime() - at(b).getTime());
    const total = list.find((m) => typeof m.orderTotal === "number")?.orderTotal ?? null;
    const paid = new Set<MoneyDecision>();
    for (const m of list) {
      const decision = moneyDecision(m.action, m.whoShouldPay);
      if (!decision || !PAYOUT_DECISIONS.includes(decision) || !CLOSED_STATUS.includes(m.status) || paid.has(decision)) continue;
      paid.add(decision);
      const base = typeof m.orderTotal === "number" ? m.orderTotal : total;
      events.push({ day: etDay(at(m)), side: "lost", key: decision, amount: base === null ? null : payoutCost(decision, base, config), messageId: m.id, at: at(m).getTime() });
    }
    if (paid.size > 0) continue;
    if (list.some((m) => OPEN_STATUS.includes(m.status) && !m.responseSentAt)) continue;
    // The latest "we do not pay" decision of the case stands for it.
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      const decision = moneyDecision(m.action, m.whoShouldPay);
      if ((decision !== "declined" && decision !== "amazon") || !CLOSED_STATUS.includes(m.status)) continue;
      events.push({ day: etDay(at(m)), side: "saved", key: decision, amount: total, messageId: m.id, at: at(m).getTime() });
      break;
    }
  }
  for (const c of claims) {
    const day = etDay(c.createdAt);
    const lostKey: MoneyPartKey | null = c.claimType === "A_TO_Z" ? "atoz_lost" : c.claimType === "CHARGEBACK" ? "chargeback_lost" : null;
    const claim = { day, messageId: null, at: c.createdAt.getTime() };
    if (c.amazonDecision === "AGAINST_US" && lostKey) events.push({ ...claim, side: "lost", key: lostKey, amount: c.amountCharged });
    if (c.amazonDecision === "IN_OUR_FAVOR" || c.amazonDecision === "AMAZON_FUNDED") events.push({ ...claim, side: "saved", key: "claims_won", amount: c.amountSaved });
  }
  return events;
}

function moneySide(events: MoneyEvent[], side: "lost" | "saved", from: string, to: string): Omit<MoneySide, "previous"> {
  const order = side === "lost" ? LOST_ORDER : SAVED_ORDER;
  const parts: MoneyPart[] = [];
  let unpriced = 0;
  for (const key of order) {
    const mine = events.filter((e) => e.side === side && e.key === key && e.day >= from && e.day <= to);
    const priced = mine.filter((e) => typeof e.amount === "number");
    unpriced += mine.length - priced.length;
    if (!priced.length) continue;
    const messageIds = [...priced].sort((a, b) => b.at - a.at).map((e) => e.messageId).filter((id): id is string => id !== null);
    parts.push({ key, label: PART_LABEL[key], amount: priced.reduce((s, e) => s + (e.amount as number), 0), count: priced.length, messageIds: messageIds.slice(0, 20) });
  }
  return { total: parts.reduce((s, p) => s + p.amount, 0), parts, unpriced };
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
    medianReplyHours: number | null;
    prevMedianReplyHours: number | null;
    /** Replies due: sent ones plus buyers waiting past Amazon's 24 hours. */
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
  shipping: { rows: Array<{ service: string; services: string[]; count: number }>; unknown: number };
  series: SeriesBucket[];
  money: HubMoney;
  /** True when the row cap cut the read short — the figures are then a floor. */
  truncated: boolean;
}

interface Episode {
  day: string;
  /** Hours to our reply; null = the buyer is still waiting. */
  hours: number | null;
  overdue: boolean;
}

/** One wait per reply: every message a reply answered, timed from the oldest of them. */
function episodes(messages: HubMessageRow[], now: Date): Episode[] {
  const out: Episode[] = [];
  const groups = new Map<string, { oldest: number; sentAt: number | null }>();
  for (const m of messages) {
    const sentAt = m.responseSentAt ? m.responseSentAt.getTime() : null;
    if (sentAt === null && !OPEN_STATUS.includes(m.status)) continue; // closed without a reply: nothing to time
    const key = `${caseKey(m)}|${sentAt ?? "open"}`;
    const g = groups.get(key);
    const t = at(m).getTime();
    if (!g) groups.set(key, { oldest: t, sentAt });
    else g.oldest = Math.min(g.oldest, t);
  }
  for (const g of groups.values()) {
    const day = etDay(new Date(g.oldest));
    if (g.sentAt === null) out.push({ day, hours: null, overdue: now.getTime() - g.oldest >= RESPONSE_WINDOW_H * HOUR_MS });
    else out.push({ day, hours: Math.max(0, (g.sentAt - g.oldest) / HOUR_MS), overdue: false });
  }
  return out;
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function speedOf(list: Episode[]) {
  const replied = list.filter((e) => e.hours !== null).map((e) => e.hours as number);
  const due = replied.length + list.filter((e) => e.hours === null && e.overdue).length;
  const within24h = replied.filter((h) => h <= RESPONSE_WINDOW_H).length;
  return { replies: replied.length, medianReplyHours: median(replied), due, within24h, share24h: due ? within24h / due : null };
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
}

/** The orders of a set of messages: every reason named, and the product they are about. */
function casesOf(messages: HubMessageRow[]): Map<string, CaseFacts> {
  const out = new Map<string, CaseFacts>();
  for (const m of messages) {
    const key = caseKey(m);
    const c: CaseFacts = out.get(key) || { codes: new Set(), complaint: false, productKey: null, asin: null, title: null, productType: null, orderTotal: null, service: null };
    for (const code of typeCodes(m.problemType)) c.codes.add(code);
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
  const inStore = <T extends { storeIndex: number }>(r: T) => !input.storeIndex || r.storeIndex === input.storeIndex;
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

  const shipRows = new Map<string, { service: string; services: Set<string>; count: number }>();
  let shipUnknown = 0;
  for (const c of complaintCases) {
    if (!problemCodes(c).some((code) => COMPLAINT_TYPES[code].delivery)) continue;
    const service = cleanService(c.service);
    if (!service || !c.service) {
      shipUnknown++;
      continue;
    }
    const row = shipRows.get(service) || { service, services: new Set<string>(), count: 0 };
    row.services.add(c.service);
    row.count++;
    shipRows.set(service, row);
  }

  const eps = episodes(buyer, now);
  const curSpeed = speedOf(eps.filter((e) => e.day >= win.from && e.day <= win.to));
  const prevSpeed = speedOf(eps.filter((e) => e.day >= win.prevFrom && e.day <= win.prevTo));

  const events = moneyEvents(buyer, claims, config);
  const lost = moneySide(events, "lost", win.from, win.to);
  const saved = moneySide(events, "saved", win.from, win.to);
  const claimDays = claims.map((c) => etDay(c.createdAt));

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
    shipping: { rows: [...shipRows.values()].map((r) => ({ service: r.service, services: [...r.services], count: r.count })).sort((a, b) => b.count - a.count), unknown: shipUnknown },
    series: seriesOf(cur, win),
    money: {
      lost: { ...lost, previous: cmp(moneySide(events, "lost", win.prevFrom, win.prevTo).total) },
      saved: { ...saved, previous: cmp(moneySide(events, "saved", win.prevFrom, win.prevTo).total) },
      claims: { inPeriod: claimDays.filter((d) => d >= win.from && d <= win.to).length, lastRecordDay: claimDays.length ? claimDays.reduce((a, b) => (a > b ? a : b)) : null },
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
  whoShouldPay: true,
  status: true,
  responseSentAt: true,
} as const;

/**
 * Reads the two periods in three narrow selects (messages, the claims
 * archive, two settings). The message floor also covers the queue's 30-day
 * window, so "waiting now" is whole on a 7-day view.
 */
export async function loadHubDashboard(opts: { period?: unknown; store?: string | null; now?: Date } = {}): Promise<HubDashboardData> {
  const { prisma } = await import("@/lib/prisma");
  const now = opts.now ?? new Date();
  const period = normalizePeriod(opts.period);
  const storeIndex = parseStore(opts.store);
  const win = periodWindow(now, period);
  // An Eastern day begins after UTC midnight of the same date: UTC midnight is a safe floor.
  const floor = new Date(Math.min(Date.parse(`${win.prevFrom}T00:00:00Z`), now.getTime() - QUEUE_LOOKBACK_DAYS * DAY_MS));
  const byStore = storeIndex ? { storeIndex } : {};
  const [rows, claims, settings] = await Promise.all([
    prisma.buyerMessage.findMany({
      // `createdAt` (when the hub saved the row) is never earlier than the email's own date.
      where: { channel: HUB_CHANNEL, direction: "incoming", createdAt: { gte: floor }, ...byStore },
      select: HUB_MESSAGE_SELECT,
      orderBy: { createdAt: "desc" },
      take: HUB_DASHBOARD_ROW_CAP,
    }),
    prisma.atozzClaim.findMany({
      where: byStore,
      select: { createdAt: true, claimType: true, amazonDecision: true, amountCharged: true, amountSaved: true, storeIndex: true },
      orderBy: { createdAt: "desc" },
      take: CLAIM_CAP,
    }),
    prisma.setting.findMany({ where: { key: { in: ["cogs_percent", "replacement_label_cost"] } }, select: { key: true, value: true } }),
  ]);
  return buildHubDashboard({ rows, claims, config: lossConfigFrom(settings), now, period, storeIndex, truncated: rows.length >= HUB_DASHBOARD_ROW_CAP });
}
