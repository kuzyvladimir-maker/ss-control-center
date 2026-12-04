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
import { offersRefund, UNWANTED_SUBSTITUTE_RE, withoutNegatedClaims } from "./refund-rule";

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
/** Never above the owner's ceiling; a smaller figure he named is kept as named. */
const clampPercent = (p: number | undefined) => Math.min(TWO_OPTIONS_MAX_PERCENT, Math.max(1, Math.round(p ?? TWO_OPTIONS_MAX_PERCENT)));

/** JavaScript's \w knows no Cyrillic: the rest of a Russian word is spelled out. */
const RU = "[а-яё]*";
const rx = (source: string) => new RegExp(source, "iu");
const PARTIAL_RE = rx(
  `частичн${RU}\\s+(?:возврат|компенсац)|частично\\s+верн|partial\\s+refund|part\\s+of\\s+the\\s+(?:money|amount|total)|\\d{1,3}\\s*%\\s*(?:возврат|refund|back|назад|от\\s+суммы)|(?:возврат${RU}|возвраща${RU}|верн${RU}|refund)\\s+\\d{1,3}\\s*%`
);
const KEEP_RE = rx(
  `оставля${RU}\\s+(?:товар|себе|заказ|все)|остав${RU}\\s+(?:(?:этот|весь)\\s+)?(?:товар|себе|заказ|все)|товар\\s+остается|keeps?\\s+(?:the|it|everything)|let\\s+(?:him|her|them)\\s+keep`
);
const RETURN_RE = rx(
  `возвраща${RU}\\s+(?:нам\\s+)?(?:товар|заказ)|верн${RU}\\s+(?:нам\\s+)?(?:товар|заказ)|возврат${RU}\\s+товар|returns?\\s+(?:the|it|them)|sends?\\s+(?:it|them)\\s+back`
);
const FULL_RE = rx(`полн${RU}\\s+возврат|вс[юе]\\s+сумму|full\\s+refund`);
const TWO_WAYS_RE = rx(`(?:два|2|две)\\s+вариант|two\\s+options|либо[^.]{3,120}либо`);
export const FUTURE_DISCOUNT_RE = /купон|промокод|на (?:следующ|будущ)|\b(?:coupon|voucher|promo code)|(?:next|future) (?:order|purchase)/iu;
/** "Do not offer…", "без возврата", "only photos": the owner is ruling the offer OUT. */
const NEGATED_RE = rx(
  `не\\s+(?:предлага|дела|надо|нужно|стоит|будем|возвраща|давай)|без\\s+(?:частичн|возврат|денег)|только\\s+(?:фото|попроси|спроси|уточни)|никак${RU}\\s+(?:возврат|денег)|do\\s+not|don.t|never|not\\s+offer|no\\s+(?:partial|refund|money)|refund\\s+only|only\\s+(?:ask|photos)|instead\\s+of\\s+(?:a\\s+)?refund`
);
const NEAR_PERCENT_RE = rx(
  `(?:частичн${RU}\\s+(?:возврат${RU}|компенсац${RU})|возврат${RU}|возвраща${RU}|верн${RU}|refund|back)\\D{0,25}?(\\d{1,3})\\s*%|(\\d{1,3})\\s*%\\s*(?:возврат|refund|back|назад|от\\s+суммы|of\\s+the)`
);

/** The percent standing next to the refund words — not any percent in the comment. */
function namedPercent(t: string): number | undefined {
  const near = NEAR_PERCENT_RE.exec(t);
  const n = near ? Number(near[1] ?? near[2]) : NaN;
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/**
 * Did the owner ask for the two-option offer in his comment on the card?
 * Only when both alternatives are named — a partial refund, and a full refund
 * or a return of the goods — and nothing in the comment rules money out.
 * Anything less certain is left to the normal path: a wrong guess here would
 * put a money offer on a card he did not ask for.
 * Returns the percent he named next to the refund (capped at 30), or null.
 */
export function wantsTwoOptions(instruction: string | null | undefined): { percent: number } | null {
  const t = (instruction || "").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");
  if (!t.trim() || NEGATED_RE.test(t) || FUTURE_DISCOUNT_RE.test(t)) return null;
  // Dictated feedback also calls the partial refund a discount on the items kept.
  const keepDiscount = KEEP_RE.test(t) ? /(\d+(?:[.,]\d+)?)\s*(?:%|процент[а-я]*|percent)\s*(?:скидк[а-я]*|дисконт[а-я]*|discount|off)(?!\p{L})/iu.exec(t) : null;
  if (!PARTIAL_RE.test(t) && !keepDiscount) return null;
  const other = FULL_RE.test(t) || RETURN_RE.test(t);
  if (!other || !(TWO_WAYS_RE.test(t) || KEEP_RE.test(t))) return null;
  return { percent: clampPercent(namedPercent(t) ?? (keepDiscount ? Number(keepDiscount[1].replace(",", ".")) : undefined)) };
}

/** What follows "different / wrong" when the buyer is NOT talking about the goods. */
const NOT_THE_GOODS = "(?:delivery|date|day|time|address|carrier|tracking|price|charge|amount|estimate|window)";
const OUR_ERROR_RES = [
  UNWANTED_SUBSTITUTE_RE,
  /\b(?:wrong|incorrect) (?:item|items|product|products|order|flavou?r|flavou?rs|size|thing|one|package|food|brand|kind|type)\b/i,
  new RegExp(`\\b(?:sent|shipped|received|got|gave|given)(?: me| us)? (?:the |a |an )?(?:wrong|incorrect|different) (?!${NOT_THE_GOODS}\\b)`, "i"),
  /\bnot (?:the |what )(?:item |product )?(?:i|we) ordered\b|\bnot what (?:i|we) (?:ordered|asked for|bought|paid for)\b|\bsomeone else.s order\b/i,
  /\b(?:did not|didn.t|never) (?:send|ship|get|receive)(?: me| us)? what (?:i|we) (?:bought|ordered|paid for)\b/i,
  /\b(?:i|we) ordered\b[^.!?\n]{2,60}\b(?:but|and|yet)\b[^.!?\n]{0,30}\b(?:got|received|came|arrived|sent|contain(?:s|ed)?)\b/i,
  /\bonly (?:got|received) (?:half|part|some|one|two|\d+)\b/i,
  /\b(?:half|part|some) of (?:the|my) (?:order|items?|package|box)\b(?! (?:was|were|is|are|came|arrived) (?:thawed|melted|warm|damaged|spoiled|broken|crushed|open))/i,
  /\bmissing (?:an? |one |two |three |some |the |several |\d+ )?(?:items?|pieces?|packs?|bags?|box(?:es)?|bottles?|cans?|parts?|products?|flavou?rs?)\b/i,
  /\b(?:items?|pieces?|packs?|bags?|box(?:es)?|products?) (?:is|are|was|were) missing\b|\bincomplete order\b|\bthe box was empty\b|\bempty box\b/i,
];
/** "the wrong item was not sent", "nothing was missing": the buyer rules it out. */
const OUR_ERROR_DENIED_RE = /\b(?:wrong|incorrect) (?:item|product|order)s? (?:was|were|is) not\b|\b(?:nothing|none) (?:was|is|were) (?:missing|wrong)\b|\bno (?:missing|wrong) (?:items?|products?)\b/i;

/**
 * The buyer says the wrong thing came, or not all of it — the cases the
 * ruling is about. By the buyer's own words about the GOODS (a different
 * delivery date, a thawed half of the order are other cases), or by the type
 * the analyzer gave this message.
 */
export function ourErrorClaimed(texts: Array<string | null | undefined>, problemType?: string | null): boolean {
  if (problemType === "T6" || problemType === "T7") return true;
  return texts.some((raw) => {
    const t = withoutNegatedClaims(raw || "");
    return !OUR_ERROR_DENIED_RE.test(t) && OUR_ERROR_RES.some((r) => r.test(t));
  });
}

/**
 * The product as it may stand in a letter to the buyer: the listing title in
 * full and harmless, or nothing. Never the hub's display shorthand
 * ("1× Title cut mid-wor (B0XXXXXXXX)"), never a title cut to fit, never one
 * whose own punctuation would read as markup or as a second sentence.
 */
export function letterTitle(title: string | null | undefined): string {
  const raw = (title || "").trim();
  if (!raw) return "";
  if (/\(B0[A-Z0-9]{8}\)\s*$/.test(raw) || /…$|\.\.\.$/.test(raw)) return "";
  const t = raw.replace(/^\d+\s*[×x]\s+/i, "").replace(/\s+/g, " ");
  if (t.length > 150 || /[*_`#<>[\]{}|\\]/.test(t) || /[.!?;]\s+\S/.test(t)) return "";
  return t;
}

/** A total the hub can do arithmetic on; anything else is "unknown" and no dollar figure is printed. */
const usableTotal = (total: number | null) => (typeof total === "number" && Number.isFinite(total) && total >= 1 && total <= 100_000 ? total : null);
/** In whole cents, rounded DOWN: the amount offered never exceeds the percent named. */
const share = (total: number, percent: number) => Math.floor((Math.round(total * 100) * percent) / 100) / 100;

/** Money offered to a buyer in any of the shapes this module writes, or the usual refund wording. */
export const MONEY_OFFER_RE =
  /\b(?:we|i)\s+(?:can|could|will|would|are able to|are happy to|would be (?:happy|glad) to)\s+(?:also\s+)?(?:refund|credit|reimburse|issue\s+(?:you\s+)?(?:a\s+|an\s+|the\s+)?(?:partial\s+|full\s+)?refund)\b|\brefund\s+\d{1,3}\s?%|\b\d{1,3}\s?%\s+(?:of the order total|of your order|refund|back)\b|\b(?:partial|full)\s+refund\b/i;

/** Shared by the decision bar and its approval endpoint. */
export function offersMoney(text: string): boolean {
  return offersRefund(text) || MONEY_OFFER_RE.test(text);
}

export function buildOffer(key: OfferKey, i: OfferInput): Offer {
  const percent = clampPercent(i.percent);
  const total = usableTotal(i.total);
  const partialAmount = total === null ? null : share(total, percent);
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
        `${reviewedRu} Мы хотим решить этот вопрос. Вы можете оставить себе всё, что получили, а мы можем вернуть ${partRu} на исходный способ оплаты. Возвращать ничего не нужно.`,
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
          `Заказ замороженный. Во втором варианте покупателя просят вернуть еду — это расходится с вашим правилом «не просить вернуть замороженное» (безопасность продукта). Текст оставлен, как вы сказали 29.11; рядом есть вариант «${percent} % без возврата».`,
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
