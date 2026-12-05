import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { SendMode } from "./cs-tasks";

export interface ApprovalEvent {
  cardId: string;
  version: number;
  at: string;
  action: "approve" | "send_mode";
  mode: SendMode | null;
  outcome: "submitted" | "accepted" | "rejected";
  reason?: string;
}

export interface ApprovalAttempt {
  key: string;
  event: ApprovalEvent;
}

const prefix = (messageId: string) => `cs_approval_event:v1:${messageId}:`;
type Store = Pick<typeof prisma, "setting">;

export async function beginApproval(cardId: string, action: ApprovalEvent["action"], mode: SendMode | undefined, db = prisma): Promise<ApprovalAttempt | undefined> {
  const card = await db.csCard.findUnique({ where: { id: cardId }, select: { buyerMessageId: true, version: true } });
  if (!card) return;
  const at = new Date().toISOString();
  const event: ApprovalEvent = { cardId, version: card.version, at, action, mode: mode ?? null, outcome: "submitted" };
  const key = prefix(card.buyerMessageId) + at + ":" + randomUUID();
  const value = JSON.stringify(event);
  try {
    await db.setting.create({ data: { key, value } });
  } catch (error) {
    const saved = await db.setting.findUnique({ where: { key }, select: { value: true } });
    if (saved?.value !== value) throw error;
  }
  return { key, event };
}

// A success is written in the SEND transaction. A later failure preparing the
// HTTP response must never turn that durable success into a rejected approval.
export async function finishApproval(db: Store, attempt: ApprovalAttempt | undefined, reason?: string) {
  if (!attempt) return;
  const { key, event } = attempt;
  const value = JSON.stringify(reason ? { ...event, outcome: "rejected", reason } : { ...event, outcome: "accepted" });
  const result = await db.setting.updateMany({
    where: { key, value: JSON.stringify(event) },
    data: { value },
  });
  if (!reason && !result.count) {
    const saved = await db.setting.findUnique({ where: { key }, select: { value: true } });
    if (saved?.value !== value) throw new Error("The approval record changed — refresh the case");
  }
  return result;
}

/** A lost transaction acknowledgement can reach the route as an error after commit. */
export async function rejectOrRecoverApproval(db: Store, attempt: ApprovalAttempt | undefined, error: unknown) {
  if (!attempt) return false;
  const result = await finishApproval(db, attempt, approvalRejection(error));
  if (result?.count) return false;
  const saved = await db.setting.findUnique({ where: { key: attempt.key }, select: { value: true } });
  return saved?.value === JSON.stringify({ ...attempt.event, outcome: "accepted" });
}

export function approvalRejection(error: unknown): string {
  const text = error instanceof Error ? error.message : "";
  if (/out of date|newer|facts changed|refresh the case|text changed|latest|replaced this/i.test(text)) return "The case or draft changed.";
  if (/re-checked|data source|evidence/i.test(text)) return "The supporting facts could not be verified.";
  if (/switched off/i.test(text)) return "Automatic sending was switched off.";
  if (/refund|offers money/i.test(text)) return "The proposed refund still required authorization.";
  if (/already|working on this reply|unknown|closed/i.test(text)) return "An existing decision or send prevented another approval.";
  return "The request could not be completed.";
}

export async function approvalHistory(messageId: string, db: Store = prisma): Promise<ApprovalEvent[]> {
  const rows = await db.setting.findMany({ where: { key: { startsWith: prefix(messageId) } }, orderBy: { key: "desc" }, select: { value: true }, take: 25 });
  return rows.map(row => {
    const event = JSON.parse(row.value);
    if (!event || typeof event.cardId !== "string" || !Number.isInteger(event.version) ||
        !Number.isFinite(Date.parse(event.at)) || !["approve", "send_mode"].includes(event.action) ||
        !["submitted", "accepted", "rejected"].includes(event.outcome) || ![null, "auto", "manual"].includes(event.mode) ||
        (event.reason !== undefined && typeof event.reason !== "string")) throw new Error("Invalid approval history entry");
    return event as ApprovalEvent;
  });
}
