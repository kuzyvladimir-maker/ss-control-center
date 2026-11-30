/**
 * "We sent the wrong thing" — the owner's ruling of 2026-11-29 (evening), given
 * on the case of order 114-9973587-4401856:
 *
 *   «Извинился бы вежливо, тактично… и предложил бы два варианта: либо он
 *   возвращает товар и мы ему делаем полный возврат, либо мы ему делаем
 *   частичный возврат, и он оставляет товар себе. Делаем 30% возврата. Можно
 *   делать, когда мы ошибочно что-то отправили.»
 *
 * The offer is written by the hub, not by the model: the amounts are money the
 * owner decides on, so the words are fixed and the figures are computed. The
 * option that costs the buyer no effort (keep the order, 30 % back) comes
 * first — the owner asked for it to be the attractive one.
 *
 * Nothing here sends or promises on its own: the offer is a draft on a card,
 * and approving a reply that names a refund needs the owner's explicit tick.
 *
 * Open point, shown on the card for a frozen order: the owner's standing rule
 * is "never ask a buyer to send frozen food back" (food safety). His ruling
 * above was given on a frozen order, so the return option stays as he said —
 * with a warning and a ready variant without the return.
 */
import { MISSING_ITEM_CLAIM_RE, QUANTITY_CLAIM_RE, WRONG_ITEM_CLAIM_RE, withoutNegatedClaims } from "./refund-rule";

/** The owner said "30 %"; a card may offer less, never more. */
export const TWO_OPTIONS_MAX_PERCENT = 30;
export const TWO_OPTIONS_PATTERN = "OUR_ERROR_TWO_OPTIONS";
export const TWO_OPTIONS_RULE_RU =
  "Мы отправили не то или не всё (решение владельца 29.11.2026): покупателю предлагаем два варианта на выбор — оставить товар и получить частичный возврат до 30 %, либо вернуть товар и получить полный возврат. Вежливо, одно извинение, вину не признаём, причин не называем. Замена — только отдельным решением владельца.";

export type OfferKey = "two_options" | "partial_only";

export interface OfferInput {
  orderId: string | null;
  total: number | null;
  productTitle: string | null;
  productType: string | null;
  percent?: number;
}

export interface Offer {
  key: OfferKey;
  /** Shown on the switch of the card (UI strings are English). */
  labelEn: string;
  percent: number;
  /** Dollars, when the order total is known. */
  partialAmount: number | null;
  fullAmount: number | null;
  draftEn: string;
  draftRu: string;
  /** One line for the card: what we do. */
  headlineRu: string;
  nextRu: string[];
  notSaidRu: string[];
  warningsRu: string[];
  /** The text names money: approving it needs the owner's explicit authorization. */
  refund: true;
}

const money = (n: number) => `$${n.toFixed(2)}`;
const clampPercent = (p: number | undefined) => Math.min(TWO_OPTIONS_MAX_PERCENT, Math.max(5, Math.round(p ?? TWO_OPTIONS_MAX_PERCENT)));

/**
 * Did the owner ask for the two-option offer in his comment on the card?
 * Recognised by its two halves — a partial refund with the goods kept, and a
 * return with a full refund — or by "два варианта" next to refund words.
 * Returns the percent he named (capped), or null.
 */
export function wantsTwoOptions(instruction: string | null | undefined): { percent: number } | null {
  const t = (instruction || "").toLowerCase().replace(/ё/g, "е");
  if (!t.trim()) return null;
  const partial = /частичн\w*\s+(?:возврат|компенсац)|partial\s+refund|\d{1,2}\s*%\s*(?:возврат|refund)|возврат\w*\s+\d{1,2}\s*%/.test(t);
  const keep = /оставля\w*\s+(?:товар|себе|заказ)|остав\w+\s+(?:товар|себе|заказ)|keeps?\s+(?:the|it)|keep\s+the/.test(t);
  const giveBack = /возвраща\w*\s+товар|верн\w+\s+товар|возврат\w*\s+товар|returns?\s+(?:the|it)/.test(t);
  const fullRefund = /полн\w+\s+возврат|full\s+refund/.test(t);
  const twoWays = /(?:два|2|две)\s+вариант|two\s+options/.test(t);
  if (!((partial && (keep || twoWays)) && (giveBack || fullRefund || twoWays))) return null;
  const named = /(\d{1,2})\s*%/.exec(t);
  return { percent: clampPercent(named ? Number(named[1]) : undefined) };
}

/** The buyer says the wrong thing came, or not all of it — the cases the ruling is about. */
export function ourErrorClaimed(texts: Array<string | null | undefined>, problemType?: string | null): boolean {
  if (problemType === "T6" || problemType === "T7") return true;
  return texts.some((raw) => {
    const t = withoutNegatedClaims(raw || "");
    return WRONG_ITEM_CLAIM_RE.test(t) || MISSING_ITEM_CLAIM_RE.test(t) || QUANTITY_CLAIM_RE.test(t) || /\b(?:did not|didn.t|never) (?:send|ship|get|receive)(?: me| us)? what (?:i|we) (?:bought|ordered|paid for)\b|\bonly (?:got|received) (?:half|part|some)\b|\bhalf (?:of )?(?:the|my) (?:order|package|box|items?)\b/i.test(t);
  });
}

/**
 * The product as it may stand in a letter to the buyer: the listing title in
 * full, or nothing. The hub's own shorthand ("1× Title cut mid-wor (B0XXXXXXXX)")
 * is a display string — a title cut off mid-word must never reach a buyer.
 */
export function letterTitle(title: string | null | undefined): string {
  const raw = (title || "").trim();
  if (!raw) return "";
  // The shorthand ends with the ASIN in brackets and is cut to fit a column.
  if (/\(B0[A-Z0-9]{8}\)\s*$/.test(raw) || /…$|\.\.\.$/.test(raw)) return "";
  const t = raw.replace(/^\d+\s*[×x]\s+/i, "").replace(/\s+/g, " ");
  if (t.length <= 150) return t;
  // Too long for a sentence: keep whole comma-separated parts only.
  const cut = t.slice(0, 150);
  const at = cut.lastIndexOf(",");
  return at > 40 ? cut.slice(0, at) : "";
}

export function buildOffer(key: OfferKey, i: OfferInput): Offer {
  const percent = clampPercent(i.percent);
  const total = typeof i.total === "number" && i.total > 0 ? i.total : null;
  const partialAmount = total === null ? null : Math.round(total * percent) / 100;
  const order = i.orderId ? ` ${i.orderId}` : "";
  const item = letterTitle(i.productTitle);
  const partEn = partialAmount === null ? `${percent}% of the order total` : `${percent}% of the order total (${money(partialAmount)})`;
  const partRu = partialAmount === null ? `${percent} % от суммы заказа` : `${percent} % от суммы заказа (${money(partialAmount)})`;
  const fullEn = total === null ? "a full refund" : `a full refund (${money(total)})`;
  const fullRu = total === null ? "полный возврат" : `полный возврат (${money(total)})`;
  const reviewedEn = `We reviewed your order${order}${item ? ` for ${item}` : ""}.`;
  const reviewedRu = `Мы проверили ваш заказ${order}${item ? `: ${item}` : ""}.`;
  const frozen = i.productType === "Frozen";

  if (key === "partial_only") {
    return {
      key,
      labelEn: `Keep + ${percent}%, no return`,
      percent,
      partialAmount,
      fullAmount: total,
      draftEn: [
        "Hello,",
        "Thank you for your message, and we are sorry that your order was not what you expected.",
        `${reviewedEn} We would like to resolve this for you. You are welcome to keep everything you received, and we can refund ${partEn} to your original payment method. No return is needed.`,
        "Please reply to this message to let us know if this works for you, and we will take care of it right away.",
        "Best regards,\nSalutem Solutions",
      ].join("\n\n"),
      draftRu: [
        "Здравствуйте,",
        "Спасибо за ваше сообщение. Нам жаль, что заказ оказался не таким, как вы ожидали.",
        `${reviewedRu} Мы хотим решить этот вопрос. Вы можете оставить себе всё, что получили, а мы вернём ${partRu} на исходный способ оплаты. Возвращать ничего не нужно.`,
        "Пожалуйста, ответьте на это сообщение, подходит ли вам такой вариант, и мы сразу всё оформим.",
        "С уважением,\nSalutem Solutions",
      ].join("\n\n"),
      headlineRu: `Предлагаем оставить заказ и вернуть ${partialAmount === null ? `${percent} %` : `${percent} % — ${money(partialAmount)}`}, без возврата товара.`,
      nextRu: ["Один вариант: товар остаётся у покупателя. Деньги возвращаете вы в Seller Central после его согласия."],
      notSaidRu: ["признание ошибки и её причины", "полный возврат и замену"],
      warningsRu: [],
      refund: true,
    };
  }

  return {
    key,
    labelEn: `Two options: keep + ${percent}% or return`,
    percent,
    partialAmount,
    fullAmount: total,
    draftEn: [
      "Hello,",
      "Thank you for your message, and we are sorry that your order was not what you expected.",
      `${reviewedEn} We would like to resolve this for you and can offer two options. Please choose the one you prefer:`,
      [
        `1. Keep everything you received, and we will refund ${partEn} to your original payment method. No return is needed.`,
        `2. Return the order to us, and we will issue ${fullEn} once the return is received.`,
      ].join("\n"),
      "Please reply to this message with the option you choose, and we will take care of it right away.",
      "Best regards,\nSalutem Solutions",
    ].join("\n\n"),
    draftRu: [
      "Здравствуйте,",
      "Спасибо за ваше сообщение. Нам жаль, что заказ оказался не таким, как вы ожидали.",
      `${reviewedRu} Мы хотим решить этот вопрос и предлагаем два варианта. Пожалуйста, выберите тот, который вам удобнее:`,
      [
        `1. Вы оставляете себе всё, что получили, а мы возвращаем ${partRu} на исходный способ оплаты. Возвращать ничего не нужно.`,
        `2. Вы возвращаете заказ нам, и после получения возврата мы оформляем ${fullRu}.`,
      ].join("\n"),
      "Пожалуйста, ответьте на это сообщение, какой вариант вы выбираете, и мы сразу всё оформим.",
      "С уважением,\nSalutem Solutions",
    ].join("\n\n"),
    headlineRu: `Два варианта на выбор покупателя: оставить заказ и получить ${partialAmount === null ? `${percent} %` : `${percent} % — ${money(partialAmount)}`}, или вернуть заказ и получить ${fullRu}.`,
    nextRu: ["Первым стоит вариант без возврата — он удобнее покупателю. Деньги возвращаете вы в Seller Central после его ответа."],
    notSaidRu: ["признание ошибки и её причины", "замену"],
    warningsRu: frozen
      ? [
          "Заказ замороженный. Во втором варианте покупателя просят вернуть еду — это расходится с вашим правилом «не просить вернуть замороженное» (безопасность продукта). Текст оставлен, как вы сказали 29.11; рядом есть вариант «30 % без возврата».",
        ]
      : [],
    refund: true,
  };
}

/** The brief of a card whose decision is the offer: the fact lines stay, the decision is the ruling. */
export function offerBriefRu(offer: Offer, factsRu: string[], opts: { byOwnerInstruction: boolean }): string {
  const facts = factsRu.length ? factsRu : ["Покупатель пишет, что получил не то или не всё; состав отправки хаб подтвердить не может."];
  return [
    "Факты:",
    ...facts.map((f) => `- ${f.replace(/^[-•]\s*/, "")}`),
    `Решение: ${offer.headlineRu}`,
    ...offer.nextRu,
    ...(opts.byOwnerInstruction ? ["По вашему указанию на этой карточке."] : []),
    `Чего не пишем: ${offer.notSaidRu.join(", ")}.`,
    `Правило: ${TWO_OPTIONS_PATTERN} — ${TWO_OPTIONS_RULE_RU}`,
  ].join("\n");
}
