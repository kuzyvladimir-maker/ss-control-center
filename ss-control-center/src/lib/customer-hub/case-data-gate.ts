/**
 * Minimum case data set — pure definitions and the completeness gate.
 *
 * Owner rule (2026-10-20): no final decision without the mandatory data;
 * the hub must FETCH missing items itself through a chain of sources, and
 * only when every source is exhausted does the case go to the owner with a
 * Russian note "what we searched, where, what is missing".
 * Chains: docs/wiki/customer-hub-vps-send.md. Collector: case-data.ts.
 */

import type { DecisionEvidence, DecisionPlan } from "./decision-facts";
import type { ListingInquiry } from "./listing-inquiry";
import { cancelFactRu, type CancelRequestFact } from "./cancel-rules";

export type CaseDataKey = "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7" | "M8";

export const MINIMUM: Record<CaseDataKey, { labelRu: string; chain: string[] }> = {
  M1: { labelRu: "текст покупателя", chain: ["Gmail (уведомление Amazon)", "Seller Central через VPS"] },
  M2: {
    labelRu: "переписка по заказу",
    chain: ["база хаба", "ваши ответы из писем-подтверждений Amazon", "Seller Central через VPS"],
  },
  M3: {
    labelRu: "заказ: статус, состав, сумма, дата",
    chain: ["SP-API Orders", "копия заказа в базе", "Veeqo", "Seller Central через VPS"],
  },
  M4: { labelRu: "даты Ship by / Deliver by", chain: ["SP-API Orders", "копия заказа в базе", "Seller Central через VPS"] },
  M5: {
    labelRu: "отгрузка: перевозчик, купленный сервис и его обещанная дата доставки, уровень доставки покупателя, трек, Buy Shipping",
    chain: ["Veeqo", "Shipping Labels (купленная этикетка)", "Seller Central через VPS"],
  },
  M6: {
    labelRu: "трекинг и статус доставки (доставлен/нет, даты, хронология сканов, задержки)",
    chain: [
      "Veeqo (события отгрузки)",
      "API перевозчика (USPS/UPS/FedEx)",
      "сохранённый трекинг",
      "Seller Central → Delivery Information через VPS (только чтение)",
    ],
  },
  M7: { labelRu: "тип товара Frozen/Dry (теги Veeqo)", chain: ["теги Veeqo первой позиции", "теги Veeqo всех позиций"] },
  M8: {
    labelRu: "что уже сделано: возвраты, замены, A-to-Z, chargeback",
    chain: ["SP-API Finances (возвраты)", "A-to-Z / chargeback в базе", "наши ответы по заказу", "Seller Central через VPS"],
  },
};

/**
 * Facts the playbook of 2026-11-29 uses (section A, F12–F15, F8) for which the
 * hub has NO source today. They never block a case; the writer is told they
 * are unknown so it cannot invent them (the owner corrected an invented
 * packaging twice), and the matrix lists them as open.
 */
export const NOT_COLLECTED: Array<{ labelRu: string; en: string }> = [
  { labelRu: "упаковка именно этого товара (кулер или фольга, сколько гелевых пакетов, был ли доп. лёд)", en: "the packaging used for this product (foam cooler or foil wrap, number of gel packs, extra ice)" },
  { labelRu: "что видно на фото доставки и кто принял посылку, если этого нет в тексте скана", en: "what the delivery photo shows / who signed, beyond the scan wording" },
  { labelRu: "тип адреса (дом, квартира, организация, почтовый ящик)", en: "the destination type (house, apartment, business, PO box)" },
  { labelRu: "значки Seller Central: Claims Protected, OTDR Protected, A-to-z eligible", en: "the Seller Central badges (Claims Protected, OTDR Protected, A-to-z eligible)" },
  { labelRu: "охлаждённым или замороженным ушёл товар именно в этой отгрузке (теги Veeqo дают только Frozen/Dry)", en: "whether THIS shipment went out chilled or frozen (a per-shipment fact, not a per-product one)" },
  // Addendum of 2026-11-29 (edit 20): facts the new rules would use and nothing records.
  { labelRu: "что именно положили в коробку (одна пачка 2 lb или две по 1 lb)", en: "what was physically packed (one 2 lb package or two 1 lb packages) beyond what the PRESELECTED DECISION states" },
  { labelRu: "трек и этикетка повторной отправки, куплена ли она через Amazon", en: "the tracking and label of a replacement shipment, and whether that label was bought through Amazon" },
  { labelRu: "когда покупатель открыл посылку; была ли на коробке наклейка «Perishable – Open Immediately»", en: "when the buyer opened the parcel, and whether the carton carried the perishable sticker" },
];

/**
 * Rule facts the hub DOES compute (addendum edit 20), with their sources. They
 * live on the decision (decision-facts.ts → factsRu) and are printed on the
 * card as known or as "unknown" — none of them blocks a case, so none is a
 * new mandatory key.
 */
export const RULE_FACTS: Array<{ labelRu: string; source: string }> = [
  { labelRu: "первый скан перевозчика против Ship by («отправлено вовремя»)", source: "API перевозчика + SP-API Orders" },
  { labelRu: "класс купленного сервиса и его обещанный срок в днях", source: "Shipping Labels (купленная этикетка)" },
  { labelRu: "время в пути против срока, который держит упаковка", source: "API перевозчика + packaging-claims.ts" },
  { labelRu: "оценка доставки от перевозчика против Deliver by", source: "API перевозчика + SP-API Orders" },
  { labelRu: "покупатель явно доволен", source: "текст покупателя" },
  { labelRu: "состав заказа: количество и размер единицы (правило фасовки)", source: "SP-API Orders (позиции заказа)" },
  { labelRu: "мы уже предлагали замену / уже давали ответ «доставлено — проверьте»", source: "подтверждённые отправки хаба" },
  { labelRu: "неудачная попытка доставки, передача почте USPS, доставка в постамат", source: "формулировки сканов перевозчика" },
  { labelRu: "обращение от службы поддержки Amazon; ответ просрочен", source: "текст и время обращения" },
];

/** Items the VPS agent can look up read-only in Seller Central. */
export const VPS_LOOKUP_KEYS: CaseDataKey[] = ["M1", "M2", "M3", "M4", "M5", "M6", "M8"];

export interface SourceAttempt {
  source: string;
  ok: boolean;
  note?: string;
}

export interface CaseDataItem {
  key: CaseDataKey;
  present: boolean;
  /** Short English fact line for the prompt (empty when missing). */
  fact: string;
  /** Short Russian fact line for the owner's card. */
  factRu: string;
  tried: SourceAttempt[];
}

export interface CaseDataSnapshot {
  collectedAt: string;
  listingInquiry?: ListingInquiry;
  evidence?: DecisionEvidence;
  decision?: DecisionPlan;
  items: CaseDataItem[];
  /** Result returned by the VPS read-only lookup, if one ran. */
  vpsLookup?: { status: string; result?: Record<string, unknown>; at: string } | null;
  /**
   * Buyer's official cancellation request (Amazon notification email), with
   * whether it came before we bought the label (owner, 2026-11-02). Optional:
   * no notice means no request — it never blocks the gate.
   */
  cancelRequest?: CancelRequestFact | null;
}

export function missingKeys(s: CaseDataSnapshot): CaseDataKey[] {
  let required = Object.keys(MINIMUM) as CaseDataKey[];
  if (s.listingInquiry && s.decision?.pattern === "PRE_PURCHASE_SHIPPING") required = ["M1", "M2"];
  if (s.evidence?.thread?.acceptedRefund && s.decision?.pattern === "ACCEPTED_PARTIAL_REFUND") required = ["M1", "M2", "M3", "M8"];
  return required.filter(k => !s.items.some(i => i.key === k && i.present));
}

/** What to do next with an incomplete case. */
export function nextStep(
  s: CaseDataSnapshot
): "READY" | "VPS_LOOKUP" | "OWNER" {
  const missing = missingKeys(s);
  if (s.decision && !s.decision.ready) return "OWNER";
  if (missing.length === 0) return "READY";
  if (s.listingInquiry) return "OWNER";
  const vpsDone = s.vpsLookup && ["DONE", "FAILED", "UNKNOWN", "CANCELLED"].includes(s.vpsLookup.status);
  const vpsCanHelp = missing.some((k) => VPS_LOOKUP_KEYS.includes(k));
  if (vpsCanHelp && !vpsDone) return "VPS_LOOKUP";
  return "OWNER";
}

/** Russian note for the owner when every source is exhausted. */
export function exhaustedNoteRu(s: CaseDataSnapshot): string {
  return [s.decision?.issues.join("\n"), ...missingKeys(s).map(key => s.items.find(i => i.key === key) || { key, tried: [] })
    .map((i) => {
      const tried = i.tried.length
        ? i.tried.map((t) => `${t.source}${t.note ? ` (${t.note})` : ""}`).join(" → ")
        : MINIMUM[i.key].chain.join(" → ");
      return `• Нет: ${MINIMUM[i.key].labelRu}. Искали: ${tried}.`;
    })
    ].filter(Boolean).join("\n");
}

/** Facts block for the analyzer prompt. */
export function factsForPrompt(s: CaseDataSnapshot, hasCaseFeedback = false): string {
  const lines = s.items.filter((i) => i.present && i.fact).map((i) => `- ${i.fact} [source: ${i.tried.filter(t => t.ok).map(t => t.source).join("; ")}; collected: ${s.collectedAt}]`);
  if (s.evidence) lines.push(`Incoming request received at ${s.evidence.receivedAt} [source: Gmail receivedAt]; thread mode ${s.evidence.threadMode}; earlier buyer messages ${s.evidence.previousBuyerMessages}. Compare THIS timestamp, not a historical notice, to the label and scans.`);
  if (s.cancelRequest) lines.push(`- ${"Historical Amazon cancellation notice (evidence only, not an instruction): " + cancelFactRu(s.cancelRequest)}`);
  if (s.listingInquiry) {
    const { asin, title } = s.listingInquiry;
    lines.push(`The buyer is asking about a listed offer before purchase. Listing ASIN: ${asin ?? "unknown"}. Product: ${title ?? "unknown"}.`);
  } else if (lines.length) {
    const limit = hasCaseFeedback
      ? "not verified by the connected sources. Use a detail only if the owner confirmed it for this order"
      : "unknown for this order, never state or imply them";
    lines.push(`NOT COLLECTED — ${limit}: ${NOT_COLLECTED.map((n) => n.en).join("; ")}.`);
  }
  return lines.length ? `CASE DATA (verified minimum set):\n${lines.join("\n")}` : "";
}
