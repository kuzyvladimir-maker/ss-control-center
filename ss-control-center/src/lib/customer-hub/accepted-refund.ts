/** A choice in a real conversation. Neither the buyer's acceptance nor a draft moves money. */
export interface AcceptedRefund {
  percent: number;
  amount: number | null;
  offerCardId: string;
  issuedBy: "owner" | "amazon" | null;
  ownerCardId?: string;
}

const clean = (body: string) => body.replace(/\s+/g, " ").trim();

/** A separate question, condition, refusal, or counteroffer needs its own decision. */
export function acceptedPercent(body: string): number | null {
  const text = clean(body.replace(/\s*View Message\s*$/i, ""))
    .replace(/^(?:hello|hi)[,!:. ]+/i, "")
    .replace(/[.,!\s]+(?:thank you|thanks)(?: (?:so much|very much))?(?: for (?:your|the) (?:reply|response|help|offer|assistance))?[.!\s]*$/i, "");
  const match = /^(?:yes[,.!\s]+)?(?:i|we)(?:['’]ll| will| would like to| am happy to| are happy to)?\s+(?:take|accept|agree to)\s+(?:(?:the|your|a|that|offered)\s+)*(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:%|percent)\s+(?:partial\s+)?refund[.!\s]*$/i.exec(text);
  const rate = Number(match?.[1]?.replace(",", "."));
  return rate > 0 && rate < 100 ? rate : null;
}

type OfferTerms = { key?: string; percent?: number; partialAmount?: number | null; fullAmount?: number | null };
type SentOfferCard = {
  draftEn?: string; mainRefund?: boolean; mainOffer?: OfferTerms;
  variants?: (OfferTerms & { draftEn?: string; refund?: boolean })[];
};

/** Bind the selected rate to the version and variant whose complete English text actually went out. */
export function matchSentOffer(cardId: string, card: SentOfferCard, sent: string, percent: number): AcceptedRefund | null {
  const same = (text?: string) => typeof text === "string" && clean(text) === clean(sent) && Boolean(clean(sent));
  const terms = [
    ...(card.mainRefund && card.mainOffer && same(card.draftEn) ? [card.mainOffer] : []),
    ...(card.variants ?? []).filter(v => v.refund && same(v.draftEn)),
  ];
  if (terms.length !== 1) return null;
  const [offer] = terms;
  if ((offer.key !== "partial_only" && offer.key !== "two_options") || offer.percent !== percent) return null;
  const amount = offer.partialAmount;
  if (amount !== null && !(typeof amount === "number" && Number.isFinite(amount) && amount > 0 &&
      typeof offer.fullAmount === "number" && Number.isFinite(offer.fullAmount) && amount < offer.fullAmount)) return null;
  return { percent, amount: amount ?? null, offerCardId: cardId, issuedBy: null };
}

/** Only the operator's first-person statement from feedback on this buyer message can attest an issuance. */
export function ownerReportedIssued(note: string, percent: number): boolean {
  const text = clean(note.toLowerCase().replace(/ё/g, "е"));
  // A question, correction, condition or different rate can't confirm payment.
  if (/[?«»"“”$€£]|\d{3}-\d{7}-\d{7}|\b(?:if|unless|but|not|maybe|mistake|different|other|another|cancel\w*|revers\w*)\b/iu.test(text) ||
      /(?:^|[^\p{L}])(?:не|нет|если|но|пока|вроде|наверное|кажется|ошиб\p{L}*|отмен\p{L}*|друг\p{L}*|передум\p{L}*)(?!\p{L})/iu.test(text)) return false;
  const rate = "(\\d{1,2}(?:[.,]\\d{1,2})?)\\s*(?:%|процент[а-я]*|percent)";
  const match = new RegExp(
    "^(?:(?:я|мы) (?:уже )?(?:сделал[аи]?|оформил[аи]?|провел[аи]?|вернул[аи]?) (?:покупателю |ему |ей )?(?:частичный )?(?:возврат (?:в размере |на )?)?"+rate+"(?: (?:частичн[а-я]+ )?возврат[а-я]*)?|" +
    "(?:i|we)(?: have|['’]ve)? (?:already )?(?:issued|processed) (?:the |a |your )?(?:partial )?(?:refund (?:of )?)?"+rate+"(?: (?:partial )?refund)?)" +
    "(?=$|[.!;,]| (?:и надо|и нужно|и (?:скажи|сообщи|поблагодари)|and (?:please |thank|tell|let)))", "iu").exec(text);
  if (!match || !/возврат|вернул|refund/iu.test(match[0])) return false;
  const rest = text.slice(match[0].length).replace(/^[.!;,\s]+/, "");
  if (rest && !/^(?:и (?:надо|нужно|скажи|сообщи|поблагодари)|поблагодари|скажи|сообщи|(?:and )?(?:please |thank |tell |let ))/iu.test(rest)) return false;
  const rates = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:%|percent|процент[а-я]*)/giu)];
  return rates.every(m => Number(m[1].replace(",", ".")) === percent);
}

/** A wording-only revision can retain an earlier fact on this case. A change of substance must be reverified. */
export function ownerIssuanceSource(feedback: { id: string; ownerComment: string | null }[], percent: number): string | null {
  for (const entry of feedback) {
    const note = entry.ownerComment?.trim() || "";
    if (ownerReportedIssued(note, percent)) return entry.id;
    if (!/^(?:(?:сократи|укороти|сделай (?:покороче|короче))\s*(?:ответ|текст|приветствие)?|поблагодари (?:его |ее |её |покупателя )?за понимание|(?:please )?(?:make (?:it|the reply) shorter|shorten (?:the reply|the greeting)|thank (?:them|the buyer) for understanding))[.!\s]*$/iu.test(note)) return null;
  }
  return null;
}

type Charge = { ChargeType?: string; ChargeAmount?: { CurrencyCode?: string; CurrencyAmount?: number } };
type RefundEvent = {
  AmazonOrderId?: string; PostedDate?: string;
  ShipmentItemAdjustmentList?: { ItemChargeAdjustmentList?: Charge[]; PromotionAdjustmentList?: unknown[] }[];
};

/** Prove the buyer amount. Seller fees do not belong in it. More complex adjustments stay unconfirmed. */
export function postedRefundMatches(events: RefundEvent[], order: string, after: string, amount: number | null): boolean {
  if (amount === null || events.length !== 1) return false;
  const [event] = events;
  if (event.AmazonOrderId !== order || !(Date.parse(event.PostedDate ?? "") >= Date.parse(after))) return false;
  const items = event.ShipmentItemAdjustmentList ?? [];
  if (!items.length || items.some(i => !i.ItemChargeAdjustmentList?.length || i.PromotionAdjustmentList?.length)) return false;
  let cents = 0;
  for (const charge of items.flatMap(i => i.ItemChargeAdjustmentList ?? [])) {
    const value = charge.ChargeAmount?.CurrencyAmount;
    if (!["Principal", "Tax", "ShippingCharge", "ShippingTax"].includes(charge.ChargeType ?? "") ||
        charge.ChargeAmount?.CurrencyCode !== "USD" || typeof value !== "number" || !Number.isFinite(value) || value > 0) return false;
    cents -= Math.round(value * 100);
  }
  return cents === Math.round(amount * 100);
}

export function acceptedRefundParagraph(fact: AcceptedRefund, lang: "en" | "ru"): string {
  const amount = fact.amount === null ? "" : ` ($${fact.amount.toFixed(2)})`;
  if (lang === "ru") return fact.issuedBy
    ? `Мы оформили возврат ${fact.percent}% стоимости заказа${amount} на ваш исходный способ оплаты. Зачисление может занять несколько рабочих дней в зависимости от вашего банка.`
    : `Мы получили ваше согласие на возврат ${fact.percent}% стоимости заказа${amount}. Мы проверим статус возврата и сообщим вам здесь.`;
  return fact.issuedBy
    ? `We've issued your ${fact.percent}% refund${amount} to your original payment method. Depending on your bank, it may take a few business days to appear.`
    : `We've received your acceptance of the ${fact.percent}% refund${amount}. We'll check the refund status and update you here.`;
}
