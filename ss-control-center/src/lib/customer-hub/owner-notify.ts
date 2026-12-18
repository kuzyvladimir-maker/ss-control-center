/**
 * The command center talks to the owner itself (owner, 2026-11-29: Jackie is
 * out of the Customer Service chain). Hard-coded, no model in between:
 *   - a short Telegram note in the Customer Hub topic when a case needs his
 *     decision, with a link to the case in the command center;
 *   - the reminder digest four times a day (inbox-watch.ts builds the text).
 * The decision itself is made in the command center
 * (/api/customer-hub/cards/[id]/action), never in Telegram.
 */
import { prisma } from "@/lib/prisma";
import { sendTelegramMessageTo } from "@/lib/telegram";
import { markPublished, pendingCards } from "./cs-cards";
import { openThreads } from "./inbox-watch";
import { caseEvidence, loadQueueSources } from "./case-queue";
import { isAutoSend, nothingSent } from "./cs-tasks";
import { ACTIVE_CS_STORES } from "./config";
import { SEND_APPROVAL_TTL_H } from "./send-verification";

/** Project group «GitHub · ss-control-center», topic 42 (Customer Hub). Not secrets. */
const CS_CHAT_ID = process.env.TELEGRAM_CS_CHAT_ID || "-1003924739153";
const CS_THREAD_ID = Number(process.env.TELEGRAM_CS_THREAD_ID || 42);
const HUB_URL = (process.env.NEXT_PUBLIC_APP_URL || "https://salutemsolutions.info").replace(/\/$/, "");
/** Reminder hours, America/New_York (owner, 2026-11-06: four times a day). */
export const DIGEST_HOURS_ET = [9, 13, 17, 21];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const caseUrl = (messageId: string) => `${HUB_URL}/customer-hub?message=${encodeURIComponent(messageId)}`;

interface PendingCard {
  cardId: string;
  kind?: string;
  buyerMessageId: string;
  orderId: string | null;
  deadline?: string;
  hoursLeft?: number;
  alertRu?: string | null;
  missingRu?: string | null;
}

/** The note the owner gets: who, what order, how much time is left, where to decide. Pure. */
export function cardNoteHtml(card: PendingCard, buyer: string | null, now = new Date()): string {
  const lines = [`<b>Customer Service: ${card.kind === "info" ? "информация по обращению" : "нужно ваше решение"}</b>`];
  lines.push(esc(`${buyer || "Покупатель"} · ${card.orderId || "без номера заказа"}`));
  if (card.deadline) {
    const due = new Date(card.deadline);
    const when = due.toLocaleString("ru-RU", { timeZone: "America/New_York", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const h = (due.getTime() - now.getTime()) / 3600_000;
    lines.push(h <= 0 ? `Срок ответа прошёл ${when} ET (просрочено на ${Math.max(1, Math.round(-h))} ч)` : `Ответить до ${when} ET (осталось ${Math.max(1, Math.round(h))} ч)`);
  }
  if (card.alertRu) lines.push(esc(card.alertRu));
  if (card.missingRu) lines.push("Не хватает данных для решения — посмотрите, чего именно.");
  lines.push(`<a href="${caseUrl(card.buyerMessageId)}">Открыть в командном центре</a>`);
  return lines.join("\n");
}

/**
 * Tell the owner about every card that is ready and not yet announced, then
 * mark it published. Called by the sync and reconcile crons. A card whose
 * note could not be sent stays PENDING and is retried on the next run.
 */
/**
 * Buyer names for the notes. The hub row often has none (Amazon's relay email
 * hides it); the mail history does — the same fallback the queue view uses.
 */
async function buyerNames(messageIds: string[]): Promise<Map<string, string | null>> {
  const [messages, src] = await Promise.all([prisma.buyerMessage.findMany({ where: { id: { in: messageIds } } }), loadQueueSources()]);
  return new Map(messages.map((m) => [m.id, m.customerName || caseEvidence(m, src).buyer]));
}

export async function notifyPendingCards(limit = 10): Promise<{ notified: string[]; errors: string[] }> {
  const cards = (await pendingCards(limit)) as PendingCard[];
  const notified: string[] = [];
  const errors: string[] = [];
  if (!cards.length) return { notified, errors };
  const names = await buyerNames(cards.map((c) => c.buyerMessageId));
  for (const card of cards) {
    const buyer = names.get(card.buyerMessageId) ?? null;
    const res = await sendTelegramMessageTo(CS_CHAT_ID, cardNoteHtml(card, buyer), { messageThreadId: CS_THREAD_ID });
    if (!res.sent) {
      errors.push(`${card.cardId}: ${"error" in res && res.error ? String(res.error).slice(0, 160) : res.reason}`);
      continue;
    }
    try {
      await markPublished(card.cardId, String(res.messageId ?? "sent"));
      notified.push(card.cardId);
    } catch (e) {
      errors.push(`${card.cardId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { notified, errors };
}

/** The same note without markup, for a relay that posts plain text. Pure. */
export function cardNoteText(card: PendingCard, buyer: string | null, now = new Date()): string {
  return cardNoteHtml(card, buyer, now)
    .replace(/<a href="([^"]+)">([^<]*)<\/a>/g, "$2: $1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Notes that are ready but not yet delivered, as plain text — for the relay
 * on the agent server (ops/customer-service/owner-notify.py), which posts
 * them when the hub's own bot cannot. No model is involved on either path.
 */
export async function pendingNotes(limit = 10): Promise<{ cardId: string; text: string }[]> {
  const [cards, alerts] = await Promise.all([pendingCards(limit) as Promise<PendingCard[]>, pendingSendAlerts()]);
  if (!cards.length) return alerts;
  const names = await buyerNames(cards.map((c) => c.buyerMessageId));
  return [...alerts, ...cards.map((c) => ({ cardId: c.cardId, text: cardNoteText(c, names.get(c.buyerMessageId) ?? null) }))];
}

/**
 * An approved reply that did not go out (owner, 2026-12-18: «у меня нарисовано,
 * что отправлено, а по факту не отправлено… уже в который раз»). The hub
 * repeats a failed attempt by itself; this note is for what is left after
 * that: the attempts ran out, the result of a Send click stayed unconfirmed,
 * or the reply has waited too long for the VPS screen. One note per event,
 * delivered through the same relay as the card notes.
 */
export const SEND_ALERT_PREFIX = "send-alert:";
/** One Setting row per delivered note: two acknowledgements at once cannot overwrite each other. */
const SEND_ALERT_KEY = "cs_send_alert_v2:";
/** Nothing older than the day these notes were switched on is reported. */
const SEND_ALERTS_SINCE = new Date("2026-12-18T15:00:00Z");
const SEND_ALERT_WINDOW_H = 48;
/** An approved reply still not sent after this long is worth a note. */
export const SEND_WAIT_ALERT_MIN = 45;
/** A pressed Send with no confirmation email from Amazon after this long. */
export const SEND_UNCONFIRMED_ALERT_MIN = 20;

const SEND_ERROR_RU: [RegExp, string][] = [
  [/^readback_hash_mismatch$|^clipboard_/, "текст ответа не встал в поле Seller Central"],
  [/^hands_|^CalledProcessError$|^TimeoutExpired$|^terminated$/, "сбой управления экраном VPS"],
  [/^UIA /, "экран Seller Central не удалось прочитать"],
  [/thread_|last_buyer_message_differs|seller_already_last|approved_body_already_present/, "переписка в Seller Central изменилась после утверждения"],
];
const sendErrorRu = (error: string | null) => SEND_ERROR_RU.find(([re]) => re.test(error || ""))?.[1] ?? (error ? `код ${error}` : "причина не записана");

export type SendAlertKind = "failed" | "unresolved" | "unconfirmed" | "waiting";

/** The note itself. Pure. */
export function sendAlertText(kind: SendAlertKind, who: { buyer: string | null; orderId: string | null; messageId: string }, detail: { error?: string | null; minutes?: number } = {}): string {
  const head = `${who.buyer || "Покупатель"} · ${who.orderId || "без номера заказа"}`;
  const link = `Открыть в командном центре: ${caseUrl(who.messageId)}`;
  if (kind === "waiting")
    return ["Customer Service: утверждённый ответ ЕЩЁ НЕ отправлен", head, `Ждёт отправки уже ${detail.minutes} мин: экран VPS занят другой задачей или отправщик не на связи. Отправится сам, как только экран освободится.`, "Вручную в Seller Central не отправляйте, пока кейс стоит на автоотправке: агент может нажать Send в ту же минуту, и покупатель получит два ответа. Хотите отправить сами — сначала переключите кейс на ручную отправку.", link].join("\n");
  if (kind === "unconfirmed")
    return ["Customer Service: отправка не подтверждена", head, `Агент нажал Send ${detail.minutes} мин назад, письмо-подтверждение Amazon не пришло. Повторно не отправляем — проверьте переписку в Seller Central.`, link].join("\n");
  if (kind === "unresolved")
    return ["Customer Service: отправка не подтверждена", head, "Попытка оборвалась после разрешения на Send; ушёл ли ответ — неизвестно. Повторно не отправляем — проверьте переписку в Seller Central.", link].join("\n");
  return ["Customer Service: утверждённый ответ НЕ отправлен", head, `Автоотправка не прошла, покупателю ничего не ушло. Причина: ${sendErrorRu(detail.error ?? null)}.`, "В кейсе: «Try auto-send again» или отправьте вручную.", link].join("\n");
}

/** When the sender recorded its click on Send — null when no click is on record. */
function sendClickedAt(resultJson: string | null): Date | null {
  try {
    const at = (JSON.parse(resultJson || "{}") as { sendClickedAt?: unknown }).sendClickedAt;
    const date = typeof at === "string" ? new Date(at) : null;
    return date && Number.isFinite(date.getTime()) ? date : null;
  } catch {
    return null;
  }
}

export async function pendingSendAlerts(now = new Date(), db = prisma, namesOf: (ids: string[]) => Promise<Map<string, string | null>> = buyerNames): Promise<{ cardId: string; text: string }[]> {
  const since = new Date(Math.max(now.getTime() - SEND_ALERT_WINDOW_H * 3600_000, SEND_ALERTS_SINCE.getTime()));
  // Newest first: old, already reported rows can never push a fresh failure out of the page.
  const tasks = await db.csTask.findMany({
    where: { kind: "SEND", storeIndex: { in: ACTIVE_CS_STORES }, status: { in: ["FAILED", "BLOCKED", "UNKNOWN", "QUEUED"] }, updatedAt: { gte: since } },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  const due: { id: string; kind: SendAlertKind; task: (typeof tasks)[number]; minutes?: number }[] = [];
  for (const t of tasks) {
    if (!isAutoSend(t)) continue;
    const minutes = (from: Date | null) => (from ? Math.floor((now.getTime() - from.getTime()) / 60_000) : 0);
    if (t.status === "FAILED" || t.status === "BLOCKED") {
      due.push({ id: `${SEND_ALERT_PREFIX}${t.id}:${t.updatedAt.getTime()}:failed`, kind: nothingSent(t) ? "failed" : "unresolved", task: t });
    } else if (t.status === "UNKNOWN") {
      if (minutes(t.updatedAt) < SEND_UNCONFIRMED_ALERT_MIN) continue;
      // "The agent pressed Send" is said only when the click itself is on record;
      // a claim that died after the permit is reported as unknown.
      const clicked = sendClickedAt(t.resultJson);
      due.push({ id: `${SEND_ALERT_PREFIX}${t.id}:${t.updatedAt.getTime()}:unconfirmed`, kind: clicked ? "unconfirmed" : "unresolved", task: t, minutes: clicked ? minutes(clicked) : undefined });
    } else if (t.approvedAt && minutes(t.approvedAt) >= SEND_WAIT_ALERT_MIN && minutes(t.approvedAt) < SEND_APPROVAL_TTL_H * 60) {
      // Only a reply still in the queue. One the sender holds right now (CLAIMED) may be
      // seconds from Send: a note then could make the owner answer by hand on top of it.
      due.push({ id: `${SEND_ALERT_PREFIX}${t.id}:${t.approvedAt.getTime()}:waiting`, kind: "waiting", task: t, minutes: minutes(t.approvedAt) });
    }
  }
  if (!due.length) return [];
  const told = await db.setting.findMany({ where: { key: { in: due.map((d) => SEND_ALERT_KEY + d.id) } }, select: { key: true } });
  const delivered = new Set(told.map((row) => row.key.slice(SEND_ALERT_KEY.length)));
  const owed = due.filter((d) => !delivered.has(d.id));
  if (!owed.length) return [];
  const messages = await db.buyerMessage.findMany({ where: { id: { in: owed.map((d) => d.task.buyerMessageId) } } });
  const names = await namesOf(messages.map((m) => m.id)).catch(() => new Map<string, string | null>());
  const out: { cardId: string; text: string }[] = [];
  for (const d of owed) {
    const m = messages.find((x) => x.id === d.task.buyerMessageId);
    // Answered meanwhile (by hand, or Amazon's confirmation arrived): nothing to say.
    if (!m || m.responseSentAt || m.status === "SENT" || m.status === "RESOLVED") continue;
    out.push({ cardId: d.id, text: sendAlertText(d.kind, { buyer: names.get(m.id) ?? m.customerName, orderId: d.task.amazonOrderId, messageId: m.id }, { error: d.task.error, minutes: d.minutes }) });
  }
  return out;
}

const SEND_ALERT_ID = /^send-alert:[a-z0-9]{1,40}:\d{1,16}:(?:failed|unconfirmed|waiting)$/;

export async function markSendAlertDelivered(id: string, now = new Date(), db = prisma): Promise<void> {
  if (!SEND_ALERT_ID.test(id)) throw new Error("not a send alert");
  const key = SEND_ALERT_KEY + id;
  const value = now.toISOString();
  await db.setting.upsert({ where: { key }, create: { key, value }, update: {} });
  // Rows older than the reporting window can never be asked for again.
  const stale = new Date(now.getTime() - 2 * SEND_ALERT_WINDOW_H * 3600_000).toISOString();
  await db.setting.deleteMany({ where: { key: { startsWith: SEND_ALERT_KEY }, value: { lt: stale } } }).catch(() => undefined);
}

const DIGEST_SENT_KEY = "cs_digest_sent_v1";
/** "2026-11-29 17" — one reminder per Eastern reminder hour. */
export function digestKey(now = new Date()): string {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return `${day} ${String(etHour(now)).padStart(2, "0")}`;
}

/** Is a reminder owed right now? Returns its text, or null (wrong hour, already sent, nobody waiting). */
export async function digestDue(now = new Date(), force = false): Promise<{ key: string; text: string } | null> {
  if (!force && !DIGEST_HOURS_ET.includes(etHour(now))) return null;
  const key = digestKey(now);
  if (!force) {
    const row = await prisma.setting.findUnique({ where: { key: DIGEST_SENT_KEY } });
    if (row?.value === key) return null;
  }
  const view = await openThreads(now);
  if (view.digestRu === "NO_REPLY") return null;
  return { key, text: `${view.digestRu}\n\nОткрыть командный центр: ${HUB_URL}/customer-hub` };
}

export async function markDigestSent(key: string): Promise<void> {
  await prisma.setting.upsert({ where: { key: DIGEST_SENT_KEY }, create: { key: DIGEST_SENT_KEY, value: key }, update: { value: key } });
}

/** Hour of day in America/New_York, DST-proof. */
export function etHour(now = new Date()): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(now)) % 24;
}

/**
 * The reminder: who is still waiting. Silent when nobody is, and sent once
 * per reminder hour whichever path delivers it (this one or the relay).
 */
export async function sendDigest(force = false): Promise<{ sent: boolean; reason?: string }> {
  const due = await digestDue(new Date(), force);
  if (!due) return { sent: false, reason: "not due, already sent or nobody waiting" };
  const res = await sendTelegramMessageTo(CS_CHAT_ID, esc(due.text), { messageThreadId: CS_THREAD_ID });
  if (!res.sent) return { sent: false, reason: "error" in res && res.error ? String(res.error).slice(0, 200) : res.reason };
  await markDigestSent(due.key);
  return { sent: true };
}

/** Can the hub's bot post into the Customer Hub topic? For the cron's ?probe=1. No secrets returned. */
export async function probeBot(): Promise<Record<string, unknown>> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { configured: false };
  const call = async (method: string, query = "") =>
    fetch(`https://api.telegram.org/bot${token}/${method}${query}`).then((r) => r.json()).catch((e) => ({ ok: false, description: String(e) }));
  const me = await call("getMe");
  const chat = await call("getChat", `?chat_id=${CS_CHAT_ID}`);
  const member = me.ok ? await call("getChatMember", `?chat_id=${CS_CHAT_ID}&user_id=${me.result.id}`) : null;
  return {
    configured: true,
    bot: me.ok ? me.result.username : me.description,
    chat: chat.ok ? { title: chat.result.title, isForum: chat.result.is_forum } : chat.description,
    membership: member ? (member.ok ? member.result.status : member.description) : null,
    thread: CS_THREAD_ID,
  };
}
