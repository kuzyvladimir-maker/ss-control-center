/**
 * Customer Service approval cards + VPS agent tasks (topic 42).
 * Design: docs/wiki/customer-hub-vps-send.md
 *
 * Cards: the hub writes them; Jackie publishes each one to Telegram topic 42
 * with three inline buttons and relays the owner's press (+ comment) back.
 * Tasks: SEND (owner-approved reply) and LOOKUP (read-only data) for the
 * agent on the Amazon account's own VPS — Seller Central is never opened
 * anywhere else.
 */
import { createHash } from "node:crypto";
import { after } from "next/server";
import { cardAction } from "@/lib/customer-hub/cs-cards";
import { claimTask, completeTask, issueSendPermit, listTasks } from "@/lib/customer-hub/cs-tasks";
import { noteExecutorSeen } from "@/lib/customer-hub/send-verification";
import { infoCard, processCase, setApprovedReply } from "@/lib/customer-hub/cs-pipeline";
import { listCancelRequests, syncCancelNotices } from "@/lib/customer-hub/cancel-requests";
import { getConnectedGmailAccounts } from "@/lib/gmail-api";
import { openThreads, inboxStatus, reconcileInbox, syncSendReceipts } from "@/lib/customer-hub/inbox-watch";
import { prisma } from "@/lib/prisma";
import { optionalString, requireString } from "../channels";
import type { JackieTool } from "../registry";

function reconcileLater() {
  after(async () => {
    try {
      const r = await reconcileInbox({ budgetMs: 200_000 });
      console.log("[cs-agent] reconcile after inbox scan:", JSON.stringify(r));
    } catch (e) {
      console.error("[cs-agent] reconcile failed:", e);
    }
  });
}

/** Owner, 2026-11-29: Jackie is out of the Customer Service decision chain. */
const OUT_OF_CHAIN =
  "Customer Service cards are announced and decided in the command center itself (owner, 2026-11-29). Do not post cards or relay decisions; point the owner to https://salutemsolutions.info/customer-hub";

function reprocessLater(messageId: string, ownerInstruction?: string) {
  after(async () => {
    try {
      // The owner is already working on this case: always rebuild the card,
      // never park it behind a VPS lookup.
      await processCase(messageId, { ownerInstruction, forceCard: true });
    } catch (e) {
      console.error("[cs-agent] reprocess failed:", e);
    }
  });
}

const cardsPending: JackieTool = {
  name: "cs_cards_pending",
  description:
    "Customer Service cards waiting to be posted to Telegram topic 42. Each has textRu (ready Russian message) and buttons[] with callbackData 'cs:<cardId>:<approve|wrong|rework>'. Reply cards carry urgency (overdue | due_soon | no_card | send_stuck | card_stale | ok), deadline and hoursLeft. Alert cards are disabled; reminders are handled by the owner cron through cs_open_threads. After posting ANY card call cs_card_published.",
  write: false,
  input_schema: { type: "object", properties: { limit: { type: "number" } }, additionalProperties: false },
  // Owner, 2026-11-29: the command center announces cards to him itself
  // (owner-notify.ts); nothing is handed to an agent to post.
  handler: async () => [],
};

const cardPublished: JackieTool = {
  name: "cs_card_published",
  description: "Mark a card as posted to Telegram (stores the Telegram message id).",
  write: true,
  input_schema: {
    type: "object",
    properties: { card_id: { type: "string" }, telegram_message_id: { type: "string" } },
    required: ["card_id", "telegram_message_id"],
    additionalProperties: false,
  },
  handler: async () => {
    throw new Error(OUT_OF_CHAIN);
  },
};

const cardActionTool: JackieTool = {
  name: "cs_card_action",
  description:
    "Relay the owner's button press on a card. approve → queues a SEND task for the account VPS. wrong/rework without comment → returns askOwnerRu (ask the owner, then call again with his voice/text answer as comment). With comment → saved as an owner rule and a new card version is built in the background (poll cs_cards_pending).",
  write: true,
  input_schema: {
    type: "object",
    properties: {
      card_id: { type: "string" },
      action: { type: "string", enum: ["approve", "wrong", "rework"] },
      comment: { type: "string", description: "Owner's explanation / how he would answer (Russian is fine)." },
      owner_message_id: { type: "string", description: "Telegram message id of the owner's own message that carries this decision. Required for approve: an approval is recorded only against a real owner message." },
      refund_authorized: { type: "boolean", description: "True only after the owner explicitly authorizes this refund amount. Required for refund promises over $50 or unknown total." },
      override_text: {
        type: "string",
        description:
          "Exact owner final reply: approve queues it; wrong/rework saves an owner-corrected example and creates a new approval card without sending. Use THIS reply verbatim (becomes the message's editedResponse, SEND task carries it unchanged — no regeneration/scrub).",
      },
    },
    required: ["card_id", "action"],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    // Owner, 2026-11-29: decisions are made by him in the command center
    // (POST /api/customer-hub/cards/[id]/action, browser session only).
    if (OUT_OF_CHAIN) throw new Error(OUT_OF_CHAIN);
    const action = requireString(args, "action");
    if (!["approve", "wrong", "rework"].includes(action)) throw new Error("action must be approve|wrong|rework");
    const ownerMessageId = optionalString(args, "owner_message_id");
    if (action === "approve" && !/^\d{1,12}$/.test(ownerMessageId || ""))
      throw new Error("approve requires owner_message_id: the Telegram message id of the owner's approving message");
    const res = await cardAction(
      requireString(args, "card_id"),
      action as "approve" | "wrong" | "rework",
      optionalString(args, "comment") ?? null,
      ownerMessageId ? `${ctx.actor}; tg:${ownerMessageId}` : ctx.actor,
      optionalString(args, "override_text") ?? null,
      args.refund_authorized === true
    );
    if (res.reprocessMessageId) reprocessLater(res.reprocessMessageId, res.ownerInstruction);
    return res;
  },
};

const tasksList: JackieTool = {
  name: "cs_tasks_list",
  description:
    "QUEUED Customer Service tasks for one Amazon account, for the VPS sender. Empty while the owner's auto-send switch is off; replies the owner chose to send himself are never listed. SEND = an owner-approved reply (payload.body is the exact text, bodySha256 its hash, deadline = Amazon's 24-hour limit); approvals older than 24 h are not listed. LOOKUP is a data search. INBOX_SCAN is permanently disabled; never use Chrome/CDP. executor_mode (live | dry-run | off) is the sender's own setting: passing it with kind SEND records the sender's check-in for the hub screen.",
  // Records the sender's check-in (one small Setting row).
  write: true,
  input_schema: {
    type: "object",
    properties: {
      store_index: { type: "number" },
      kind: { type: "string", enum: ["SEND", "LOOKUP", "INBOX_SCAN"] },
      executor_mode: { type: "string", enum: ["live", "dry-run", "off"] },
    },
    required: ["store_index"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const store = Number(args.store_index);
    if (!Number.isInteger(store)) throw new Error("store_index must be an integer");
    const executorMode = optionalString(args, "executor_mode");
    if (executorMode && optionalString(args, "kind") === "SEND") await noteExecutorSeen(prisma, executorMode);
    const rows = await listTasks(store, optionalString(args, "kind"));
    const messages = rows.length
      ? await prisma.buyerMessage.findMany({ where: { id: { in: rows.map((t) => t.buyerMessageId) } }, select: { id: true, receivedAt: true, createdAt: true } })
      : [];
    return rows.map((t) => {
      const payload = JSON.parse(t.payloadJson);
      const m = messages.find((x) => x.id === t.buyerMessageId);
      return {
        ...t,
        payload,
        // The executor compares this with its own hash of payload.body.
        bodySha256: typeof payload.body === "string" ? createHash("sha256").update(payload.body).digest("hex") : null,
        // Amazon's reply deadline: buyer message + 24 h.
        deadline: m ? new Date((m.receivedAt || m.createdAt).getTime() + 24 * 3600_000).toISOString() : null,
      };
    });
  },
};

const taskClaim: JackieTool = {
  name: "cs_task_claim",
  description: "Claim a QUEUED task before acting (lock). Fails if someone already claimed it, or — for SEND — if the case was answered meanwhile (the task is then cancelled). Returns claimToken: pass it to cs_task_complete.",
  write: true,
  input_schema: {
    type: "object",
    properties: { task_id: { type: "string" }, vps: { type: "string", description: "VPS label, e.g. salutem-vps" } },
    required: ["task_id", "vps"],
    additionalProperties: false,
  },
  handler: async (args) => claimTask(requireString(args, "task_id"), requireString(args, "vps")),
};

const sendPermit: JackieTool = {
  name: "cs_send_permit",
  description:
    "The last gate before the Send click, for the VPS sender. Call it with the approved text already in the reply field and read back. Returns a one-time permit {permit, issuedAt, expiresAt}: press Send once before expiresAt and put the permit into result.sentVerification.permit. Issued once per claim and only while the owner's auto-send switch is on, the approval is fresh, order_id and body_sha256 are the approved ones and the case is still open by mail. A refusal means: clear the field and report FAILED (nothing clicked).",
  write: true,
  input_schema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      claim_token: { type: "string", description: "claimToken returned by cs_task_claim for this claim." },
      order_id: { type: "string", description: "The order number read from the open thread." },
      case_key: { type: "string", description: "For a conversation without an order only, its cc UUID read in Seller Central." },
      body_sha256: { type: "string", description: "SHA-256 of the text read back from the reply field." },
    },
    required: ["task_id", "claim_token", "body_sha256"],
    additionalProperties: false,
  },
  handler: async (args) => issueSendPermit(requireString(args, "task_id"), requireString(args, "claim_token"), optionalString(args, "order_id") ?? null, requireString(args, "body_sha256"), undefined, undefined, optionalString(args, "case_key")),
};

const taskComplete: JackieTool = {
  name: "cs_task_complete",
  description:
    "Report a claimed SEND or LOOKUP as DONE, FAILED, UNKNOWN or NOT_ATTEMPTED. Report UNKNOWN whenever Send may have been pressed. For SEND, NOT_ATTEMPTED requires phase preflight, focus, locate or precheck before typing or requesting a permit. For FAILED, include the measured phase, timings and cleanup results. A known pre-permit failure with verified draft cleanup can return stage requeued and retryAt under the existing approval. DONE requires result.sentVerification with source seller_central_screen, method uia_read, storeIndex, orderId, bodySha256, sentAt, observedAt, sellerMessageVisible=true, followsBuyerMessage=true, afterReload=true, processingResponse=false, evidenceRef and the permit from this claim.",
  write: true,
  input_schema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      claim_token: { type: "string", description: "claimToken returned by cs_task_claim for this claim." },
      outcome: { type: "string", enum: ["DONE", "FAILED", "UNKNOWN", "NOT_ATTEMPTED"] },
      result: { type: "object" },
      screenshot_url: { type: "string" },
      error: { type: "string" },
    },
    required: ["task_id", "outcome"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const outcome = requireString(args, "outcome");
    if (!["DONE", "FAILED", "UNKNOWN", "NOT_ATTEMPTED"].includes(outcome)) throw new Error("outcome must be DONE|FAILED|UNKNOWN|NOT_ATTEMPTED");
    const taskId = requireString(args, "task_id");
    const res = await completeTask(taskId, outcome as "DONE" | "FAILED" | "UNKNOWN" | "NOT_ATTEMPTED", {
      result: (args.result as Record<string, unknown>) || undefined,
      screenshotUrl: optionalString(args, "screenshot_url"),
      error: optionalString(args, "error"),
      claimToken: optionalString(args, "claim_token"),
    });
    if ("reprocessMessageId" in res && res.reprocessMessageId) reprocessLater(res.reprocessMessageId);
    if ("reconcile" in res && res.reconcile) reconcileLater();
    if (outcome === "UNKNOWN") after(async () => { await syncSendReceipts(taskId); });
    return res;
  },
};

const caseProcess: JackieTool = {
  name: "cs_case_process",
  description:
    "Run the Customer Service pipeline now for one buyer message (by message_id or amazon_order_id): collect data → analysis → approval card. force_card=true builds the card even if some data is missing (gaps listed on the card). Runs in the background; poll cs_cards_pending ~1-2 min later.",
  write: true,
  input_schema: {
    type: "object",
    properties: {
      message_id: { type: "string" },
      amazon_order_id: { type: "string" },
      force_card: { type: "boolean" },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    let id = optionalString(args, "message_id");
    const orderId = optionalString(args, "amazon_order_id");
    if (!id && orderId) {
      const m = await prisma.buyerMessage.findFirst({
        where: { amazonOrderId: orderId, direction: "incoming" },
        orderBy: { receivedAt: "desc" },
      });
      id = m?.id;
    }
    if (!id) throw new Error("message_id or amazon_order_id with an incoming message is required");
    const messageId = id;
    const forceCard = args.force_card === true;
    after(async () => {
      try {
        const r = await processCase(messageId, { forceCard });
        console.log("[cs_case_process]", messageId, JSON.stringify(r));
      } catch (e) {
        console.error("[cs_case_process] failed:", e);
      }
    });
    return { ok: true, messageId, queued: true, hint: "poll cs_cards_pending in ~1-2 min" };
  },
};

const cardSetReply: JackieTool = {
  name: "cs_card_set_reply",
  description:
    "Put an EXACT owner-approved reply on a case as a new PENDING card (supersedes prior versions, incl. PUBLISHED). text_en is used VERBATIM — never regenerated or scrubbed — and approve will send exactly this. Facts come from the case's existing data. Args: amazon_order_id OR message_id, text_en (required), text_ru (optional owner translation; auto-translated for the owner's view if omitted). Returns card_id.",
  write: true,
  input_schema: {
    type: "object",
    properties: {
      message_id: { type: "string" },
      amazon_order_id: { type: "string" },
      text_en: { type: "string" },
      text_ru: { type: "string" },
    },
    required: ["text_en"],
    additionalProperties: false,
  },
  handler: async (args) => {
    // An exact reply text is the owner's own edit, made on the case screen in
    // his session (review, 2026-11-29): a token must not be able to change
    // what an approval sends.
    if (OUT_OF_CHAIN) throw new Error(OUT_OF_CHAIN);
    let id = optionalString(args, "message_id");
    const orderId = optionalString(args, "amazon_order_id");
    if (!id && orderId) {
      const m = await prisma.buyerMessage.findFirst({
        where: { amazonOrderId: orderId, direction: "incoming" },
        orderBy: { receivedAt: "desc" },
      });
      id = m?.id;
    }
    if (!id) throw new Error("message_id or amazon_order_id with an incoming message is required");
    const r = await setApprovedReply(id, requireString(args, "text_en"), optionalString(args, "text_ru") ?? null);
    return { ok: true, ...r, hint: "card is PENDING; approve (or cs_card_action approve) sends text_en verbatim" };
  },
};

const inboxStatusTool: JackieTool = {
  name: "cs_inbox_status",
  description:
    "Customer Service queue (owner 2026-11-29: mail is the signal). Open cases with Amazon's 24-hour deadline, hours left, card and send state; a buyer email opens a case, Amazon's reply confirmation closes it; the Seller Central screen snapshot is only a cross-check (screenCheck). digestRu is the ready reminder text. Counts are null only when mail was not read for 45+ min. Walmart/eBay/TikTok are not covered. reconcile=true closes mail-answered cases and builds missing cards first.",
  // reconcile=true retires disabled tasks; the plain call only reads.
  write: true,
  input_schema: { type: "object", properties: { reconcile: { type: "boolean" } }, additionalProperties: false },
  handler: async (args) => {
    if (args.reconcile === true) {
      const r = await reconcileInbox({ budgetMs: 150_000 });
      return { reconcile: r, ...(await inboxStatus()) };
    }
    return inboxStatus();
  },
};

const cancelRequestsTool: JackieTool = {
  name: "cs_cancel_requests",
  description:
    "Buyer cancellation requests (Amazon 'Order cancelation request' notification emails, all store mailboxes) per order, with the order status, total, when we bought the label (Veeqo) and before_shipment: true = the buyer asked to cancel BEFORE the label → shipping it was our fault, a refund refusal is forbidden (owner, 2026-11-02); false = asked after the label; null = not proven / not shipped. days = lookback (default 30). sync_days = first pull notices from Gmail for that many days (backfill, 1–60). before_shipment_only=true filters.",
  // sync_days stores notices and label times; otherwise read + cache only.
  write: true,
  input_schema: {
    type: "object",
    properties: {
      days: { type: "number" },
      sync_days: { type: "number" },
      before_shipment_only: { type: "boolean" },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const days = typeof args.days === "number" && args.days > 0 ? Math.min(args.days, 90) : 30;
    let sync: { created: number; errors: string[] } | null = null;
    if (typeof args.sync_days === "number" && args.sync_days > 0) {
      const n = Math.min(Math.round(args.sync_days), 60);
      sync = await syncCancelNotices(await getConnectedGmailAccounts(), `${n}d`);
    }
    const items = await listCancelRequests({ days, onlyBeforeShipment: args.before_shipment_only === true });
    return {
      sync,
      days,
      total: items.length,
      beforeShipment: items.filter((i) => i.beforeShipment === true).length,
      items,
    };
  },
};

const caseInfoCard: JackieTool = {
  name: "cs_case_info_card",
  description:
    "Build an INFORMATION card (kind 'info', no buttons, nothing to send) for a buyer message that is already answered — e.g. a cancellation requested before shipment discovered after the refusal went out. Fresh case data incl. the cancellation fact; decision_ru overrides the decision line. It appears in cs_cards_pending; post it without buttons (cs_card_published as usual).",
  write: true,
  input_schema: {
    type: "object",
    properties: {
      message_id: { type: "string" },
      amazon_order_id: { type: "string" },
      decision_ru: { type: "string" },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    let id = optionalString(args, "message_id");
    const orderId = optionalString(args, "amazon_order_id");
    if (!id && orderId) {
      const m = await prisma.buyerMessage.findFirst({
        where: { amazonOrderId: orderId, direction: "incoming" },
        orderBy: { receivedAt: "desc" },
      });
      id = m?.id;
    }
    if (!id) throw new Error("message_id or amazon_order_id with an incoming message is required");
    return infoCard(id, optionalString(args, "decision_ru"));
  },
};

const cardAuditTool: JackieTool = {
  name: "cs_card_audit",
  description: "Read the exact prompt evidence for a card: KB IDs/examples, retrieval status, injected matrix rows, owner rules and provider attempts. include_prompt=true includes the saved system and user prompts. Older cards without evidence are explicitly marked unavailable; owner_verbatim cards did not invoke the analyzer.",
  write: false,
  input_schema: { type: "object", properties: { card_id: { type: "string" }, include_prompt: { type: "boolean" } }, required: ["card_id"], additionalProperties: false },
  handler: async (args) => {
    const card = await prisma.csCard.findUniqueOrThrow({ where: { id: requireString(args, "card_id") } });
    const payload = JSON.parse(card.cardJson);
    const row = payload.promptAuditId ? await prisma.setting.findUnique({ where: { key: payload.promptAuditId } }) : null;
    if (!row) return { cardId: card.id, source: payload.draftSource || "historical", evidence: "unavailable", promptAuditId: null };
    const audit = JSON.parse(row.value);
    if (args.include_prompt !== true) { delete audit.systemPrompt; delete audit.userMessage; }
    return { cardId: card.id, promptAuditId: payload.promptAuditId, ...audit };
  },
};

const openThreadsTool: JackieTool = {
  name: "cs_open_threads",
  description: "Open buyer cases, mail-driven (owner 2026-11-29): order, buyer, deadline, hoursLeft, urgency, card link, mail verdict and Seller Central screenCheck. digestRu is the ready reminder text (NO_REPLY when nobody waits).",
  write: false,
  input_schema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => openThreads(),
};

export const tools: JackieTool[] = [cardAuditTool, openThreadsTool, inboxStatusTool, cancelRequestsTool, caseInfoCard, caseProcess, cardsPending, cardPublished, cardActionTool, cardSetReply, tasksList, taskClaim, sendPermit, taskComplete];
