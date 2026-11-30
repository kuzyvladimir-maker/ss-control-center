/**
 * Customer Hub history — every buyer message on record, newest first, with
 * the filters of the History tab and the drill-downs of the Dashboard.
 *
 * `parseHistoryQuery`, `historyWhere` and `historyRow` are pure (tested);
 * `loadHubHistory` reads one page: one narrow select of the messages and the
 * stored mail summary for buyer names the hub row lacks.
 */
import { COMPLAINT_CODES, COMPLAINT_TYPES, PAYOUT_DECISIONS, moneyDecision, typeCodes, typeLabel, type MoneyDecision } from "./complaint-types";
import { HUB_CHANNEL, cleanProductTitle, etDay, etDayStart, isDay, parseStore, shiftDay } from "./hub-dashboard";
import { RESPONSE_WINDOW_H } from "./inbox-rules";

export const HISTORY_PAGE = 60;
export const HISTORY_PAGE_MAX = 100;
export const HISTORY_DEFAULT_DAYS = 30;
/** The widest range one request may ask for. */
export const HISTORY_MAX_DAYS = 400;

/** Every type that is a problem with the order, as one filter value. */
export const TYPE_PROBLEM = "problem";
export type HistoryState = "waiting" | "answered" | "closed";
export type HistoryDecision = MoneyDecision | "payout";
const STATES: HistoryState[] = ["waiting", "answered", "closed"];
const DECISIONS: HistoryDecision[] = ["full_refund", "partial_refund", "replacement", "declined", "amazon", "payout"];
const OPEN_STATUS = ["NEW", "ANALYZED"];
const CLOSED_STATUS = ["SENT", "RESOLVED"];

/** What the History tab can be asked for; the Dashboard hands one over on a click. */
export interface HubHistoryFilter {
  /** Eastern calendar days, YYYY-MM-DD, both included. */
  from?: string;
  to?: string;
  /** Buyer name, order ID, ASIN or a word of the product title. */
  q?: string;
  /** A T-code (complaint-types.ts), or "problem": anything that went wrong with the order. */
  type?: string;
  state?: HistoryState;
  decision?: HistoryDecision;
  productType?: "Frozen" | "Dry";
  /** Shipping services exactly as stored. */
  services?: string[];
}

export interface HistoryQuery extends HubHistoryFilter {
  from: string;
  to: string;
  storeIndex: number | null;
  cursor: { at: Date; id: string } | null;
  limit: number;
}

export function parseHistoryQuery(sp: URLSearchParams, now = new Date()): HistoryQuery {
  const today = etDay(now);
  let to = isDay(sp.get("to")) ? (sp.get("to") as string) : today;
  let from = isDay(sp.get("from")) ? (sp.get("from") as string) : shiftDay(to, -(HISTORY_DEFAULT_DAYS - 1));
  if (from > to) [from, to] = [to, from];
  if (from < shiftDay(to, -(HISTORY_MAX_DAYS - 1))) from = shiftDay(to, -(HISTORY_MAX_DAYS - 1));
  const rawType = sp.get("type") || "";
  const type = rawType.toLowerCase() === TYPE_PROBLEM ? TYPE_PROBLEM : rawType.toUpperCase();
  // `status` is the public name of the filter; `state` is accepted too.
  const state = (sp.get("status") || sp.get("state")) as HistoryState | null;
  const decision = sp.get("decision") as HistoryDecision | null;
  const productType = sp.get("productType");
  const services = sp.getAll("service").map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const [cursorAt, cursorId] = (sp.get("cursor") || "").split("_");
  const cursorMs = Number(cursorAt);
  const limit = Number(sp.get("limit"));
  return {
    from,
    to,
    q: (sp.get("q") || "").trim().slice(0, 80) || undefined,
    type: COMPLAINT_TYPES[type] || type === TYPE_PROBLEM ? type : undefined,
    state: state && STATES.includes(state) ? state : undefined,
    decision: decision && DECISIONS.includes(decision) ? decision : undefined,
    productType: productType === "Frozen" || productType === "Dry" ? productType : undefined,
    services: services.length ? services : undefined,
    storeIndex: parseStore(sp.get("store")),
    cursor: cursorId && Number.isFinite(cursorMs) && cursorMs > 0 ? { at: new Date(cursorMs), id: cursorId } : null,
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, HISTORY_PAGE_MAX) : HISTORY_PAGE,
  };
}

type Where = Record<string, unknown>;
/** SQL `<>` and `NOT IN` skip NULLs; these keep them. */
const notIn = (field: string, values: string[]): Where => ({ OR: [{ [field]: null }, { [field]: { notIn: values } }] });
const notEq = (field: string, value: string): Where => ({ OR: [{ [field]: null }, { [field]: { not: value } }] });

/** The same reading of `action` / `whoShouldPay` as `moneyDecision`, as a filter. */
function decisionWhere(decision: HistoryDecision): Where {
  switch (decision) {
    case "payout":
      return { action: { in: PAYOUT_DECISIONS }, status: { in: CLOSED_STATUS } };
    case "full_refund":
    case "partial_refund":
    case "replacement":
      return { action: decision, status: { in: CLOSED_STATUS } };
    case "amazon":
      return { OR: [{ action: "redirect_amazon" }, { AND: [{ whoShouldPay: "amazon" }, notIn("action", PAYOUT_DECISIONS)] }] };
    case "declined":
      return {
        OR: [
          { AND: [{ action: "no_refund" }, notEq("whoShouldPay", "amazon")] },
          { AND: [{ whoShouldPay: "buyer" }, notIn("action", [...PAYOUT_DECISIONS, "redirect_amazon"])] },
        ],
      };
  }
}

/**
 * The Prisma filter of one history request. `mailOrders` are the orders whose
 * buyer name — known only to the mail summary — matches the search.
 */
export function historyWhere(query: HistoryQuery, mailOrders: string[] = []): Where {
  const and: Where[] = [
    // The email's own date; mail rows always carry it.
    { receivedAt: { gte: etDayStart(query.from), lt: etDayStart(shiftDay(query.to, 1)) } },
  ];
  if (query.storeIndex) and.push({ storeIndex: query.storeIndex });
  if (query.type) {
    const codes = query.type === TYPE_PROBLEM ? COMPLAINT_CODES.filter((c) => COMPLAINT_TYPES[c].group === "problem") : [query.type];
    // "T1" must not match "T10": the code alone, or as a part of "T4+T6".
    and.push({ OR: codes.flatMap((t) => [{ problemType: t }, { problemType: { startsWith: `${t}+` } }, { problemType: { endsWith: `+${t}` } }, { problemType: { contains: `+${t}+` } }]) });
  }
  if (query.state === "waiting") and.push({ status: { in: OPEN_STATUS }, responseSentAt: null });
  if (query.state === "answered") and.push({ responseSentAt: { not: null } });
  if (query.state === "closed") and.push({ status: { notIn: OPEN_STATUS }, responseSentAt: null });
  if (query.decision) and.push(decisionWhere(query.decision));
  if (query.productType) and.push({ productType: query.productType });
  if (query.services?.length) and.push({ service: { in: query.services } });
  if (query.q) {
    const q = query.q;
    and.push({
      OR: [{ customerName: { contains: q } }, { amazonOrderId: { contains: q } }, { asin: { contains: q } }, { product: { contains: q } }, ...(mailOrders.length ? [{ amazonOrderId: { in: mailOrders } }] : [])],
    });
  }
  if (query.cursor) and.push({ OR: [{ receivedAt: { lt: query.cursor.at } }, { receivedAt: query.cursor.at, id: { lt: query.cursor.id } }] });
  return { channel: HUB_CHANNEL, direction: "incoming", source: { not: "screenshot" }, AND: and };
}

export const HISTORY_SELECT = {
  id: true,
  createdAt: true,
  receivedAt: true,
  storeIndex: true,
  customerName: true,
  amazonOrderId: true,
  orderTotal: true,
  product: true,
  asin: true,
  productType: true,
  problemType: true,
  action: true,
  whoShouldPay: true,
  status: true,
  responseSentAt: true,
  responseSentVia: true,
} as const;

export interface HistoryDbRow {
  id: string;
  createdAt: Date;
  receivedAt: Date | null;
  storeIndex: number;
  customerName: string | null;
  amazonOrderId: string | null;
  orderTotal: number | null;
  product: string | null;
  asin: string | null;
  productType: string | null;
  problemType: string | null;
  action: string | null;
  whoShouldPay: string | null;
  status: string;
  responseSentAt: Date | null;
  responseSentVia: string | null;
}

export interface HubHistoryRow {
  id: string;
  receivedAt: string;
  buyer: string | null;
  order: string | null;
  product: string | null;
  asin: string | null;
  productType: "Frozen" | "Dry" | null;
  /** T-codes and their plain names; empty when the message is not typed. */
  types: Array<{ code: string; label: string }>;
  state: HistoryState;
  /** Still waiting past Amazon's 24 hours. */
  overdue: boolean;
  answeredAt: string | null;
  /** Who sent the reply: the VPS agent, or a person in Seller Central. */
  answeredBy: "agent" | "hand" | null;
  replyHours: number | null;
  orderTotal: number | null;
  decision: MoneyDecision | null;
}

export function historyRow(r: HistoryDbRow, now: Date, mailBuyer?: string | null): HubHistoryRow {
  const received = r.receivedAt || r.createdAt;
  const state: HistoryState = r.responseSentAt ? "answered" : OPEN_STATUS.includes(r.status) ? "waiting" : "closed";
  // A decision counts once the reply carrying it has gone out.
  const decision = CLOSED_STATUS.includes(r.status) ? moneyDecision(r.action, r.whoShouldPay) : null;
  return {
    id: r.id,
    receivedAt: received.toISOString(),
    buyer: r.customerName || mailBuyer || null,
    order: r.amazonOrderId,
    product: cleanProductTitle(r.product),
    asin: r.asin,
    productType: r.productType === "Frozen" || r.productType === "Dry" ? r.productType : null,
    types: typeCodes(r.problemType).map((code) => ({ code, label: typeLabel(code) })),
    state,
    overdue: state === "waiting" && now.getTime() - received.getTime() >= RESPONSE_WINDOW_H * 3_600_000,
    answeredAt: r.responseSentAt ? r.responseSentAt.toISOString() : null,
    answeredBy: r.responseSentAt ? (r.responseSentVia === "VPS_AGENT" ? "agent" : "hand") : null,
    replyHours: r.responseSentAt ? Math.max(0, (r.responseSentAt.getTime() - received.getTime()) / 3_600_000) : null,
    orderTotal: r.orderTotal,
    decision,
  };
}

export interface HubHistoryPage {
  from: string;
  to: string;
  rows: HubHistoryRow[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
}

export async function loadHubHistory(query: HistoryQuery, now = new Date()): Promise<HubHistoryPage> {
  const [{ prisma }, { mailInbox }] = await Promise.all([import("@/lib/prisma"), import("./mail-inbox")]);
  // Amazon's relay email often hides the buyer's name; the mail summary has it, by order.
  const buyerByOrder = new Map<string, string>();
  try {
    for (const item of (await mailInbox(now)).historyItems) if (item.order && item.buyer && !buyerByOrder.has(item.order)) buyerByOrder.set(item.order, item.buyer);
  } catch {
    // Names are a convenience; the list stands without them.
  }
  const needle = query.q?.toLowerCase();
  const mailOrders = needle ? [...buyerByOrder.entries()].filter(([, buyer]) => buyer.toLowerCase().includes(needle)).map(([order]) => order) : [];
  const found = await prisma.buyerMessage.findMany({
    where: historyWhere(query, mailOrders),
    select: HISTORY_SELECT,
    orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
  });
  const page = found.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    from: query.from,
    to: query.to,
    rows: page.map((r) => historyRow(r, now, r.amazonOrderId ? buyerByOrder.get(r.amazonOrderId) : null)),
    nextCursor: found.length > query.limit && last?.receivedAt ? `${last.receivedAt.getTime()}_${last.id}` : null,
  };
}
