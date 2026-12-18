/**
 * Relay endpoint for the owner's notifications (owner, 2026-11-29: the command
 * center notifies him itself, no agent in between).
 *
 * GET  → what is owed right now: one plain-text note per ready card, one per
 *        approved reply that did not go out, and, at a reminder hour, the digest. The relay on the agent server
 *        (ops/customer-service/owner-notify.py — a cron script, no model)
 *        posts each text to the Customer Hub topic as is.
 * POST → { sent: [{ cardId, telegramMessageId }], digestKey? } marks them
 *        delivered, so nothing is posted twice.
 *
 * The hub's own bot delivers the same notes when its token works; whichever
 * path delivers first wins.
 */
import { verifyJackieAuth } from "@/lib/jackie-mcp/registry";
import { markPublished } from "@/lib/customer-hub/cs-cards";
import { SEND_ALERT_PREFIX, digestDue, markDigestSent, markSendAlertDelivered, pendingNotes } from "@/lib/customer-hub/owner-notify";

export const maxDuration = 60;

export async function GET(request: Request) {
  const error = verifyJackieAuth(request.headers.get("authorization"));
  if (error) return Response.json({ error }, { status: 401 });
  const [notes, digest] = await Promise.all([pendingNotes(), digestDue()]);
  return Response.json({ notes, digest }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const error = verifyJackieAuth(request.headers.get("authorization"));
  if (error) return Response.json({ error }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { sent?: { cardId?: string; telegramMessageId?: string }[]; digestKey?: string };
  const marked: string[] = [];
  const errors: string[] = [];
  for (const s of Array.isArray(body.sent) ? body.sent : []) {
    if (!s?.cardId) continue;
    try {
      // A note about a reply that did not go out carries its own key, not a card.
      if (s.cardId.startsWith(SEND_ALERT_PREFIX)) await markSendAlertDelivered(s.cardId);
      else await markPublished(s.cardId, String(s.telegramMessageId || "relay"));
      marked.push(s.cardId);
    } catch (e) {
      errors.push(`${s.cardId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (typeof body.digestKey === "string" && /^\d{4}-\d{2}-\d{2} \d{2}$/.test(body.digestKey)) await markDigestSent(body.digestKey);
  return Response.json({ marked, errors });
}
