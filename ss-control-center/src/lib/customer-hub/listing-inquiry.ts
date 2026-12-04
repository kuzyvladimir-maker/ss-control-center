import type { DecisionPlan } from "./decision-facts";

export interface ListingInquiry {
  asin: string | null;
  title: string | null;
  buyerText: string;
  quotedShippingUsd: number | null;
  asksAboutPrime: boolean;
  offer: { prime: boolean | null; shippingUsd: number | null } | null;
}

// An absent order number alone cannot distinguish a listing question from an order complaint.
export function isListingShippingQuestion(text: string, sameListingThread = false): boolean {
  const postPurchase = /\b(?:my order|our order|my purchase|after checkout|order (?:number|id|confirmation)|(?:placed|submitted|paid for) (?:an?|the|this) order|bought|paid|ordered|purchased|received|charged|billed|on my (?:card|statement)|refund\w*|reimburse\w*|overcharged|cancel\w*|track(?:ing)?|shipped|arrived|delivered|package|parcel|damaged|replacement|didn.t receive|never received)\b/i;
  const shipping = /\b(?:shipping|delivery|postage)\b/i;
  const price = /\b(?:fee|charge|cost|rate|free|prime|pay|price|how much)\b/i;
  const shopping = /\b(?:this (?:deal|offer|listing|item|product)|at checkout|in (?:my|the) cart|before (?:i |we )?(?:order|buy|pay|checkout)|if (?:i|we) (?:order|buy)|would (?:it|shipping|delivery)|is (?:shipping|delivery) free|does prime (?:cover|include|apply))\b/i;
  if (postPurchase.test(text)) return false;
  const primeFeeNow = /\b(?:why (?:is|does)|why am i seeing|shows?|showing|see)\b/i.test(text) && /\bprime\b/i.test(text);
  const followupFee = sameListingThread && /\b(?:fee|charge|shipping cost|delivery option|prime)\b/i.test(text);
  return followupFee || (shipping.test(text) && price.test(text) && (shopping.test(text) || primeFeeNow));
}

/** A dollar amount next to a shipping-fee label. Other numbers can be product counts or prices. */
export function reportedShipping(text: string): number | null {
  const fees = new Set<number>();
  for (const pattern of [
    /(?:\$\s*)?\b(\d{1,4}(?:\.\d{2})?)\s+(?:delivery|shipping)\s+(?:fee|charge|cost)\b/gi,
    /\b(?:shipping|delivery)\s+(?:fee|charge|cost)\s+(?:of\s+|is\s+)?\$\s*(\d{1,4}(?:\.\d{2})?)\b/gi,
  ]) for (const m of text.matchAll(pattern)) fees.add(Number(m[1]));
  return fees.size === 1 ? [...fees][0] : null;
}

interface PricingOffer {
  MyOffer?: boolean;
  SellerId?: string;
  PrimeInformation?: { IsPrime?: boolean };
  Shipping?: { CurrencyCode?: string; Amount?: number };
}

export function ownListingOffer(
  result: { status?: string; ASIN?: string; Identifier?: { ASIN?: string; MarketplaceId?: string }; Offers?: PricingOffer[] } | null,
  asin: string, marketplace: string, seller: string | null,
): ListingInquiry["offer"] {
  if (result?.status !== "Success" || result.Identifier?.MarketplaceId !== marketplace ||
      (result.Identifier.ASIN ?? result.ASIN) !== asin || !Array.isArray(result.Offers)) return null;
  const mine = result.Offers.filter(o => o.SellerId && seller ? o.SellerId === seller && o.MyOffer !== false : o.MyOffer === true);
  if (mine.length !== 1) return null;
  const { PrimeInformation, Shipping } = mine[0];
  const amount = Shipping?.Amount;
  const prime = typeof PrimeInformation?.IsPrime === "boolean" ? PrimeInformation.IsPrime : null;
  const shippingUsd = Shipping?.CurrencyCode === "USD" && typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : null;
  return prime !== null || shippingUsd !== null ? { prime, shippingUsd } : null;
}

export function inquiryDecision(inquiry: ListingInquiry, followup: boolean): DecisionPlan {
  const f = inquiry.offer;
  return {
    ready: true, pattern: "PRE_PURCHASE_SHIPPING", action: "clarify", allowedActions: ["clarify"],
    threadMode: followup ? "reply" : "new", issues: [],
    rule: "Вопрос о стоимости доставки в предложении Amazon до покупки.",
    guidance: [
      "Answer the listing shipping question directly. The amount the buyer reports is a checkout quote. The buyer's selected seller, address and delivery option are unknown.",
      inquiry.asksAboutPrime ? "Amazon Prime shipping benefits apply to eligible offers. The buyer can check the Prime badge for the selected offer and the delivery option at checkout." : "",
      f?.prime != null ? "Amazon Product Pricing marks our current offer Prime eligible: " + f.prime + "." : "The offer’s Prime eligibility is unverified.",
      f?.shippingUsd != null ? "Amazon Product Pricing quotes USD " + f.shippingUsd.toFixed(2) + " shipping on our current offer. This is not a personal checkout quote." : "",
      "Do not invent the reason for a fee, packaging costs, an order, a refund or a shipping promise. Do not ask for an order number.",
    ].filter(Boolean).join(" "),
  };
}

export function inquiryDraft(inquiry: ListingInquiry) {
  const f = inquiry.offer;
  const en: string[] = [], ru: string[] = [];
  if (inquiry.quotedShippingUsd != null) {
    const amount = "$" + inquiry.quotedShippingUsd.toFixed(2);
    en.push("Thank you for asking about the " + amount + " delivery fee you see.");
    ru.push("Спасибо за вопрос о стоимости доставки " + amount + ", которую вы видите.");
  }
  if (inquiry.asksAboutPrime) {
    en.push("Prime shipping benefits apply to offers marked Prime.");
    ru.push("Льготы Prime на доставку действуют для предложений с отметкой Prime.");
    if (f?.prime === false) {
      en.push("Amazon currently lists our offer for this item without the Prime badge.");
      ru.push("Сейчас наше предложение по этому товару указано на Amazon без отметки Prime.");
    }
  }
  if (f?.shippingUsd != null && f.shippingUsd > 0) {
    const amount = "$" + f.shippingUsd.toFixed(2);
    en.push("Amazon currently lists shipping for our offer at " + amount + ".");
    ru.push("Для нашего предложения Amazon сейчас указывает доставку за " + amount + ".");
  }
  en.push("Before placing your order, you can see the shipping charge for each available delivery option at checkout.");
  ru.push("Перед оформлением заказа можно посмотреть стоимость каждого доступного способа доставки.");
  if (inquiry.asksAboutPrime && f?.prime !== false) {
    en.push("If the offer shows the Prime badge and you still see a fee, could you tell us which delivery option shows it? We can then look into that specific charge.");
    ru.push("Если у предложения есть отметка Prime, а плата всё равно отображается, подскажите, рядом с каким способом доставки она указана. Тогда мы сможем проверить именно эту сумму.");
  }
  return { en: "Hello,\n\n" + en.join(" ") + "\n\nBest regards,\nSalutem Solutions", ru: "Здравствуйте!\n\n" + ru.join(" ") + "\n\nС уважением,\nSalutem Solutions" };
}
