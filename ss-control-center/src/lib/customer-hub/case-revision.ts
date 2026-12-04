import { buildOffer, FUTURE_DISCOUNT_RE, wantsTwoOptions } from "./two-options";

/** Feedback is bound to the draft the owner was reading. It authorizes drafting only. */
export interface CaseRevision {
  fromVersion: number;
  comment: string;
  previousComments?: string[];
  draft: string;
  scope: "case" | "similar";
}

export interface RevisedRefund {
  percent: number;
  amount: number | null;
  fullAmount: number | null;
  keepReturnOption: boolean;
}

const RATE = /(?<![\d.,-])(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:%|процент[а-я]*|per\s*cent\b)/giu;
const SET_RATE = /(?:дадим|дайте|дать|дай|давай(?:те)?|предложи(?:м|те|ть)?|предлагаю|верн[её]м|верни(?:те)?|вернуть|возмести(?:м|те|ть)?|сдела(?:ем|й|йте|ть)|оформ(?:и|им|ите|ить)|offer|give|refund|issue|make it)\s+(?:(?:ему|ей|им|покупателю|клиенту|частичн[а-я]*|возврат[а-я]*|скидку|компенсацию|him|her|them|a|the|buyer|customer|partial|refund|of)\s+){0,5}$/iu;
const CHANGE_RATE = /(?:вместо|(?:^|\s)не|замен[а-я]*|поменя[а-я]*|измени[а-я]*|повыс[а-я]*|(?:^|\s)с|from|replace|change|increase|raise)\s+\d+(?:[.,]\d+)?\s*(?:%|процент[а-я]*|percent)?\s*(?:на|до|to|with|[,]?\s*а|[—–→-])\s*$/iu;
const QUOTED = /(?:покупатель|клиент|он|она)\s+(?:просит|требует|предлагает|хочет)|(?:buyer|customer|he|she)\s+(?:asks?|asked|wants?|requested|demands?)|we (?:offered|used to offer|did offer)/iu;
const NEGATED = /(?:не\s+(?:надо|нужно|давай|предлаг|возвращ|верн|дела|повыш)|никакого возврата|do not|don't|never offer)/iu;
const NO_RETURN = /без возврата товара|только частичный|убер[а-я]*.{0,30}(?:полн|возврат товара)|only (?:the )?partial|remove.{0,25}(?:full refund|return option)|no return (?:option|required)/iu;

// Declining the keep offer introduces the return alternative. Only consume a complete
// choice clause, so a qualification such as "if they decline to send photos" stays intact.
const DECLINES_FIRST_OPTION = /(?:либо|или|а|но|or|otherwise)[,\s]+(?:если\s+(?:(?:он|она|они|покупатель)\s+)?(?:не\s+(?:хочет|хотят|захочет|захотят)(?:\s+этого)?|не\s+соглас(?:ится|ятся)|откаж(?:ется|утся))|if\s+(?:they|he|she|the buyer)\s+(?:declines?|(?:doesn['’]t|don['’]t|does not|do not)\s+(?:want|accept)\s+(?:it|that|this(?: option)?)))(?=\s*[,.:;—–-])/giu;
const CHOOSES_OPTION = /(?:если (?:он|она|они|покупатель) (?:оставит|оставят|согласится|согласятся|верн[её]т|вернут)|if (?:he|she|they|the buyer) (?:keeps?|returns?|agrees?|accepts?))\s*(?:the (?:order|items)|it|them|everything|заказ|товар)?(?=\s*(?:[,.:;—–-]|$|\bor\b|или|либо))/giu;

// The fixed offer already requires the returned goods before a full refund.
const REFUND_ON_RECEIPT = /(?:полн[а-я]*\s+возврат[а-я]*(?:\s+(?:денег|средств))?\s*[,—-]?\s+(?:после\s+(?:получения(?:\s+(?:товара|заказа|посылки))?|возврата\s+(?:товара|заказа))|когда\s+(?:мы\s+)?получим\s+(?:товар|заказ|посылку))|full refund\s*,?\s*(?:(?:once|when|after)\s+we\s+(?:receive|get)\s+(?:it|them|the (?:return|items|order))|upon receipt(?: of the (?:return|goods|order))?))(?=\s*(?:[.!?,;]|$))/giu;

function hasExtraCondition(text: string): boolean {
  let remaining = text.replace(CHOOSES_OPTION, "");
  if (wantsTwoOptions(text)) {
    remaining = remaining.replace(DECLINES_FIRST_OPTION, "").replace(REFUND_ON_RECEIPT, "");
  }
  // An unrecognized condition must not be dropped from the priced paragraph.
  return /при условии|в случае|если|когда|после|при (?:получении|предоставлении|наличии)|только при|\b(?:if|unless|when|once|after|upon)\b|only with|provided that|(?:and|и) (?:sends?|provides?|пришл[её]т|предоставит)/iu.test(remaining);
}

function targetPercent(text: string): number | null {
  if (/(?:up to|не более|не меньше|should we|можно ли)|%\s*(?:или|or|[-–])\s*\d/iu.test(text)) return null;
  const rates = new Set<number>();
  const bothOptions = wantsTwoOptions(text);
  for (const match of text.matchAll(RATE)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    const clause = before.split(/[.!?;]|,(?!\d)|\s+(?:но|but)\s+/iu).at(-1) || "";
    if (QUOTED.test(clause) || NEGATED.test(clause)) continue;
    if (/(?:до|вместо|раньше|instead of|was)\s+$/iu.test(before) && !CHANGE_RATE.test(before)) continue;
    const insteadOf = /^\s*(?:(?:возврат[а-я]*|скидк[а-я]*|refund|back|off)\s+)?(?:вместо|instead of|а не)\s+\d/iu.test(after);
    const partial = /(?:частичный возврат|partial refund)\s*[:—-]?\s*$/iu.test(before);
    if (SET_RATE.test(before) || CHANGE_RATE.test(before) || insteadOf || (bothOptions && partial) ||
        /^(?:возврат|скидка|частичный возврат|refund)\s*[:—-]?\s*$/iu.test(before.trim())) {
      rates.add(Number(match[1].replace(",", ".")));
    }
  }
  if (!QUOTED.test(text) && !NEGATED.test(text) &&
      /(?:верн[её]м|верни(?:те)?|вернуть|возмести(?:м|те|ть)?|refund)\s+(?:(?:ему|ей|him|her)\s+)?(?:половин[уы](?![а-я])|half\b)/iu.test(text)) rates.add(50);
  const [rate] = rates;
  return rates.size === 1 && rate > 0 && rate < 100 ? rate : null;
}

function offeredReturn(text: string): boolean {
  return text.split(/[.!?\n]/u).some(sentence => /\breturn\b[^.!?\n]{0,110}\bfull refund\b/iu.test(sentence) &&
    !/\b(?:cannot|can't|not|won't|never|unable|don't)\b/i.test(sentence));
}

/** Minor edits can precede Request changes. Reuse prior pricing only when its numbers and offer wording survived. */
export function sameOfferTerms(original: string, edited: string): boolean {
  const terms = (text: string) => (text.toLowerCase().match(/\$\s*[\d,.]+|\d+(?:[.,]\d+)?\s*%|\b(?:no|not|never|cannot|won't|refund|credit|back|return|replace|exchange|full|partial)\b/g) || []).join(" ");
  return original.trim() === edited.trim() || Boolean(terms(original) && terms(original) === terms(edited));
}

export function revisedRefund(revision: CaseRevision, total: number | null, lastSent = "", previous?: RevisedRefund): RevisedRefund | null {
  const text = revision.comment.toLowerCase().replace(/ё/g, "е").replace(/пятьдесят|fifty/g, "50").replace(/тридцать|thirty/g, "30");
  if (hasExtraCondition(text) || FUTURE_DISCOUNT_RE.test(text)) return null;
  const fullAmount = total !== null && Number.isFinite(total) && total >= 1 && total <= 100_000 ? total : null;
  const percent = targetPercent(text);
  const removesReturn = NO_RETURN.test(text);
  if (percent === null) {
    const asksForMoney = /[%$€£]|процент|доллар|половин|\b(?:percent|dollars?|half)\b/iu.test(text);
    if (previous && removesReturn && !asksForMoney) return { ...previous, keepReturnOption: false };
    const standard = wantsTwoOptions(text);
    if (standard && !asksForMoney && !QUOTED.test(text) && /предлож|давай|дайте|offer|give/iu.test(text)) {
      const offer = buildOffer("two_options", { orderId: null, productTitle: null, productType: null, total, percent: standard.percent });
      return { percent: offer.percent, amount: offer.partialAmount, fullAmount, keepReturnOption: true };
    }
    // Wording, greetings, names, removing a sentence, etc. can all keep the previous terms.
    const changesDecision = /возврат|ден[еь]г|компенсац|скидк|откаж|отказ|отмен|только фото|запроси фото|замен|refund|discount|credit|return|photo(?:s)? (?:first|only)|replace|decline|deny|cancel/iu.test(text);
    return previous && !asksForMoney && !changesDecision ? previous : null;
  }
  const amount = fullAmount === null ? null : Math.round(Math.round(fullAmount * 100) * Math.round(percent * 100) / 10_000) / 100;
  const keepReturnOption = !removesReturn && (Boolean(wantsTwoOptions(text)) || (previous?.keepReturnOption ?? (offeredReturn(revision.draft) || offeredReturn(lastSent))));
  return { percent, amount, fullAmount, keepReturnOption };
}

/** The writer supplies the rest of the letter. The server prices and inserts this exact paragraph. */
export const OFFER_MARKER = "CaseOfferParagraph";
export function refundParagraph(terms: RevisedRefund, lang: "en" | "ru"): string {
  const amount = terms.amount === null ? "" : ` ($${terms.amount.toFixed(2)})`;
  const full = terms.fullAmount === null ? "" : ` ($${terms.fullAmount.toFixed(2)})`;
  if (lang === "ru") return `Устроит ли вас такой вариант — оставить весь заказ и получить ${terms.percent}% его стоимости${amount} на исходный способ оплаты? Если да, ответьте на это сообщение, и мы оформим частичный возврат.${terms.keepReturnOption ? ` Вы также можете вернуть заказ. Когда мы его получим, мы вернём полную сумму${full}.` : ""}`;
  return `Would you be willing to keep everything you received for a ${terms.percent}% refund${amount} to your original payment method? If that works for you, please reply here and we'll issue the partial refund.${terms.keepReturnOption ? ` You can also return the order to us for a full refund${full} once we receive it.` : ""}`;
}
