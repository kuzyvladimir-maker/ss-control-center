import {
  SEND_APPROVAL_TTL_H,
  SEND_CLAIM_MAX_MIN,
  SEND_PERMIT_TTL_S,
  bodyHash,
  claimMark,
  claimTokenOf,
  readPermit,
  sendTransportEnabled,
  verifySentEvidence,
  type IssuedPermit,
} from "./send-verification";
import { assertCardDecisionEvidence, assertGeneratedDecisionEvidence } from "./decision-send-gate";
import { assertSendPolicy } from "./reply-policy";
import { approvedCaseKey } from "./send-target";
import { finishApproval, type ApprovalAttempt } from "./approval-history";
import { isCaseKey } from "./gmail-parser";
import { assertActiveCsStore, ACTIVE_CS_STORES } from "./config";
import { assertReplyCurrent, caseEvidence, loadQueueSources, newerBuyerMessages, ReplyOutdated } from "./case-queue";
/**
 * Customer Hub VPS agent tasks (SEND / LOOKUP / INBOX_SCAN) — queue, claim, complete.
 * One task = one attempt. An UNKNOWN send result is never re-queued; the
 * agent only reads the thread back (AGENTS.md §7). Tasks for store N are
 * returned only when the caller names store N, so the VPS of one Amazon
 * account never sees another account's work.
 *
 * A SEND task carries the owner's choice of who sends (2026-11-29):
 * QUEUED with `payload.sendMode = "auto"`, approved in his browser session =
 * the VPS sender takes it; MANUAL = he pastes it himself. Anything else —
 * a MANUAL task, a QUEUED task approved before auto-send existed, or one
 * approved by an agent — is never listed to, claimable by, or permitted to an
 * executor.
 *
 * Every conditional write names the row's `updatedAt` as read: any change in
 * between (a claim, a permit, a renewal, a cancellation) makes it fail rather
 * than overwrite.
 */
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";

type Msg = NonNullable<Awaited<ReturnType<typeof prisma.buyerMessage.findUnique>>>;
type Task = NonNullable<Awaited<ReturnType<typeof prisma.csTask.findUnique>>>;

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);

export type SendMode = "auto" | "manual";
export function assertSendTarget(mode: SendMode, orderId: string | null, caseKey?: unknown) {
  if (mode === "auto" && !orderId && !isCaseKey(caseKey)) throw new Error("The Amazon conversation could not be identified. Refresh and try again, or choose manual sending.");
}
const STATUS_OF: Record<SendMode, "QUEUED" | "MANUAL"> = { auto: "QUEUED", manual: "MANUAL" };
/** The owner's approval made in the command center, as `approvedBy` records it. */
const HUB_APPROVAL = "owner via hub:";
/** One newline style, so the hash of the approved text equals the hash of what the reply field reads back. */
export const normalizeBody = (s: string) => s.replace(/\r\n?/g, "\n").trim();

const parseResult = (raw: string | null): Record<string, unknown> => {
  try {
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const payloadOf = (t: { payloadJson: string }) => parseResult(t.payloadJson);

/**
 * The owner explicitly chose "send automatically" for this text, in his own
 * browser session. A task without that mark is his to send, whatever its status.
 */
export function isAutoSend(t: { kind: string; status: string; payloadJson: string; approvedBy: string | null }): boolean {
  return t.kind === "SEND" && t.status !== "MANUAL" && payloadOf(t).sendMode === "auto" && Boolean(t.approvedBy?.startsWith(HUB_APPROVAL));
}
export const sendModeOf = (t: { kind: string; status: string; payloadJson: string; approvedBy: string | null }): SendMode => (isAutoSend(t) ? "auto" : "manual");

const approvalFresh = (t: { kind: string; approvedAt: Date | null }, now = Date.now()) =>
  t.kind !== "SEND" || Boolean(t.approvedAt && now - t.approvedAt.getTime() < SEND_APPROVAL_TTL_H * 3600_000);
export const approvalExpired = (t: { kind: string; approvedAt: Date | null }) => !approvalFresh(t);

/**
 * The buyer's name as Seller Central shows it. Amazon's relay email often
 * hides it from the hub row; the mail history has it. The sender finds the
 * thread by this name and the exact order number, so a reply without a name
 * cannot be sent automatically.
 */
async function buyerNameOf(m: Msg): Promise<string | null> {
  if (m.customerName?.trim()) return m.customerName.trim();
  try {
    return caseEvidence(m, await loadQueueSources()).buyer?.trim() || null;
  } catch {
    return null;
  }
}

async function sendPayload(m: Msg, body: string, mode: SendMode, attachments: string[] = [], buyerName: string | null = m.customerName) {
  const caseKey = mode === "auto" && !m.amazonOrderId ? await approvedCaseKey(m) : undefined;
  assertSendTarget(mode, m.amazonOrderId, caseKey);
  return JSON.stringify({
    body,
    caseKey,
    attachments,
    buyerName,
    sendMode: mode,
    // What this reply answers. The sender compares it with the LAST buyer
    // message it reads in the live thread: a follow-up the hub has not seen
    // yet stops the send at the screen.
    answers: { messageId: m.id, receivedAt: (m.receivedAt || m.createdAt).toISOString(), text: buyerWords(m.customerMessage) },
    instructionsRu: m.amazonOrderId
      ? "Открыть Seller Central ТОЛЬКО на VPS этого аккаунта → Buyer-Seller Messaging → найти заказ по номеру. Сверить номер заказа и имя покупателя; убедиться, что после последнего сообщения покупателя нашего ответа ещё нет. Вставить текст как есть, приложить файлы, Send, скриншот отправленного сообщения. Если результат неясен — НЕ отправлять повторно, только проверить переписку."
      : "В Seller Central на VPS этого аккаунта сверьте идентификатор переписки из уведомления Amazon, покупателя и его последнее сообщение. Отправьте одобренный текст один раз и проверьте переписку.",
  });
}

/** The buyer's own words from the relay email: no "View Message" tail, one space between words. */
export function buyerWords(text: string | null | undefined): string {
  return (text || "")
    .replace(/\s*View Message\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

type SendStore = Pick<typeof prisma, "buyerMessage" | "csTask">;

export async function replaceEarlierSends(m: Msg, payloadJson: string, keepId: string | undefined, db: SendStore) {
  const caseKey = parseResult(payloadJson).caseKey;
  const siblings = !m.amazonOrderId && m.gmailThreadId
    ? await db.buyerMessage.findMany({where: {storeIndex: m.storeIndex, amazonOrderId: null, gmailThreadId: m.gmailThreadId}, select: {id: true}})
    : [];
  const scope = m.amazonOrderId ? {amazonOrderId: m.amazonOrderId} : {
    amazonOrderId: null,
    OR: [{buyerMessageId: {in: [m.id, ...siblings.map(s => s.id)]}},
      ...(isCaseKey(caseKey) ? [{payloadJson: {contains: `"caseKey":"${caseKey}"`}}] : [])],
  };
  const where = {kind: "SEND", storeIndex: m.storeIndex, ...scope, ...(keepId ? {id: {not: keepId}} : {})};
  const active = await db.csTask.findMany({where: {...where, status: {in: ["CLAIMED", "UNKNOWN", "FAILED", "BLOCKED", "QUEUED", "MANUAL"]}}});
  const unresolved = active.find(t => !["QUEUED", "MANUAL"].includes(t.status) && !nothingSent(t));
  if (unresolved) throw Error(`Prior send ${unresolved.id} is unresolved; verify the thread before any new attempt`);
  const received = (m.receivedAt || m.createdAt).getTime();
  if (active.some(t => {
    const answers = payloadOf(t).answers as {receivedAt?: string} | undefined;
    return t.buyerMessageId !== m.id && Date.parse(answers?.receivedAt || "") >= received;
  })) throw new ReplyOutdated("A newer buyer message already has an approved reply in this conversation");
  await db.csTask.updateMany({where: {...where, status: {in: ["QUEUED", "MANUAL"]}},
    data: {status: "CANCELLED", error: "Replaced by a newer approved reply"}});
}

export async function enqueueSendTask(
  m: Msg,
  opts: {
    approvedBy: string;
    cardId?: string | null;
    attachments?: string[];
    ownerRefundAuthorized?: boolean;
    /** Not given = the owner sends it himself: nothing becomes automatic by default. */
    sendMode?: SendMode;
    /** The text the owner had on his screen when he approved. The task carries exactly this, or the approval fails. */
    expectedBody?: string;
    approvalAttempt?: ApprovalAttempt;
    cardDecision?: { status: string; updatedAt: Date; comment: string | null };
  }
) {
  const mode: SendMode = opts.sendMode ?? "manual";
  const status = STATUS_OF[mode];
  assertActiveCsStore(m.storeIndex);
  const existingCard = opts.cardId ? await prisma.csCard.findUnique({ where: { id: opts.cardId } }) : null;
  if (opts.cardId && !opts.cardDecision) assertCardDecisionEvidence(m, existingCard);
  const existingCardDraftSource = (() => {
    try {
      return existingCard ? (JSON.parse(existingCard.cardJson) as { draftSource?: string }).draftSource : null;
    } catch {
      return null;
    }
  })();
  if (!m.editedResponse && existingCardDraftSource !== "owner_revision") assertGeneratedDecisionEvidence(m.caseDataJson);
  const body = normalizeBody(m.editedResponse || m.suggestedResponse || "");
  if (!body) throw new Error("No reply text to send");
  if (opts.expectedBody !== undefined && normalizeBody(opts.expectedBody) !== body) throw new Error("The reply text changed while it was being approved — refresh the case and approve again");
  if (!opts.approvedBy.startsWith("owner")) throw new Error("Explicit owner send instruction required");
  if (mode === "auto" && !opts.approvedBy.startsWith(HUB_APPROVAL)) throw new Error("Automatic sending is approved only in the command center, in the owner's own session");
  assertSendPolicy(body, m.orderTotal, opts.ownerRefundAuthorized);
  if (m.status === "RESOLVED") throw new Error("Case already closed in Amazon");
  // Never approve a reply written before the buyer's latest message.
  const newer = await newerBuyerMessages(m);
  if (newer.length) throw new Error("The buyer wrote again after this card was written — the hub is preparing a new card for the new message; decide on that one");
  if (m.responseSentAt) throw new Error(`Already sent ${m.responseSentAt.toISOString()}`);
  const idempotencyKey = `send:${m.id}:${sha(body)}`;
  const payloadJson = await sendPayload(m, body, mode, opts.attachments, await buyerNameOf(m));
  return prisma.$transaction(async tx => {
    // Commit the owner's exact choice, the card and the SEND together. If the
    // database commits but its response is lost, nothing outside can undo it.
    if (opts.cardDecision) {
      const { status: readStatus, updatedAt, comment } = opts.cardDecision;
      if (!opts.cardId) throw new Error("Card ID is required for an approval");
      const taken = await tx.csCard.updateMany({
        where: { id: opts.cardId, buyerMessageId: m.id, status: readStatus, updatedAt },
        data: { status: "APPROVED", decision: "approve", decidedAt: new Date(), ownerComment: comment },
      });
      if (taken.count !== 1) throw new Error("This card changed while you were deciding — refresh the case and decide again");
      assertCardDecisionEvidence(m, await tx.csCard.findUnique({ where: { id: opts.cardId } }));
      const updated = await tx.buyerMessage.updateMany({
        where: { id: m.id, updatedAt: m.updatedAt, status: m.status, responseSentAt: null },
        data: { caseStage: "QUEUED_SEND", editedResponse: m.editedResponse, editedResponseRu: m.editedResponseRu },
      });
      if (updated.count !== 1) throw new Error("The buyer message changed while you were deciding — refresh the case");
    } else {
      await tx.buyerMessage.update({ where: { id: m.id }, data: { caseStage: "QUEUED_SEND" } });
    }
    const existing = await tx.csTask.findUnique({ where: { idempotencyKey } });
    await replaceEarlierSends(m, payloadJson, existing?.id, tx);
    if (existing) {
      // Approving the same text again renews the approval (it expires after
      // SEND_APPROVAL_TTL_H), binds it to the card just approved and sets who
      // sends. Not when an executor holds it, already sent it, or left an
      // unknown result: saying "approved" there would promise a send that
      // cannot happen.
      if (existing.status === "SENT_VERIFIED") throw new Error("This exact reply was already sent");
      if (existing.status === "CLAIMED") throw new Error("The VPS agent is working on this reply right now — wait for its report");
      const renewable = ["QUEUED", "MANUAL", "CANCELLED"].includes(existing.status) || nothingSent(existing);
      if (!renewable) throw new Error("The result of an earlier send of this text is unknown — check the thread in Seller Central first");
      const renewed = await tx.csTask.updateMany({
        where: { id: existing.id, status: existing.status, updatedAt: existing.updatedAt },
        data: { status, payloadJson, cardId: opts.cardId ?? existing.cardId, approvedBy: opts.approvedBy, approvedAt: new Date(), claimedBy: null, claimedAt: null, completedAt: null, resultJson: null, error: null },
      });
      if (renewed.count !== 1) throw new Error(`Send task ${existing.id} changed while it was being approved; check its state and approve again`);
      await finishApproval(tx, opts.approvalAttempt);
      return tx.csTask.findUniqueOrThrow({ where: { id: existing.id } });
    }
    const task = await tx.csTask.create({
      data: {
        kind: "SEND",
        status,
        storeIndex: m.storeIndex,
        amazonOrderId: m.amazonOrderId,
        buyerMessageId: m.id,
        cardId: opts.cardId ?? null,
        payloadJson,
        idempotencyKey,
        approvedBy: opts.approvedBy,
        approvedAt: new Date(),
      },
    });
    await finishApproval(tx, opts.approvalAttempt);
    return task;
  });
}

/** Unclassified preflight failures eventually need investigation. Known temporary UI failures keep the original approval. */
const MAX_NOT_ATTEMPTED = 6;
const SAFE_PHASES = ["preflight", "focus", "locate", "precheck"];
const TRANSIENT_UI_ERRORS = new Set([
  "UIA refused: reply_field", "UIA refused: message_text",
  "UIA WinRM command failed", "UIA WinRM command unavailable",
  "UIA request expired without a current result", "UIA reader is already in use",
  "screen_transport_busy", "field_center_not_hit_tested", "write_center_not_hit_tested", "send_center_not_hit_tested",
  "interrupted_attempt",
]);
const TECHNICAL_RETRY_SECONDS = [0, 60, 120, 300] as const;
/**
 * The approved text did not land in the reply field (or a screen step broke
 * after the paste was armed), the sender emptied the field and proved it
 * empty. The owner had to press "Try auto-send again" each time (15, 16 and
 * 18.12.2026: a hung clipboard helper on the VPS); his instruction of
 * 18.12.2026 is that an approved reply goes out without a second press. Such
 * an attempt is repeated on the same approval, this many attempts in all.
 */
export const MAX_FILL_ATTEMPTS = 4;
/** Failures of the screen or of the text entry — never a verdict about the conversation itself. */
const FILL_RETRY_ERRORS = new Set([
  ...TRANSIENT_UI_ERRORS,
  "readback_hash_mismatch", "clipboard_not_set", "clipboard_tool_failed", "clipboard_tool_timeout",
  "clear_focus_unproven", "type_focus_unproven", "type_progress_mismatch", "chrome_foreground_unproven", "CalledProcessError", "TimeoutExpired", "terminated",
]);
const fillRetryable = (error: string) => FILL_RETRY_ERRORS.has(error) || /^hands_(?:failed|timeout):[a-z]{1,10}$/.test(error);

function hasSendOrDraftEvidence(result: Record<string, unknown>) {
  const timings = result.timings;
  return Boolean(result.permit || result.permitIssued || result.permitWithdrawn || result.permitRequested ||
    result.sendIntent || result.sendClickedAt || result.sentVerification || result.leftResponseNeeded ||
    result.draftLeft || result.draftPossible ||
    (timings && typeof timings === "object" && ["permit_requested", "send", "verify"].some(key => key in timings)));
}

function retryAtMs(result: Record<string, unknown>): number | null {
  const ms = typeof result.retryAt === "string" ? Date.parse(result.retryAt) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function attemptCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
/** Phases up to the moment before the Send click: the text may have been typed, then cleared. */
const NOTHING_SENT_PHASES = [...SAFE_PHASES, "compose", "fill", "presend", "permit"];

/**
 * No Send click happened, on the record: the sender gave up before typing too
 * often (BLOCKED), or stopped at or before the reply field (FAILED with a
 * phase up to "presend") — and the hub had issued NO permit for that claim.
 * Once a permit was out, only the sender's word says the click did not
 * happen, so the attempt counts as unresolved until the thread or Amazon's
 * mail settles it. Legacy FAILED rows carry no phase and stay unresolved too.
 */
export function nothingSent(t: { status: string; resultJson: string | null }): boolean {
  if (t.status === "BLOCKED") return true;
  if (t.status !== "FAILED") return false;
  const r = parseResult(t.resultJson) as { phase?: string; sendClickedAt?: string | null; permitIssued?: unknown; permit?: unknown };
  return NOTHING_SENT_PHASES.includes(r.phase || "") && !r.sendClickedAt && !r.permitIssued && !r.permit;
}

const LIST_TASKS_LIMIT = 20;
const REPLY_DEADLINE_WINDOW_MS = 24 * 3600_000;
/** Safe retry delays (seconds) after consecutive NEVER-TYPED (`NOT_ATTEMPTED`) attempts. */
export const NOT_ATTEMPTED_RETRY_DELAYS_S = [120, 300, 600, 900] as const;

export function notAttemptedDelayedUntilMs(resultJson: string | null | undefined): number | null {
  const r = parseResult(resultJson ?? null);
  const scheduled = retryAtMs(r);
  if (scheduled !== null) return scheduled;
  const count = typeof r.notAttempted === "number" && Number.isInteger(r.notAttempted) ? r.notAttempted : 0;
  const atMs = typeof r.at === "string" ? Date.parse(r.at) : NaN;
  if (count < 1 || !Number.isFinite(atMs)) return null;
  const delaySec = NOT_ATTEMPTED_RETRY_DELAYS_S[Math.min(count - 1, NOT_ATTEMPTED_RETRY_DELAYS_S.length - 1)];
  return atMs + delaySec * 1000;
}

export async function listTasks(storeIndex: number, kind?: string, db = prisma, now = Date.now()) {
  if (kind === "INBOX_SCAN" || !(await sendTransportEnabled(db))) return [];
  assertActiveCsStore(storeIndex);
  if (kind && kind !== "SEND") {
    return db.csTask.findMany({
      where: { storeIndex, status: "QUEUED", kind },
      orderBy: { createdAt: "asc" },
      take: LIST_TASKS_LIMIT,
    });
  }
  // A stale approval is never executed: the owner approves again. Filtered
  // in the query, so expired tasks cannot crowd fresh ones out of the page.
  const cutoff = new Date(now - SEND_APPROVAL_TTL_H * 3600_000);
  const send = { kind: "SEND", approvedAt: { gte: cutoff } };
  const rows = await db.csTask.findMany({
    where: { storeIndex, status: "QUEUED", ...(kind === "SEND" ? send : { OR: [send, { kind: "LOOKUP" }] }) },
    orderBy: { createdAt: "asc" },
  });
  // Only replies the owner himself marked "send automatically".
  const eligible = rows.filter((t) => t.kind !== "SEND" || isAutoSend(t));
  if (eligible.length <= 1) return eligible;

  const messageIds = [...new Set(eligible.filter((t) => t.kind === "SEND").map((t) => t.buyerMessageId))];
  const messages = await db.buyerMessage.findMany({
    where: { id: { in: messageIds } },
    select: { id: true, receivedAt: true, createdAt: true },
  });
  const deadlineByMessageId = new Map<string, number>();
  for (const m of messages) {
    const base = m.receivedAt ?? m.createdAt;
    if (base instanceof Date && Number.isFinite(base.getTime())) {
      deadlineByMessageId.set(m.id, base.getTime() + REPLY_DEADLINE_WINDOW_MS);
    }
  }
  const priority = (t: (typeof eligible)[number]) => {
    if (t.kind !== "SEND") return 1;
    return (notAttemptedDelayedUntilMs(t.resultJson) ?? 0) > now ? 2 : 0;
  };
  const deadlineOf = (t: (typeof eligible)[number]) =>
    deadlineByMessageId.get(t.buyerMessageId) ?? Number.POSITIVE_INFINITY;

  eligible.sort((a, b) => {
    const rank = priority(a) - priority(b);
    if (rank !== 0) return rank;
    if (a.kind === "SEND" && deadlineOf(a) !== deadlineOf(b)) return deadlineOf(a) - deadlineOf(b);
    const createdDiff = a.createdAt.getTime() - b.createdAt.getTime();
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });
  return eligible.slice(0, LIST_TASKS_LIMIT);
}

export async function hasQueuedAutoSendTasks(db = prisma): Promise<boolean> {
  for (const storeIndex of ACTIVE_CS_STORES) {
    if ((await listTasks(storeIndex, "SEND", db)).length > 0) return true;
  }
  return false;
}

/**
 * The task still stands for what the owner approved: the case's reply text is
 * the task's text, and the card it was approved on is still the latest card
 * of the message and still APPROVED. A rebuilt card, a rework or an edit of
 * the reply after the approval makes the task stale.
 */
async function assertTaskCurrent(t: Task, m: Msg, db: typeof prisma) {
  if (t.storeIndex !== m.storeIndex || (t.amazonOrderId ?? null) !== (m.amazonOrderId ?? null)) throw new ReplyOutdated("the case’s Amazon target changed after the approval");
  if (!t.amazonOrderId) {
    const payload = payloadOf(t);
    const answers = payload.answers as {messageId?: string; text?: string} | undefined;
    if (!isCaseKey(payload.caseKey) || payload.buyerName !== m.customerName || !m.customerName ||
        answers?.messageId !== m.id || !answers.text || answers.text !== buyerWords(m.customerMessage))
      throw new ReplyOutdated("the approved Amazon conversation no longer matches the buyer message");
  }
  if (normalizeBody(m.editedResponse || m.suggestedResponse || "") !== String(payloadOf(t).body)) throw new ReplyOutdated("the reply text of the case changed after the approval");
  if (!t.cardId) throw new ReplyOutdated("the send task is not bound to an approved card");
  const latest = await db.csCard.findFirst({ where: { buyerMessageId: t.buyerMessageId }, orderBy: { version: "desc" }, select: { id: true, status: true } });
  if (!latest || latest.id !== t.cardId || latest.status !== "APPROVED") throw new ReplyOutdated("a newer card replaced the approved one");
}

const VPS_LABEL = /^[A-Za-z0-9._-]{1,40}$/;

export async function claimTask(taskId: string, vps: string, db=prisma, assertOpen: (m: Msg) => Promise<unknown> = assertReplyCurrent) {
  // The label is part of "<label>#<token>": it must not be able to carry a "#".
  if (!VPS_LABEL.test(vps)) throw Error("vps must be a plain label (letters, digits, dot, dash, underscore)");
  const target=await db.csTask.findUniqueOrThrow({where:{id:taskId}});
  if(!(await sendTransportEnabled(db)))throw Error("Execution blocked: send transport is switched off; work retained, no automatic retry");
  if(!approvalFresh(target))throw Error(`Execution blocked: approval is older than ${SEND_APPROVAL_TTL_H} h; the owner must approve again`);
  if(target.kind==="INBOX_SCAN")throw Error("Legacy inbox scanning is permanently disabled");
  const previous = parseResult(target.resultJson);
  if (target.kind === "SEND") {
    if (!isAutoSend(target)) throw Error("Execution blocked: the owner did not approve this reply for automatic sending");
    if ((retryAtMs(previous) ?? 0) > Date.now()) throw Error("The next automatic send attempt is not due yet");
    // The case may have been answered by hand since the approval, the buyer
    // may have written again, the card may have been rebuilt: check before
    // anyone touches the VPS.
    const m = await db.buyerMessage.findUnique({ where: { id: target.buyerMessageId } });
    try {
      if (!m) throw new ReplyOutdated("buyer message not found");
      await assertOpen(m);
      await assertTaskCurrent(target, m, db);
    } catch (e) {
      // A database or mail read can fail temporarily. Only confirmed changes retire an approval.
      if (!(e instanceof ReplyOutdated)) throw e;
      const why = e.message;
      await db.csTask.updateMany({ where: { id: taskId, status: "QUEUED", updatedAt: target.updatedAt }, data: { status: "CANCELLED", error: `Not claimed: ${why}` } });
      throw new Error(`Execution blocked: case is no longer open (${why})`);
    }
  }
  // One token per claim: a late report from an earlier claim of the same task
  // cannot complete or requeue this one.
  const claimToken = randomUUID();
  const res = await db.csTask.updateMany({
    where: { id: taskId, kind: { not: "INBOX_SCAN" }, status: "QUEUED", storeIndex: { in: ACTIVE_CS_STORES }, updatedAt: target.updatedAt },
    data: { status: "CLAIMED", claimedBy: `${vps}#${claimToken}`, claimedAt: new Date(), resultJson: JSON.stringify({ notAttempted: previous.notAttempted ?? 0, technicalAttempts: previous.technicalAttempts ?? 0, fillAttempts: attemptCount(previous.fillAttempts) }) },
  });
  if (res.count !== 1) throw new Error(`Task ${taskId} is not QUEUED (already claimed, changed or finished)`);
  return { ...(await db.csTask.findUnique({ where: { id: taskId } })), claimToken };
}

/** The permit issued for the CURRENT claim of the task, if any. */
function permitOfClaim(task: { claimedBy: string | null; resultJson: string | null }): IssuedPermit | null {
  const token = claimTokenOf(task.claimedBy);
  const permit = readPermit(task.resultJson);
  return permit && token && permit.claim === claimMark(token) ? permit : null;
}

/**
 * The last gate before the Send click. The executor calls it with the reply
 * already in the field and read back; the hub answers once per claim, and only
 * while the owner's switch is on, the reply is his explicit "send
 * automatically", the approval is fresh, the order and the text are the
 * approved ones, the approved card is still the latest and the case is still
 * open with no newer buyer message. A refusal means: clear the field, report
 * FAILED.
 *
 * The switch is read again after the permit is written: if the owner turned
 * auto-send off in between, the permit is withdrawn and refused. A permit
 * already handed out lives SEND_PERMIT_TTL_S — that is how long a Send can
 * outlive the switch.
 */
export async function issueSendPermit(taskId: string, claimToken: string, orderId: string | null, bodySha256: string, db = prisma, assertOpen: (m: Msg) => Promise<unknown> = assertReplyCurrent, caseKey?: string) {
  const refuse = (why: string) => new Error(`Permit refused: ${why}`);
  const t = await db.csTask.findUnique({ where: { id: taskId } });
  if (!t || t.kind !== "SEND") throw refuse("no such send task");
  if (!(await sendTransportEnabled(db))) throw refuse("auto-send is switched off");
  if (t.status !== "CLAIMED" || !claimToken || claimTokenOf(t.claimedBy) !== claimToken) throw refuse("this is not the current claim of the task");
  if (!isAutoSend(t)) throw refuse("the owner did not approve this reply for automatic sending");
  if (!approvalFresh(t)) throw refuse(`the approval is older than ${SEND_APPROVAL_TTL_H} h`);
  if (!t.claimedAt || Date.now() - t.claimedAt.getTime() > SEND_CLAIM_MAX_MIN * 60_000) throw refuse(`the claim is older than ${SEND_CLAIM_MAX_MIN} min`);
  if (t.amazonOrderId) {
    if (t.amazonOrderId !== orderId || caseKey !== undefined) throw refuse("the order is not the approved one");
  } else if (orderId !== null || !isCaseKey(caseKey) || payloadOf(t).caseKey !== caseKey) {
    throw refuse("the conversation is not the approved one");
  }
  if (bodyHash(String(payloadOf(t).body)) !== bodySha256) throw refuse("the text is not the approved one");
  if (permitOfClaim(t)) throw refuse("a permit was already issued for this claim");
  const m = await db.buyerMessage.findUnique({ where: { id: t.buyerMessageId } });
  try {
    if (!m) throw new Error("buyer message not found");
    await assertOpen(m);
    await assertTaskCurrent(t, m, db);
  } catch (e) {
    throw refuse(`the case is no longer open (${e instanceof Error ? e.message : String(e)})`);
  }
  const issuedAt = new Date();
  const permit: IssuedPermit = {
    id: randomUUID(),
    claim: claimMark(claimToken),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + SEND_PERMIT_TTL_S * 1000).toISOString(),
    ...(orderId ? { orderId } : { caseKey }),
    bodySha256,
  };
  // Conditional on the row being exactly as read: one permit per claim even
  // when two requests race, and none after the claim was completed.
  const prior = parseResult(t.resultJson);
  const saved = await db.csTask.updateMany({
    where: { id: taskId, status: "CLAIMED", claimedBy: t.claimedBy, updatedAt: t.updatedAt },
    data: { resultJson: JSON.stringify({ ...prior, permit }) },
  });
  if (saved.count !== 1) throw refuse("the task changed while the permit was being issued");
  if (!(await sendTransportEnabled(db))) {
    // Switched off between the first check and the write: take the permit back.
    await db.csTask.updateMany({ where: { id: taskId, status: "CLAIMED", claimedBy: t.claimedBy }, data: { resultJson: JSON.stringify({ ...prior, permitWithdrawn: permit }) } });
    throw refuse("auto-send was switched off");
  }
  return { permit: permit.id, issuedAt: permit.issuedAt, expiresAt: permit.expiresAt, ttlSeconds: SEND_PERMIT_TTL_S };
}

/**
 * The owner changes who sends an already approved reply. To "auto": from
 * MANUAL, from a queued reply whose approval ran out, or from an attempt that
 * provably sent nothing — each time a fresh approval of the same text, made
 * in his session. To "manual": from the queue, or from such an attempt. A
 * task an executor holds right now, or one whose result is unknown, is not
 * touched.
 */
export async function setSendMode(taskId: string, mode: SendMode, actor: string, db = prisma, assertOpen: (m: Msg) => Promise<unknown> = assertReplyCurrent, approvalAttempt?: ApprovalAttempt) {
  const t = await db.csTask.findUnique({ where: { id: taskId } });
  if (!t || t.kind !== "SEND") throw new Error("Send task not found");
  if (t.status === "CLAIMED") throw new Error("The VPS agent is working on this reply right now — wait for its report");
  if (t.status === "UNKNOWN") throw new Error("The result of the last send attempt is unknown — check the thread in Seller Central first");
  const current = sendModeOf(t);
  const waiting = t.status === "QUEUED" || t.status === "MANUAL";
  if (waiting && current === mode && !(mode === "auto" && approvalExpired(t))) {
    await finishApproval(db, approvalAttempt);
    return t;
  }
  if (!waiting && !nothingSent(t)) throw new Error(`This reply is ${t.status.toLowerCase()} — nothing to change`);
  const m = await db.buyerMessage.findUnique({ where: { id: t.buyerMessageId } });
  if (!m) throw new Error("Buyer message not found");
  if (mode === "auto") {
    if (!(await sendTransportEnabled(db))) throw new Error("Auto-send is switched off — turn it on first");
    if (!actor.startsWith("hub:")) throw new Error("Automatic sending is approved only in the command center, in the owner's own session");
    await assertOpen(m);
  }
  const payloadJson = await sendPayload(m, normalizeBody(String(payloadOf(t).body)), mode, (payloadOf(t).attachments as string[] | undefined) ?? [], (payloadOf(t).buyerName as string | null | undefined) || (await buyerNameOf(m)));
  return db.$transaction(async tx => {
    if (mode === "auto" && !t.amazonOrderId) await replaceEarlierSends(m, payloadJson, t.id, tx);
    const changed = await tx.csTask.updateMany({
      where: { id: taskId, status: t.status, updatedAt: t.updatedAt },
      data: {
        status: STATUS_OF[mode],
        // Same text, one newline style, and the owner's choice written into the task.
        payloadJson,
        claimedBy: null,
        claimedAt: null,
        completedAt: null,
        resultJson: null,
        error: null,
        // Sending automatically is a fresh instruction of the owner for the same text.
        ...(mode === "auto" ? { approvedBy: `owner via ${actor}`, approvedAt: new Date() } : {}),
      },
    });
    if (changed.count !== 1) throw new Error("The send task changed meanwhile — refresh and try again");
    await tx.buyerMessage.updateMany({ where: { id: t.buyerMessageId, caseStage: { in: ["QUEUED_SEND", "SEND_BLOCKED"] } }, data: { caseStage: "QUEUED_SEND" } });
    await finishApproval(tx, approvalAttempt);
    return tx.csTask.findUniqueOrThrow({ where: { id: taskId } });
  });
}

/**
 * A claim nobody reported on. Without a permit the hub knows no Send was
 * authorised. Keep the old claim identity so its journal can later prove a
 * safe pre-click failure under the original approval. With a permit out, the click may have happened: the
 * result is UNKNOWN and never retried. Run by the reconcile cron.
 */
export async function releaseAbandonedClaims(now = new Date(), db = prisma): Promise<{ released: string[]; unknown: string[] }> {
  const cutoff = new Date(now.getTime() - (SEND_CLAIM_MAX_MIN + 15) * 60_000);
  const rows = await db.csTask.findMany({ where: { kind: "SEND", status: "CLAIMED", claimedAt: { lt: cutoff } }, take: 20 });
  const out = { released: [] as string[], unknown: [] as string[] };
  for (const t of rows) {
    const permit = permitOfClaim(t);
    const previous = parseResult(t.resultJson);
    const token = claimTokenOf(t.claimedBy);
    const recoverableClaim = token && !hasSendOrDraftEvidence(previous) ? claimMark(token) : undefined;
    const released = await db.$transaction(async tx => {
      const res = await tx.csTask.updateMany({
        where: { id: t.id, status: "CLAIMED", updatedAt: t.updatedAt },
        data: permit
          ? { status: "UNKNOWN", resultJson: JSON.stringify({ ...previous, phase: "send", abandoned: true, permitIssued: permit }), error: "The sender got a permit to press Send and never reported back — check the thread in Seller Central" }
          : { status: "FAILED", resultJson: JSON.stringify({ ...previous, phase: "preflight", abandoned: true, recoverableClaim }), error: "The sender stopped reporting before a Send permit was issued" },
      });
      if (res.count !== 1) return false;
      await tx.buyerMessage.updateMany({ where: { id: t.buyerMessageId }, data: { caseStage: "SEND_BLOCKED" } });
      return true;
    });
    if (released) (permit ? out.unknown : out.released).push(t.id);
  }
  return out;
}

export async function completeTask(
  taskId: string,
  outcome: "DONE" | "FAILED" | "UNKNOWN" | "NOT_ATTEMPTED",
  opts: { result?: Record<string, unknown>; screenshotUrl?: string; error?: string; vps?: string; claimToken?: string },
  db=prisma
) {
  const task = await db.csTask.findUnique({ where: { id: taskId } });
  if (!task) throw new Error(`Task ${taskId} not found`);
  if(task.kind==="SEND"&&task.status==="SENT_VERIFIED")return {ok:true,stage:"sent_verified",alreadyRecorded:true};
  const prior = parseResult(task.resultJson);
  // The HTTP acknowledgement can be lost after a durable retry was recorded.
  // Release only that claim's local journal; never replay the completion against a new claim.
  if (task.kind === "SEND" && task.status !== "CLAIMED" && opts.claimToken &&
      prior.reportedClaim === claimMark(opts.claimToken) && prior.reportedOutcome === outcome) {
    if (task.status !== "QUEUED") return { ok: true, stage: "already_recorded" };
    return { ok: true, stage: "requeued", notAttempted: Number(prior.notAttempted) || 0,
      ...(typeof prior.retryAt === "string" ? { retryAt: prior.retryAt, retryNow: Date.parse(prior.retryAt) <= Date.now() } : {}) };
  }
  const recovering = task.kind === "SEND" && task.status === "FAILED" && prior.abandoned === true &&
    !!opts.claimToken && prior.recoverableClaim === claimMark(opts.claimToken);
  if (task.status !== "CLAIMED" && !recovering) throw new Error(`Task ${taskId} is ${task.status}, expected CLAIMED`);
  // Claims carry a token (claimTask). A report must name the claim it belongs to.
  if ((task.claimedBy || "").includes("#") && !(opts.claimToken && claimTokenOf(task.claimedBy) === opts.claimToken))
    throw new Error("Completion refused: claim token does not match the current claim of this task");
  // The row exactly as read: a permit issued or anything else written in
  // between makes the report fail, so it is read again and judged again.
  const mine = { id: taskId, status: task.status, claimedBy: task.claimedBy, updatedAt: task.updatedAt };
  const RACED = "The task changed while the report was being recorded; nothing was written — read it and report again";
  assertActiveCsStore(task.storeIndex);
  const now = new Date();
  if (task.kind === "INBOX_SCAN") throw new Error("Chrome inbox scanning permanently disabled; await verified screen evidence");
  const report = opts.result ?? {};
  const receipt = opts.claimToken ? { reportedClaim: claimMark(opts.claimToken), reportedOutcome: outcome } : {};
  const timings = (report.timings && typeof report.timings === "object" ? report.timings : {}) as Record<string, unknown>;
  const phase = String(report.phase ?? "");
  if (outcome === "NOT_ATTEMPTED") {
    if (task.kind !== "SEND" || !SAFE_PHASES.includes(phase))
      throw new Error(`NOT_ATTEMPTED is valid only for SEND before anything was typed (phase ${SAFE_PHASES.join("|")})`);
    if (permitOfClaim(task)) throw new Error("NOT_ATTEMPTED refused: a send permit was issued for this claim; report FAILED (nothing clicked) or UNKNOWN");
    if (hasSendOrDraftEvidence(prior) || hasSendOrDraftEvidence(report) || report.readbackMatched || report.pasteEverArmed ||
        ["paste_intent", "paste_verified", "cleared"].some(key => key in timings))
      throw new Error("NOT_ATTEMPTED contradicts the recorded draft or send evidence");
  }
  // After typing, the normal sender must have read back the approved text,
  // verified the field empty again and closed its tab without a cleanup error.
  const cleared = outcome === "FAILED" && phase === "fill" && report.readbackMatched === true &&
    report.fieldEmpty === true && report.tabClosed === true && Array.isArray(report.cleanupErrors) &&
    report.cleanupErrors.length === 0 && typeof timings.paste_verified === "number" && Number.isFinite(timings.paste_verified) &&
    timings.paste_verified >= 0 && typeof timings.cleared === "number" && Number.isFinite(timings.cleared) &&
    timings.cleared >= timings.paste_verified;
  // The text never stood in the field as approved, and the field is proven empty
  // again with the tab closed: the hub issued no Send permit for this claim, so
  // nothing can have been sent. Repeated on the same approval, a bounded number of times.
  const emptied = outcome === "FAILED" && phase === "fill" && report.readbackMatched !== true && !("paste_verified" in timings) &&
    report.fieldEmpty === true && report.tabClosed === true && Array.isArray(report.cleanupErrors) && report.cleanupErrors.length === 0 &&
    typeof timings.paste_intent === "number" && Number.isFinite(timings.paste_intent) && timings.paste_intent >= 0 &&
    typeof timings.cleared === "number" && Number.isFinite(timings.cleared) && timings.cleared >= timings.paste_intent &&
    !permitOfClaim(task);
  const fillAttempts = attemptCount(prior.fillAttempts) + Number(emptied);
  const fillRetry = emptied && fillRetryable(opts.error ?? "") && fillAttempts < MAX_FILL_ATTEMPTS;
  const technical = (((outcome === "NOT_ATTEMPTED" || cleared) && TRANSIENT_UI_ERRORS.has(opts.error ?? "")) || fillRetry) &&
    !!opts.claimToken && claimTokenOf(task.claimedBy) === opts.claimToken && isAutoSend(task) && approvalFresh(task) &&
    !hasSendOrDraftEvidence(prior) && !hasSendOrDraftEvidence(report);
  if (recovering && !technical) throw new Error("The abandoned claim needs verified pre-send evidence under its original approval");
  if (outcome === "NOT_ATTEMPTED" || technical) {
    const count = attemptCount(prior.notAttempted) + Number(outcome === "NOT_ATTEMPTED");
    const attempts = attemptCount(prior.technicalAttempts) + 1;
    const blocked = !technical && count >= MAX_NOT_ATTEMPTED;
    const retryAt = technical ? new Date(now.getTime() + TECHNICAL_RETRY_SECONDS[Math.min(attempts, TECHNICAL_RETRY_SECONDS.length) - 1] * 1000).toISOString() : undefined;
    const retry = technical ? { technicalAttempts: attempts, retryAt } : {};
    await db.$transaction(async tx => {
      const changed = await tx.csTask.updateMany({
        where: mine,
        data: {
          status: blocked ? "BLOCKED" : "QUEUED",
          claimedBy: null,
          claimedAt: null,
          resultJson: JSON.stringify({ notAttempted: count, fillAttempts, lastPhase: phase, at: now.toISOString(), ...receipt, ...retry }),
          error: opts.error ?? null,
        },
      });
      if (changed.count !== 1) throw new Error(RACED);
      if (blocked) await tx.buyerMessage.updateMany({ where: { id: task.buyerMessageId }, data: { caseStage: "SEND_BLOCKED" } });
      if (recovering) await tx.buyerMessage.updateMany({ where: { id: task.buyerMessageId, caseStage: "SEND_BLOCKED" }, data: { caseStage: "QUEUED_SEND" } });
    });
    return { ok: true, stage: blocked ? "blocked" : "requeued", notAttempted: count, ...(retryAt ? { retryAt, retryNow: attempts === 1 } : {}) };
  }
  if(task.kind === "SEND") {
    if(outcome === "DONE")verifySentEvidence(task,opts.result,now);
    return db.$transaction(async tx=>{
      // The hub's own record of the permit stays with the executor's report.
      const permitIssued=permitOfClaim(task);
      const changed=await tx.csTask.updateMany({where:mine,data:{status:outcome==="DONE"?"SENT_VERIFIED":outcome,completedAt:outcome==="DONE"?now:null,resultJson:JSON.stringify({...(opts.result||{}),...receipt,...(permitIssued?{permitIssued}:{})}),error:opts.error??null}});
      if(changed.count!==1)throw Error(RACED);
      const m=await tx.buyerMessage.findUnique({where:{id:task.buyerMessageId}});
      if(m){
        if(outcome==="DONE"){
          // When the reply went out — the Send click if the executor recorded it, else the observation.
          const proof=opts.result!.sentVerification as {observedAt:string;sentAt?:string};
          const sentAt=new Date(proof.sentAt||proof.observedAt);
          await tx.buyerMessage.update({where:{id:m.id},data:{status:"SENT",responseSentAt:sentAt,responseSentVia:"VPS_SCREEN_VERIFIED",caseStage:"SENT_VERIFIED"}});
          await tx.buyerMessage.upsert({where:{id:`cs-sent:${taskId}`},update:{},create:{id:`cs-sent:${taskId}`,channel:m.channel,source:"vps_screen_verified",storeIndex:m.storeIndex,storeName:m.storeName,storeEmail:m.storeEmail,customerName:m.customerName,amazonOrderId:m.amazonOrderId,direction:"outgoing",customerMessage:JSON.parse(task.payloadJson).body,status:"SENT",responseSentAt:sentAt,responseSentVia:"VPS_SCREEN_VERIFIED"}});
          if(task.cardId)await tx.csCard.update({where:{id:task.cardId},data:{status:"SENT"}});
        } else await tx.buyerMessage.update({where:{id:m.id},data:{caseStage:"SEND_BLOCKED"}});
      }
      return {ok:true,stage:outcome==="DONE"?"sent_verified":"blocked"};
    });
  }
  const lookupDone=await db.csTask.updateMany({where:mine,data:{status:outcome,completedAt:now,resultJson:JSON.stringify(opts.result||{}),error:opts.error??null}});
  if(lookupDone.count!==1)throw new Error(RACED);
  const m=await db.buyerMessage.findUnique({where:{id:task.buyerMessageId}});
  if(!m)return {ok:true};

  // LOOKUP: store what the agent found, then run the case again.
  let snap: Record<string, unknown> = {};
  try {
    snap = m.caseDataJson ? JSON.parse(m.caseDataJson) : {};
  } catch {
    snap = {};
  }
  snap.vpsLookup = { status: outcome, result: opts.result || {}, at: now.toISOString() };
  await db.buyerMessage.update({ where: { id: m.id }, data: { caseDataJson: JSON.stringify(snap) } });
  // The caller re-runs processCase(m.id) in the background (after()).
  return { ok: true, reprocessMessageId: m.id };
}
