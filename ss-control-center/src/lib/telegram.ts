const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

export async function sendTelegramMessage(text: string) {
  return sendTelegramMessageTo(CHAT_ID, text);
}

/**
 * Send a message to an arbitrary Telegram chat (so Procurement alerts can
 * target a separate chat / topic from the default one). No-ops if the bot
 * token or the resolved chat id is missing.
 */
export async function sendTelegramMessageTo(
  chatId: string | undefined,
  text: string,
  options?: { messageThreadId?: number }
) {
  if (!BOT_TOKEN || !chatId || BOT_TOKEN === "<bot_token>") {
    console.log("[Telegram] Skipping (not configured):", text);
    return { sent: false, reason: "not-configured" as const };
  }

  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (options?.messageThreadId) {
    body.message_thread_id = options.messageThreadId;
  }

  const res = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    const err = await res.text();
    console.error("[Telegram] Error:", err);
    return { sent: false, reason: "send-failed" as const, error: err };
  }
  // The id lets a caller link to the message it just posted.
  const messageId = await res
    .json()
    .then((j: { result?: { message_id?: number } }) => j?.result?.message_id ?? null)
    .catch(() => null);
  return { sent: true, messageId } as const;
}

/**
 * Walmart-specific notifications channel.
 *
 * Routes to the "Рабочая Группа Salutem" supergroup (id -1003863976883)
 * General topic (thread 1) by default — this is the dedicated team chat
 * for Walmart operations. Used by:
 *   * /api/cron/walmart-cancellation-watchdog
 *   * future Walmart-related alerts (stock outs, returns spikes, etc.)
 *
 * Env vars (set both on Vercel to take effect):
 *   TELEGRAM_WALMART_CHAT_ID    e.g. -1003863976883
 *   TELEGRAM_WALMART_THREAD_ID  e.g. 1 (General topic). Omit if the group
 *                               doesn't have forum topics enabled.
 *
 * Falls back to the default TELEGRAM_CHAT_ID (Jackie's DM) when not set,
 * so a fresh deployment still sees alerts somewhere instead of silently
 * dropping them.
 */
export async function sendWalmartTelegram(text: string) {
  const chatId = process.env.TELEGRAM_WALMART_CHAT_ID || CHAT_ID;
  const threadIdRaw = process.env.TELEGRAM_WALMART_THREAD_ID;
  const threadId = threadIdRaw ? Number(threadIdRaw) : undefined;
  if (!process.env.TELEGRAM_WALMART_CHAT_ID && CHAT_ID) {
    console.warn(
      "[Telegram walmart] Using TELEGRAM_CHAT_ID fallback (set TELEGRAM_WALMART_CHAT_ID to target Рабочая Группа Salutem)",
    );
  }
  return sendTelegramMessageTo(
    chatId,
    text,
    threadId && Number.isFinite(threadId)
      ? { messageThreadId: threadId }
      : undefined,
  );
}

/**
 * Account Health Critical Alerts channel.
 *
 * Routing:
 *   TELEGRAM_ALERT_CHAT_ID    Required to target a group. For a group chat
 *                             this is the negative id like -1001234567890.
 *                             Falls back to the default TELEGRAM_CHAT_ID
 *                             (typically Jackies DM) only when the alert
 *                             chat isn't configured yet.
 *   TELEGRAM_ALERT_THREAD_ID  Optional. When the alert chat is a supergroup
 *                             with topics enabled, set this to the topic
 *                             (forum thread) id so messages land in a
 *                             specific topic instead of the General feed.
 *
 * Returns the Telegram message id when sent so the caller can persist it
 * on the CriticalAlert row.
 */
export async function sendCriticalAlert(text: string): Promise<{
  sent: boolean;
  messageId?: string;
  reason?: string;
}> {
  const chatId = process.env.TELEGRAM_ALERT_CHAT_ID || CHAT_ID;
  const threadIdRaw = process.env.TELEGRAM_ALERT_THREAD_ID;
  const threadId = threadIdRaw ? Number(threadIdRaw) : undefined;
  if (!BOT_TOKEN || !chatId || BOT_TOKEN === "<bot_token>") {
    console.log("[Telegram alert] Skipping (not configured):", text);
    return { sent: false, reason: "not-configured" };
  }
  if (!process.env.TELEGRAM_ALERT_CHAT_ID) {
    // One-line breadcrumb so Vladimir sees that alerts are going to the
    // shared chat — easy signal to set a dedicated chat id later.
    console.warn(
      "[Telegram alert] Using TELEGRAM_CHAT_ID fallback (TELEGRAM_ALERT_CHAT_ID not set)"
    );
  }
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: "Markdown",
    disable_web_page_preview: false,
  };
  if (threadId && Number.isFinite(threadId)) {
    body.message_thread_id = threadId;
  }
  const res = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) {
    const err = await res.text();
    console.error("[Telegram alert] Error:", err);
    return { sent: false, reason: "send-failed" };
  }
  const data = (await res.json()) as {
    ok?: boolean;
    result?: { message_id?: number };
  };
  return { sent: true, messageId: String(data.result?.message_id ?? "") };
}
