import { createHash } from "node:crypto";

/**
 * Auto-send switch (owner, 2026-11-29). ON only while Setting
 * `cs_send_transport_v1` holds exactly the sender's name. The owner turns it
 * on and off himself on the hub screen; off is also the emergency stop: the
 * sender asks the hub for a one-time permit right before it presses Send, and
 * a switched-off hub refuses it.
 *
 * The sender is path B: Windows UI Automation on the account's own VPS
 * (ops/customer-service/cs_reply_uia.py). It finds the thread by the exact
 * order number and buyer, pastes the approved text, reads the field back,
 * presses Send once and proves the reply stands in the thread. The earlier
 * value "screen_clipboard_v1" (screenshots and clicks at coordinates) was
 * retired after review and enables nothing.
 */
export const SEND_TRANSPORT_KEY = "cs_send_transport_v1";
export const SEND_TRANSPORT_MODE = "uia_v1";
/** Who switched it and when — the last 30 changes, newest first. */
export const SEND_TRANSPORT_LOG_KEY = "cs_send_transport_log_v1";
/** The sender's check-in: written when it asks the hub for work. */
export const SEND_EXECUTOR_SEEN_KEY = "cs_send_executor_seen_v1";
/** A sender that has not checked in for this long is shown as not running. */
export const SEND_EXECUTOR_LIVE_MIN = 20;
/** An approval older than this must be given again before anything is sent. */
export const SEND_APPROVAL_TTL_H = 24;
/**
 * A permit to press Send lives this long; the click must fall inside it. Short
 * on purpose: it is also how long a Send already permitted can outlive the
 * owner switching auto-send off.
 */
export const SEND_PERMIT_TTL_S = 30;
/** A claim older than this can no longer get a permit. */
export const SEND_CLAIM_MAX_MIN = 30;
/**
 * Times in a send report are on the HUB's clock: the executor takes the
 * permit's `issuedAt` and adds the time it measured itself since the permit
 * arrived. So no clock difference has to be forgiven — only rounding.
 */
const CLOCK_TOLERANCE_MS = 2_000;

type SettingReader = { setting: { findUnique(args: { where: { key: string } }): Promise<{ value: string } | null> } };
type SettingWriter = SettingReader & {
  setting: SettingReader["setting"] & {
    upsert(args: { where: { key: string }; update: { value: string }; create: { key: string; value: string } }): Promise<unknown>;
  };
};

export async function sendTransportEnabled(db: SettingReader): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: SEND_TRANSPORT_KEY } });
  return row?.value === SEND_TRANSPORT_MODE;
}

const put = (db: SettingWriter, key: string, value: string) => db.setting.upsert({ where: { key }, update: { value }, create: { key, value } });

function parse<T>(raw: string | null | undefined, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** The owner's switch. `actor` is recorded with every change. */
export async function setSendTransport(db: SettingWriter, enabled: boolean, actor: string, now = new Date()) {
  await put(db, SEND_TRANSPORT_KEY, enabled ? SEND_TRANSPORT_MODE : "off");
  const log = parse<{ at: string; enabled: boolean; by: string }[]>((await db.setting.findUnique({ where: { key: SEND_TRANSPORT_LOG_KEY } }))?.value, []);
  await put(db, SEND_TRANSPORT_LOG_KEY, JSON.stringify([{ at: now.toISOString(), enabled, by: actor }, ...log].slice(0, 30)));
}

export interface ExecutorSeen {
  at: string;
  /** What the sender on the server is set to: "live" sends, "dry-run" and "off" never press Send. */
  mode: string;
}

/** Called when the sender asks for work. Written at most once in five minutes, or when its mode changes. */
export async function noteExecutorSeen(db: SettingWriter, mode: string, now = new Date()) {
  const prior = parse<ExecutorSeen | null>((await db.setting.findUnique({ where: { key: SEND_EXECUTOR_SEEN_KEY } }))?.value, null);
  if (prior && prior.mode === mode && now.getTime() - Date.parse(prior.at) < 5 * 60_000) return;
  await put(db, SEND_EXECUTOR_SEEN_KEY, JSON.stringify({ at: now.toISOString(), mode } satisfies ExecutorSeen));
}

/**
 * The sender's working hours, Eastern Time: it runs from 08:00 and stops at 22:00
 * (the VPS side enforces the same rule — cs_uia_reader.require_live_hours). A reply
 * approved at night goes out in the morning; the screen says so instead of "not on duty".
 */
export const SEND_LIVE_HOURS_ET: readonly [number, number] = [8, 22];
const ET_HOUR = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" });
export function sendNightPause(now = new Date()): boolean {
  const hour = Number(ET_HOUR.format(now));
  return hour < SEND_LIVE_HOURS_ET[0] || hour >= SEND_LIVE_HOURS_ET[1];
}

export interface AutoSendState {
  /** The owner's switch. */
  enabled: boolean;
  /** The sender on the VPS side checked in recently and is set to really send. */
  executorLive: boolean;
  /** Outside the sender's working hours (08:00–22:00 Eastern): approved replies wait for the morning. */
  nightPause: boolean;
  executorSeenAt: string | null;
  executorMode: string | null;
  changedAt: string | null;
  changedBy: string | null;
}

export async function autoSendState(db: SettingReader, now = new Date()): Promise<AutoSendState> {
  const [enabled, seenRow, logRow] = await Promise.all([
    sendTransportEnabled(db),
    db.setting.findUnique({ where: { key: SEND_EXECUTOR_SEEN_KEY } }),
    db.setting.findUnique({ where: { key: SEND_TRANSPORT_LOG_KEY } }),
  ]);
  const seen = parse<ExecutorSeen | null>(seenRow?.value, null);
  const last = parse<{ at: string; by: string }[]>(logRow?.value, [])[0] ?? null;
  const age = seen ? now.getTime() - Date.parse(seen.at) : Infinity;
  const nightPause = sendNightPause(now);
  return {
    enabled,
    executorLive: Boolean(!nightPause && seen && seen.mode === "live" && age >= 0 && age < SEND_EXECUTOR_LIVE_MIN * 60_000),
    nightPause,
    executorSeenAt: seen?.at ?? null,
    executorMode: seen?.mode ?? null,
    changedAt: last?.at ?? null,
    changedBy: last?.by ?? null,
  };
}

export const bodyHash = (body: string) => createHash("sha256").update(body).digest("hex");
/** A claim is named by the hash of its token, so the token itself is never stored twice. */
export const claimMark = (claimToken: string) => createHash("sha256").update(claimToken).digest("hex").slice(0, 24);
/** `claimedBy` is "<vps label>#<token>"; the token is whatever follows the LAST "#". */
export const claimTokenOf = (claimedBy: string | null | undefined): string => {
  const s = claimedBy || "";
  const i = s.lastIndexOf("#");
  return i >= 0 ? s.slice(i + 1) : "";
};

/** The hub's record of the one permit issued for a claim (kept in the task's resultJson). */
export interface IssuedPermit {
  id: string;
  claim: string;
  issuedAt: string;
  expiresAt: string;
  orderId: string;
  bodySha256: string;
}

export function readPermit(resultJson: string | null | undefined): IssuedPermit | null {
  const p = parse<{ permit?: IssuedPermit } | null>(resultJson, null)?.permit;
  return p && typeof p.id === "string" && typeof p.claim === "string" ? p : null;
}

export interface SentVerification {
  source?: string;
  method?: string;
  storeIndex?: number;
  orderId?: string;
  bodySha256?: string;
  observedAt?: string;
  sentAt?: string;
  sellerMessageVisible?: boolean;
  evidenceRef?: string;
  processingResponse?: boolean;
  afterReload?: boolean;
  followsBuyerMessage?: boolean;
  /** The permit the hub issued for this Send click. */
  permit?: string;
}

const FAIL = "Sent requires fresh in-thread confirmation bound to account, order, the exact approved body and the hub's send permit";

/**
 * Proof that the approved text is in the thread, sent by this claim.
 *
 * Only the UI Automation sender can report a send ("uia_read"): it must name
 * the permit the hub issued for this very claim, the Send click must fall
 * inside the permit's life (hub clock, see CLOCK_TOLERANCE_MS), and the thread
 * must have been read again after a reload with the seller's message standing
 * after the buyer's and no "Processing Response" left. The observation time
 * is later than the click, and using it as "sent at" could swallow a
 * follow-up that arrived in between.
 *
 * The report is the sender's own word. What makes it independent is Amazon's
 * confirmation email: a send the mail history does not confirm is listed as
 * unconfirmed (inbox-watch.ts, `unconfirmedSends`).
 */
export function verifySentEvidence(
  task: { storeIndex: number; amazonOrderId: string | null; payloadJson: string; claimedAt: Date | null; claimedBy?: string | null; resultJson?: string | null },
  result: Record<string, unknown> | undefined,
  now = new Date(),
) {
  const p = result?.sentVerification as SentVerification | undefined;
  const body = JSON.parse(task.payloadJson).body as string;
  const observedAt = Date.parse(p?.observedAt || "");
  const sentAt = Date.parse(p?.sentAt || "");
  const permit = readPermit(task.resultJson);
  const token = claimTokenOf(task.claimedBy);
  const claimedAt = task.claimedAt?.getTime() ?? NaN;
  const ok =
    Boolean(p) &&
    p!.source === "seller_central_screen" &&
    p!.method === "uia_read" &&
    p!.processingResponse === false &&
    p!.afterReload === true &&
    p!.followsBuyerMessage === true &&
    p!.sellerMessageVisible === true &&
    p!.storeIndex === task.storeIndex &&
    Boolean(task.amazonOrderId) &&
    p!.orderId === task.amazonOrderId &&
    Boolean(p!.evidenceRef?.trim()) &&
    p!.bodySha256 === bodyHash(body) &&
    // The permit: issued by the hub, for this claim, for this order and text.
    Boolean(permit && token) &&
    permit!.claim === claimMark(token) &&
    p!.permit === permit!.id &&
    permit!.orderId === task.amazonOrderId &&
    permit!.bodySha256 === bodyHash(body) &&
    // The Send click: after the claim, inside the permit's life, before the observation.
    Number.isFinite(sentAt) &&
    Number.isFinite(claimedAt) &&
    sentAt >= claimedAt &&
    sentAt >= Date.parse(permit!.issuedAt) &&
    sentAt <= Date.parse(permit!.expiresAt) + CLOCK_TOLERANCE_MS &&
    // The observation: after the click, not in the future, not older than an hour.
    Number.isFinite(observedAt) &&
    observedAt >= sentAt &&
    observedAt <= now.getTime() + CLOCK_TOLERANCE_MS &&
    now.getTime() - observedAt <= 3_600_000;
  if (!ok) throw Error(FAIL);
  return p!;
}

/**
 * A person's (or the collector's) reading of the thread for the execution
 * journal: the approved text was seen in the thread after a reload. It records
 * an observation only — it never completes a send task; that takes
 * verifySentEvidence above.
 */
export function verifyScreenObservation(
  record: { storeIndex: number; amazonOrderId: string | null; payloadJson: string; claimedAt: Date | null },
  result: Record<string, unknown> | undefined,
  now = new Date(),
) {
  const p = result?.sentVerification as SentVerification | undefined;
  const body = JSON.parse(record.payloadJson).body as string;
  const at = Date.parse(p?.observedAt || "");
  const ok =
    Boolean(p) &&
    p!.source === "seller_central_screen" &&
    p!.method === "screen_read" &&
    p!.processingResponse === false &&
    p!.afterReload === true &&
    p!.storeIndex === record.storeIndex &&
    Boolean(record.amazonOrderId) &&
    p!.orderId === record.amazonOrderId &&
    p!.sellerMessageVisible === true &&
    Boolean(p!.evidenceRef?.trim()) &&
    p!.bodySha256 === bodyHash(body) &&
    Number.isFinite(at) &&
    Boolean(record.claimedAt) &&
    at >= record.claimedAt!.getTime() &&
    at <= now.getTime() &&
    now.getTime() - at <= 3_600_000;
  if (!ok) throw Error("Sent requires fresh in-thread screen confirmation bound to account, order and exact approved body");
  return p!;
}

export function executionState(task: { status: string; approvedAt: Date | null; resultJson: string | null }) {
  if (task.status === "SENT_VERIFIED") return "sent_verified";
  if (task.status === "CLAIMED") return "pending";
  if (["FAILED", "UNKNOWN", "CANCELLED", "BLOCKED", "DONE"].includes(task.status)) return "blocked";
  return task.approvedAt ? "approved" : "blocked";
}
