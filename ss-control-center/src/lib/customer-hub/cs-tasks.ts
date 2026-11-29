import { SEND_APPROVAL_TTL_H, SEND_CLAIM_MAX_MIN, SEND_PERMIT_TTL_S, bodyHash, claimMark, readPermit, sendTransportEnabled, verifySentEvidence, type IssuedPermit } from "./send-verification";
import { assertCardDecisionEvidence, assertGeneratedDecisionEvidence } from "./decision-send-gate";
import { assertSendPolicy } from "./reply-policy";
import { assertActiveCsStore, ACTIVE_CS_STORES } from "./config";
import { assertReplyCurrent, newerBuyerMessages } from "./case-queue";
/**
 * Customer Hub VPS agent tasks (SEND / LOOKUP / INBOX_SCAN) — queue, claim, complete.
 * One task = one attempt. An UNKNOWN send result is never re-queued; the
 * agent only reads the thread back (AGENTS.md §7). Tasks for store N are
 * returned only when the caller names store N, so the VPS of one Amazon
 * account never sees another account's work.
 *
 * A SEND task carries the owner's choice of who sends (2026-11-29):
 * QUEUED = the VPS sender takes it, MANUAL = the owner pastes it himself.
 * A MANUAL task is never listed to, or claimable by, an executor.
 */
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";

type Msg = NonNullable<Awaited<ReturnType<typeof prisma.buyerMessage.findUnique>>>;

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);

export type SendMode = "auto" | "manual";
const STATUS_OF: Record<SendMode, "QUEUED" | "MANUAL"> = { auto: "QUEUED", manual: "MANUAL" };
export const sendModeOf = (t: { status: string }): SendMode => (t.status === "MANUAL" ? "manual" : "auto");
/** One newline style, so the hash of the approved text equals the hash of what the reply field reads back. */
export const normalizeBody = (s: string) => s.replace(/\r\n?/g, "\n").trim();

export async function enqueueSendTask(
  m: Msg,
  opts: { approvedBy: string; cardId?: string | null; attachments?: string[]; ownerRefundAuthorized?: boolean; sendMode?: SendMode }
) {
  const status = STATUS_OF[opts.sendMode ?? "auto"];
  assertActiveCsStore(m.storeIndex);
  if (opts.cardId) assertCardDecisionEvidence(m, await prisma.csCard.findUnique({ where: { id: opts.cardId } }));
  if (!m.editedResponse) assertGeneratedDecisionEvidence(m.caseDataJson);
  const body = normalizeBody(m.editedResponse || m.suggestedResponse || "");
  if (!body) throw new Error("No reply text to send");
  if (!opts.approvedBy.startsWith("owner")) throw new Error("Explicit owner send instruction required");
  assertSendPolicy(body, m.orderTotal, opts.ownerRefundAuthorized);
  if (m.status === "RESOLVED") throw new Error("Case already closed in Amazon");
  // Never approve a reply written before the buyer's latest message.
  const newer = await newerBuyerMessages(m);
  if (newer.length) throw new Error("The buyer wrote again after this card was written — the hub is preparing a new card for the new message; decide on that one");
  if (m.responseSentAt) throw new Error(`Already sent ${m.responseSentAt.toISOString()}`);
  const idempotencyKey = `send:${m.id}:${sha(body)}`;
  const existing = await prisma.csTask.findUnique({ where: { idempotencyKey } });
  // Approving the same text again renews the approval (it expires after
  // SEND_APPROVAL_TTL_H) and puts back in the queue an attempt that ended
  // before anything was sent. Any other state of that task is returned as is.
  if (existing && (existing.status === "QUEUED" || existing.status === "MANUAL" || nothingSent(existing))) {
    // Conditional on the row being exactly as read: if an executor claimed or
    // completed it in between (possibly as UNKNOWN), the renewal must not
    // put it back in the queue.
    const renewed = await prisma.csTask.updateMany({
      where: { id: existing.id, status: existing.status, claimedAt: existing.claimedAt, resultJson: existing.resultJson },
      data: { status, approvedBy: opts.approvedBy, approvedAt: new Date(), claimedBy: null, claimedAt: null, error: null },
    });
    if (renewed.count !== 1) throw new Error(`Send task ${existing.id} changed while it was being approved; check its state and approve again`);
    return prisma.csTask.findUniqueOrThrow({ where: { id: existing.id } });
  }
  if (existing) return existing;
  // A new reply for the order waits while an earlier send is live or its
  // result is unknown. An attempt that provably sent nothing does not block.
  const prior=await prisma.csTask.findMany({where:{kind:"SEND",storeIndex:m.storeIndex,amazonOrderId:m.amazonOrderId,status:{in:["QUEUED","CLAIMED","UNKNOWN","FAILED","BLOCKED"]}}});
  const unresolved=prior.find((t)=>!nothingSent(t));
  if(unresolved)throw Error(`Prior send ${unresolved.id} is unresolved; verify the thread before any new attempt`);
  // An earlier text the owner meant to paste himself is replaced by this one.
  await prisma.csTask.updateMany({ where: { kind: "SEND", buyerMessageId: m.id, status: "MANUAL" }, data: { status: "CANCELLED", error: "Replaced by a newer approved reply" } });
  const task = await prisma.csTask.create({
    data: {
      kind: "SEND",
      status,
      storeIndex: m.storeIndex,
      amazonOrderId: m.amazonOrderId,
      buyerMessageId: m.id,
      cardId: opts.cardId ?? null,
      payloadJson: JSON.stringify({
        body,
        attachments: opts.attachments || [],
        buyerName: m.customerName,
        instructionsRu:
          "Открыть Seller Central ТОЛЬКО на VPS этого аккаунта → Buyer-Seller Messaging → найти заказ по номеру. Сверить номер заказа и имя покупателя; убедиться, что после последнего сообщения покупателя нашего ответа ещё нет. Вставить текст как есть, приложить файлы, Send, скриншот отправленного сообщения. Если результат неясен — НЕ отправлять повторно, только проверить переписку.",
      }),
      idempotencyKey,
      approvedBy: opts.approvedBy,
      approvedAt: new Date(),
    },
  });
  await prisma.buyerMessage.update({ where: { id: m.id }, data: { caseStage: "QUEUED_SEND" } });
  return task;
}

/**
 * The executor's own record says no Send click happened: it gave up before
 * typing too often (BLOCKED), or stopped at or before the reply field
 * (FAILED with a phase up to "fill" — dry run, stop-before-send, text already
 * in the thread). Legacy FAILED rows carry no phase and stay "unresolved".
 */
export function nothingSent(t: { status: string; resultJson: string | null }): boolean {
  if (t.status === "BLOCKED") return true;
  if (t.status !== "FAILED") return false;
  try {
    const r = JSON.parse(t.resultJson || "{}") as { phase?: string; sendClickedAt?: string | null };
    return NOTHING_SENT_PHASES.includes(r.phase || "") && !r.sendClickedAt;
  } catch {
    return false;
  }
}

/** Tried and refused before anything was typed: allowed this many times, then BLOCKED. */
const MAX_NOT_ATTEMPTED = 6;
const SAFE_PHASES = ["preflight", "focus", "locate", "precheck"];
/** Phases up to the moment before the Send click: the text may have been typed, then cleared. */
const NOTHING_SENT_PHASES = [...SAFE_PHASES, "compose", "fill", "presend", "permit"];
const parseResult = (raw: string | null): Record<string, unknown> => {
  try {
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const approvalFresh = (t: { kind: string; approvedAt: Date | null }, now = Date.now()) =>
  t.kind !== "SEND" || Boolean(t.approvedAt && now - t.approvedAt.getTime() < SEND_APPROVAL_TTL_H * 3600_000);

export async function listTasks(storeIndex: number, kind?: string, db = prisma) {
  if (kind === "INBOX_SCAN" || !(await sendTransportEnabled(db))) return [];
  assertActiveCsStore(storeIndex);
  // A stale approval is never executed: the owner approves again. Filtered
  // in the query, so expired tasks cannot crowd fresh ones out of the page.
  const cutoff = new Date(Date.now() - SEND_APPROVAL_TTL_H * 3600_000);
  const send = { kind: "SEND", approvedAt: { gte: cutoff } };
  return db.csTask.findMany({
    where: { storeIndex, status: "QUEUED", ...(kind === "SEND" ? send : kind ? { kind } : { OR: [send, { kind: "LOOKUP" }] }) },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
}

export async function claimTask(taskId: string, vps: string, db=prisma, assertOpen: (m: Msg) => Promise<unknown> = assertReplyCurrent) {
  const target=await db.csTask.findUniqueOrThrow({where:{id:taskId}});
  if(!(await sendTransportEnabled(db)))throw Error("Execution blocked: send transport is switched off; work retained, no automatic retry");
  if(!approvalFresh(target))throw Error(`Execution blocked: approval is older than ${SEND_APPROVAL_TTL_H} h; the owner must approve again`);
  if(target.kind==="INBOX_SCAN")throw Error("Legacy inbox scanning is permanently disabled");
  if (target.kind === "SEND") {
    // The case may have been answered by hand since the approval: check the
    // hub record and the mail history again before anyone touches the VPS.
    const m = await db.buyerMessage.findUnique({ where: { id: target.buyerMessageId } });
    try {
      if (!m) throw new Error("buyer message not found");
      // Open, and still the buyer's latest word: a follow-up makes the approved text stale.
      await assertOpen(m);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      await db.csTask.updateMany({ where: { id: taskId, status: "QUEUED" }, data: { status: "CANCELLED", error: `Not claimed: ${why}` } });
      throw new Error(`Execution blocked: case is no longer open (${why})`);
    }
  }
  // One token per claim: a late report from an earlier claim of the same task
  // cannot complete or requeue this one.
  const claimToken = randomUUID();
  const res = await db.csTask.updateMany({
    where: { id: taskId, kind: { not: "INBOX_SCAN" }, status: "QUEUED", storeIndex: { in: ACTIVE_CS_STORES } },
    data: { status: "CLAIMED", claimedBy: `${vps}#${claimToken}`, claimedAt: new Date() },
  });
  if (res.count !== 1) throw new Error(`Task ${taskId} is not QUEUED (already claimed or finished)`);
  return { ...(await db.csTask.findUnique({ where: { id: taskId } })), claimToken };
}

/** The permit issued for the CURRENT claim of the task, if any. */
function permitOfClaim(task: { claimedBy: string | null; resultJson: string | null }): IssuedPermit | null {
  const token = (task.claimedBy || "").split("#")[1];
  const permit = readPermit(task.resultJson);
  return permit && token && permit.claim === claimMark(token) ? permit : null;
}

/**
 * The last gate before the Send click. The executor calls it with the reply
 * already in the field and read back; the hub answers once per claim, and only
 * while the owner's switch is on, the approval is fresh, the order and the
 * text are the approved ones and the case is still open by mail. A refusal
 * means: clear the field, report FAILED.
 */
export async function issueSendPermit(taskId: string, claimToken: string, orderId: string, bodySha256: string, db = prisma, assertOpen: (m: Msg) => Promise<unknown> = assertReplyCurrent) {
  const refuse = (why: string) => new Error(`Permit refused: ${why}`);
  const t = await db.csTask.findUnique({ where: { id: taskId } });
  if (!t || t.kind !== "SEND") throw refuse("no such send task");
  if (!(await sendTransportEnabled(db))) throw refuse("auto-send is switched off");
  if (t.status !== "CLAIMED" || !claimToken || !(t.claimedBy || "").endsWith(`#${claimToken}`)) throw refuse("this is not the current claim of the task");
  if (!approvalFresh(t)) throw refuse(`the approval is older than ${SEND_APPROVAL_TTL_H} h`);
  if (!t.claimedAt || Date.now() - t.claimedAt.getTime() > SEND_CLAIM_MAX_MIN * 60_000) throw refuse(`the claim is older than ${SEND_CLAIM_MAX_MIN} min`);
  if (!t.amazonOrderId || t.amazonOrderId !== orderId) throw refuse("the order is not the approved one");
  if (bodyHash(String(JSON.parse(t.payloadJson).body)) !== bodySha256) throw refuse("the text is not the approved one");
  if (permitOfClaim(t)) throw refuse("a permit was already issued for this claim");
  const m = await db.buyerMessage.findUnique({ where: { id: t.buyerMessageId } });
  try {
    if (!m) throw new Error("buyer message not found");
    await assertOpen(m);
  } catch (e) {
    throw refuse(`the case is no longer open (${e instanceof Error ? e.message : String(e)})`);
  }
  const issuedAt = new Date();
  const permit: IssuedPermit = {
    id: randomUUID(),
    claim: claimMark(claimToken),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + SEND_PERMIT_TTL_S * 1000).toISOString(),
    orderId,
    bodySha256,
  };
  // Conditional on the row being exactly as read: one permit per claim even
  // when two requests race, and none after the claim was completed.
  const saved = await db.csTask.updateMany({
    where: { id: taskId, status: "CLAIMED", claimedBy: t.claimedBy, resultJson: t.resultJson },
    data: { resultJson: JSON.stringify({ ...parseResult(t.resultJson), permit }) },
  });
  if (saved.count !== 1) throw refuse("the task changed while the permit was being issued");
  return { permit: permit.id, issuedAt: permit.issuedAt, expiresAt: permit.expiresAt, ttlSeconds: SEND_PERMIT_TTL_S };
}

/**
 * The owner changes who sends an already approved reply. To "auto": from
 * MANUAL, or from an attempt that provably sent nothing — a fresh approval of
 * the same text. To "manual": from the queue, or from such an attempt. A task
 * an executor holds right now, or one whose result is unknown, is not touched.
 */
export async function setSendMode(taskId: string, mode: SendMode, actor: string, db = prisma, assertOpen: (m: Msg) => Promise<unknown> = assertReplyCurrent) {
  const t = await db.csTask.findUnique({ where: { id: taskId } });
  if (!t || t.kind !== "SEND") throw new Error("Send task not found");
  if (t.status === STATUS_OF[mode]) return t;
  if (t.status === "CLAIMED") throw new Error("The VPS agent is working on this reply right now — wait for its report");
  if (t.status === "UNKNOWN") throw new Error("The result of the last send attempt is unknown — check the thread in Seller Central first");
  const from = mode === "auto" ? "MANUAL" : "QUEUED";
  if (t.status !== from && !nothingSent(t)) throw new Error(`This reply is ${t.status.toLowerCase()} — nothing to change`);
  if (mode === "auto") {
    if (!(await sendTransportEnabled(db))) throw new Error("Auto-send is switched off — turn it on first");
    const m = await db.buyerMessage.findUnique({ where: { id: t.buyerMessageId } });
    if (!m) throw new Error("Buyer message not found");
    await assertOpen(m);
  }
  const changed = await db.csTask.updateMany({
    where: { id: taskId, status: t.status, claimedAt: t.claimedAt, resultJson: t.resultJson },
    data: {
      status: STATUS_OF[mode],
      claimedBy: null,
      claimedAt: null,
      error: null,
      // Sending automatically is a fresh instruction of the owner for the same text.
      ...(mode === "auto" ? { approvedBy: `owner via ${actor}`, approvedAt: new Date() } : {}),
    },
  });
  if (changed.count !== 1) throw new Error("The send task changed meanwhile — refresh and try again");
  await db.buyerMessage.updateMany({ where: { id: t.buyerMessageId, caseStage: { in: ["QUEUED_SEND", "SEND_BLOCKED"] } }, data: { caseStage: "QUEUED_SEND" } });
  return db.csTask.findUniqueOrThrow({ where: { id: taskId } });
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
  if (task.status !== "CLAIMED") throw new Error(`Task ${taskId} is ${task.status}, expected CLAIMED`);
  // Claims carry a token (claimTask). A report must name the claim it belongs to.
  if ((task.claimedBy || "").includes("#") && !(opts.claimToken && task.claimedBy!.endsWith(`#${opts.claimToken}`)))
    throw new Error("Completion refused: claim token does not match the current claim of this task");
  const mine = { id: taskId, status: "CLAIMED", claimedBy: task.claimedBy };
  assertActiveCsStore(task.storeIndex);
  const now = new Date();
  if (task.kind === "INBOX_SCAN") throw new Error("Chrome inbox scanning permanently disabled; await verified screen evidence");
  if (outcome === "NOT_ATTEMPTED") {
    // The executor backed off before touching the reply field (screen busy,
    // wrong window, thread not found). Nothing was typed or sent, so the
    // approved task simply returns to the queue — a few times, then it is
    // BLOCKED for the owner to see.
    const phase = String(opts.result?.phase || "");
    if (task.kind !== "SEND" || !SAFE_PHASES.includes(phase))
      throw new Error(`NOT_ATTEMPTED is valid only for SEND before anything was typed (phase ${SAFE_PHASES.join("|")})`);
    // A permit is issued only with the text already in the reply field.
    if (permitOfClaim(task)) throw new Error("NOT_ATTEMPTED refused: a send permit was issued for this claim; report FAILED (nothing clicked) or UNKNOWN");
    const prior = parseResult(task.resultJson) as { notAttempted?: number };
    const count = (prior.notAttempted ?? 0) + 1;
    const blocked = count >= MAX_NOT_ATTEMPTED;
    const changed = await db.csTask.updateMany({
      where: mine,
      data: {
        status: blocked ? "BLOCKED" : "QUEUED",
        claimedBy: null,
        claimedAt: null,
        resultJson: JSON.stringify({ notAttempted: count, lastPhase: phase, at: now.toISOString() }),
        error: opts.error ?? null,
      },
    });
    if (changed.count !== 1) throw new Error("Completion already recorded; no duplicate action");
    if (blocked) await db.buyerMessage.updateMany({ where: { id: task.buyerMessageId }, data: { caseStage: "SEND_BLOCKED" } });
    return { ok: true, stage: blocked ? "blocked" : "requeued", notAttempted: count };
  }
  if(task.kind === "SEND") {
    if(outcome === "DONE")verifySentEvidence(task,opts.result,now);
    return db.$transaction(async tx=>{
      // The hub's own record of the permit stays with the executor's report.
      const permitIssued=permitOfClaim(task);
      const changed=await tx.csTask.updateMany({where:mine,data:{status:outcome==="DONE"?"SENT_VERIFIED":outcome,completedAt:outcome==="DONE"?now:null,resultJson:JSON.stringify({...(opts.result||{}),...(permitIssued?{permitIssued}:{})}),error:opts.error??null}});
      if(changed.count!==1)throw Error("Completion already recorded; no duplicate action");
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
  if(lookupDone.count!==1)throw new Error("Completion already recorded; no duplicate action");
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
