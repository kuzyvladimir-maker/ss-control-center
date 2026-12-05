import { getGmailAccountByEmail, readMessage } from "@/lib/gmail-api";
import { isCaseKey, originalCaseKey, parseAmazonBuyerEmail } from "./gmail-parser";
import { STORE_MAILBOX } from "./case-queue";

type Message = {
  id: string; storeIndex: number; storeName: string; storeEmail: string | null;
  gmailMessageId: string | null; gmailThreadId: string | null; amazonOrderId: string | null;
  customerName: string | null; customerMessage: string | null;
};

/** An orderless conversation needs the independent target Amazon put in the original notification. */
export async function approvedCaseKey(m: Message): Promise<string> {
  const unavailable = () => new Error("The original Amazon notification could not verify this buyer’s conversation. Refresh and try again, or choose manual sending.");
  const mailbox = m.storeEmail?.toLowerCase();
  if (m.amazonOrderId || !mailbox || mailbox !== STORE_MAILBOX[m.storeIndex] ||
      !m.gmailMessageId || !m.gmailThreadId || !m.customerName?.trim()) throw unavailable();
  const account = await getGmailAccountByEmail(mailbox);
  if (account?.storeIndex !== m.storeIndex) throw unavailable();
  const raw = await readMessage(account.refreshToken, m.gmailMessageId);
  if (raw.id !== m.gmailMessageId || raw.threadId !== m.gmailThreadId) throw unavailable();
  const source = parseAmazonBuyerEmail(raw, new Map([[mailbox, {storeIndex: m.storeIndex, storeName: m.storeName}]]));
  const words = (s: string) => s.replace(/\s*View Message\s*$/i, "").replace(/\s+/g, " ").trim();
  if (!source || source.amazonOrderId || source.customerName !== m.customerName || !m.customerMessage || !words(m.customerMessage) ||
      words(source.customerMessage) !== words(m.customerMessage)) throw unavailable();
  const key = originalCaseKey(raw.payload, mailbox);
  if (!isCaseKey(key)) throw unavailable();
  return key;
}
