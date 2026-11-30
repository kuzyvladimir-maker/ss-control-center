/**
 * Customer Hub history — every buyer message on record, newest first, with
 * the filters of the History tab and the drill-downs of the Dashboard.
 *
 * Database reads are bounded by calendar range and candidate count.
 */
import type { Prisma } from "@/generated/prisma/client";
import { COMPLAINT_TYPES, PAYOUT_DECISIONS, isComplaint, sentMoneyKind, typeCodes, typeLabel, type SentDecisionRow, type SentMoneyKind } from "./complaint-types";
import { HUB_CHANNEL, HUB_DASHBOARD_ROW_CAP, cleanProductTitle, parseStore } from "./hub-dashboard";
import { etDay, etDayStart, isDay, messageDate, messageDateWhere, shiftDay } from "./hub-days";
import { RESPONSE_WINDOW_H } from "./inbox-rules";

export const HISTORY_PAGE = 60;
export const HISTORY_PAGE_MAX = 100;
export const HISTORY_DEFAULT_DAYS = 30;
/** The widest range one request may ask for. */
export const HISTORY_MAX_DAYS = 400;

/** Every type that is a problem with the order, as one filter value. */
export const TYPE_PROBLEM = "problem";
export const TYPE_DELIVERY = "delivery";
export const HISTORY_CANDIDATE_CAP = 240;
const FOCUS_CHUNK = 200;
export type HistoryState = "waiting" | "answered" | "closed";
export type HistoryDecision = SentMoneyKind | "payout";
const STATES: HistoryState[] = ["waiting", "answered", "closed"];
const DECISIONS: HistoryDecision[] = ["full_refund", "partial_refund", "replacement", "declined", "amazon", "offer", "payout"];
const OPEN_STATUS = ["NEW", "ANALYZED"];
const SYNC_ANSWERED = ["auto_resolved_gmail_thread", "auto_resolved_our_reply_in_thread"];
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,127}(?![\s\S])/;

export class InvalidHistoryQuery extends Error {}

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
  /** One representative message per unit counted by a dashboard tile. */
  messageIds?: string[];
  focusLabel?: string;
}

export interface HistoryQuery extends HubHistoryFilter {
  from: string;
  to: string;
  storeIndex: number | null;
  cursor: { at: Date; id: string } | null;
  limit: number;
}

export function parseHistoryQuery(sp: URLSearchParams, now = new Date(), focus?: unknown): HistoryQuery {
  const today = etDay(now);
  let to = sp.get("to") ?? today;
  if (!isDay(to)) throw new InvalidHistoryQuery("Invalid history end date");
  let from = sp.get("from") ?? shiftDay(to, -(HISTORY_DEFAULT_DAYS - 1));
  if (!isDay(from)) throw new InvalidHistoryQuery("Invalid history start date");
  if (from > to) [from, to] = [to, from];
  to = to > today ? today : to;
  from = from > to ? to : from;
  let messageIds: string[] | undefined;
  if (focus !== undefined) {
    if (!Array.isArray(focus) || focus.length > HUB_DASHBOARD_ROW_CAP ||
        focus.some((id) => typeof id !== "string" || !MESSAGE_ID.test(id))) {
      throw new InvalidHistoryQuery("Invalid history message IDs");
    }
    messageIds = [...new Set(focus)];
  } else {
    const earliest = shiftDay(to, -(HISTORY_MAX_DAYS - 1));
    if (isDay(earliest) && from < earliest) from = earliest;
  }
  const rawType = sp.get("type") || "";
  const type = [TYPE_PROBLEM, TYPE_DELIVERY].includes(rawType.toLowerCase()) ? rawType.toLowerCase() : rawType.toUpperCase();
  // `status` is the public name of the filter; `state` is accepted too.
  const state = (sp.get("status") || sp.get("state")) as HistoryState | null;
  const decision = sp.get("decision") as HistoryDecision | null;
  const productType = sp.get("productType");
  const services = sp.getAll("service").map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const rawCursor = sp.get("cursor");
  const match = rawCursor?.match(/^(-?(?:0|[1-9]\d{0,15}))_(.+)$/);
  const cursorAt = new Date(Number(match?.[1]));
  const cursorId = match?.[2];
  if (rawCursor !== null && (sp.getAll("cursor").length !== 1 || match?.[0] !== rawCursor || !cursorId || !MESSAGE_ID.test(cursorId) || !Number.isFinite(cursorAt.getTime()))) {
    throw new InvalidHistoryQuery("Invalid history cursor");
  }
  const limit = Number(sp.get("limit"));
  return {
    from,
    to,
    q: (sp.get("q") || "").trim().slice(0, 80) || undefined,
    type: COMPLAINT_TYPES[type] || [TYPE_PROBLEM, TYPE_DELIVERY].includes(type) ? type : undefined,
    state: state && STATES.includes(state) ? state : undefined,
    decision: decision && DECISIONS.includes(decision) ? decision : undefined,
    productType: productType === "Frozen" || productType === "Dry" ? productType : undefined,
    services: services.length ? services : undefined,
    storeIndex: parseStore(sp.get("store")),
    cursor: cursorId ? { at: cursorAt, id: cursorId } : null,
    messageIds,
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, HISTORY_PAGE_MAX) : HISTORY_PAGE,
  };
}

/** Both date lanes use the same range and keyset cursor. */
function historyWhere(query: HistoryQuery, field?: "receivedAt" | "createdAt"): Prisma.BuyerMessageWhereInput {
  const start = etDayStart(query.from);
  const end = etDayStart(shiftDay(query.to, 1));
  const lane = (f: "receivedAt" | "createdAt"): Prisma.BuyerMessageWhereInput => ({
    ...(f === "createdAt" ? { receivedAt: null } : {}),
    [f]: { gte: start, lt: end },
    ...(query.cursor ? { OR: [{ [f]: { lt: query.cursor.at } }, { [f]: query.cursor.at, id: { lt: query.cursor.id } }] } : {}),
  });
  return {
    channel: HUB_CHANNEL, direction: "incoming",
    ...(query.messageIds ? {} : { source: { not: "screenshot" } }),
    ...(query.storeIndex === null ? {} : { storeIndex: query.storeIndex }),
    ...(query.productType ? { productType: query.productType } : {}),
    ...(query.services?.length ? { service: { in: query.services } } : {}),
    ...(field ? lane(field) : query.cursor ? { OR: [lane("receivedAt"), lane("createdAt")] } : messageDateWhere(start, end)),
  };
}

const historyState = (r: HistoryDbRow): HistoryState => {
  if (r.responseSentAt || (r.status === "RESOLVED" && SYNC_ANSWERED.includes(r.resolution ?? ""))) return "answered";
  return OPEN_STATUS.includes(r.status) ? "waiting" : "closed";
};

export function matchesHistory(row: HistoryDbRow, query: HistoryQuery, mailBuyer?: string): boolean {
  if (query.type) {
    const codes = typeCodes(row.problemType);
    const matchesType = query.type === TYPE_PROBLEM ? isComplaint(codes)
      : query.type === TYPE_DELIVERY ? codes.some((code) => COMPLAINT_TYPES[code].delivery)
      : codes.includes(query.type);
    if (!matchesType) return false;
  }
  if (query.state && historyState(row) !== query.state) return false;
  if (query.decision) {
    const decision = sentMoneyKind(row);
    if (query.decision === "payout" ? !decision || decision === "offer" || !PAYOUT_DECISIONS.includes(decision) : decision !== query.decision) return false;
  }
  const needle = query.q?.toLowerCase();
  return !needle || [row.customerName, mailBuyer, row.amazonOrderId, row.asin, row.product].some((value) => value?.toLowerCase().includes(needle));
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
  editedResponse: true,
  suggestedResponse: true,
  resolution: true,
  status: true,
  responseSentAt: true,
  responseSentVia: true,
} as const;

export interface HistoryDbRow extends SentDecisionRow {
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
  resolution: string | null;
  status: string;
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
  /** The verified sender or the channel where the reply was observed. */
  answeredBy: "agent" | "seller-central" | null;
  replyHours: number | null;
  orderTotal: number | null;
  decision: SentMoneyKind | null;
}

export function historyRow(r: HistoryDbRow, now: Date, mailBuyer?: string | null): HubHistoryRow {
  const received = messageDate(r);
  const state = historyState(r);
  const wait = r.responseSentAt && r.receivedAt ? (r.responseSentAt.getTime() - r.receivedAt.getTime()) / 3_600_000 : null;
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
    overdue: state === "waiting" && now.getTime() - received.getTime() > RESPONSE_WINDOW_H * 3_600_000,
    answeredAt: r.responseSentAt ? r.responseSentAt.toISOString() : null,
    answeredBy: r.responseSentAt && ["VPS_AGENT", "VPS_SCREEN_VERIFIED"].includes(r.responseSentVia ?? "") ? "agent"
      : r.responseSentAt && r.responseSentVia === "SELLER_CENTRAL" ? "seller-central" : null,
    replyHours: wait !== null && Number.isFinite(wait) && wait >= 0 ? wait : null,
    orderTotal: r.orderTotal,
    decision: sentMoneyKind(r),
  };
}

export interface HubHistoryPage {
  from: string;
  to: string;
  rows: HubHistoryRow[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
}

function newestFirst(a: HistoryDbRow, b: HistoryDbRow): number {
  return messageDate(b).getTime() - messageDate(a).getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export function pageHistoryCandidates(candidates: HistoryDbRow[], query: HistoryQuery, now: Date, buyerByOrder: ReadonlyMap<string, string> = new Map()): HubHistoryPage {
  const ordered = [...candidates].sort(newestFirst);
  const max = Math.min(ordered.length, HISTORY_CANDIDATE_CAP);
  const rows: HubHistoryRow[] = [];
  let i = 0;
  for (; i < max && rows.length < query.limit; i++) {
    const row = ordered[i];
    const buyer = row.amazonOrderId ? buyerByOrder.get(row.amazonOrderId) : undefined;
    if (matchesHistory(row, query, buyer)) rows.push(historyRow(row, now, buyer));
  }
  const last = ordered[i - 1];
  return {
    from: query.from, to: query.to, rows,
    // Resume after the last candidate inspected, even if the page found no matches.
    nextCursor: i < ordered.length && last ? `${messageDate(last).getTime()}_${last.id}` : null,
  };
}

export async function loadHubHistory(query: HistoryQuery, now = new Date()): Promise<HubHistoryPage> {
  const [{ prisma }, { mailInbox }] = await Promise.all([import("@/lib/prisma"), import("./mail-inbox")]);
  const readCandidates = async () => {
    if (query.messageIds) {
      const found: HistoryDbRow[] = [];
      for (let i = 0; i < query.messageIds.length; i += FOCUS_CHUNK) {
        const ids = query.messageIds.slice(i, i + FOCUS_CHUNK);
        const rows = await prisma.buyerMessage.findMany({
          where: { ...historyWhere(query), id: { in: ids } },
          select: HISTORY_SELECT,
          take: ids.length,
        });
        found.push(...rows);
      }
      return found;
    }
    // Each arm can use its own index. The merged prefix is the next page of
    // COALESCE(receivedAt, createdAt) without sorting or scanning results in JS past the cap.
    const lanes = await Promise.all((["receivedAt", "createdAt"] as const).map((field) => prisma.buyerMessage.findMany({
      where: historyWhere(query, field),
      select: HISTORY_SELECT,
      orderBy: [{ [field]: "desc" }, { id: "desc" }],
      take: HISTORY_CANDIDATE_CAP + 1,
    })));
    return lanes.flat().sort(newestFirst).slice(0, HISTORY_CANDIDATE_CAP + 1);
  };
  const [found, mail] = await Promise.all([readCandidates(), mailInbox(now).catch(() => null)]);
  // Amazon's relay often hides the buyer's name; the stored mail summary can fill it in.
  const buyerByOrder = new Map<string, string>();
  const orders = new Set(found.map((row) => row.amazonOrderId));
  for (const item of mail?.historyItems ?? []) {
    if (item.order && orders.has(item.order) && item.buyer && !buyerByOrder.has(item.order)) buyerByOrder.set(item.order, item.buyer);
  }
  return pageHistoryCandidates(found, query, now, buyerByOrder);
}
