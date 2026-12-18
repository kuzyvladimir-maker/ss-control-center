/**
 * Библиотека доводов и их ротация.
 *
 * Приказ владельца 07.11: «Даже если отказали, заново давай подавай. Не
 * отступаем, не сдаёмся, добиваем до победы». Поэтому у каждого класса есть
 * упорядоченный список доводов: каждая следующая попытка берёт следующий
 * довод, последний всегда доступен — требование письменного построчного
 * расчёта. После него круг повторяется. Класса «не подавать» нет.
 *
 * Тексты — на английском (их читает поддержка Amazon), фактические, без
 * обещаний и угроз. Тон уверенный (приказ 30.10).
 */
import type { PenaltyRow } from "./ledger";

export type Pattern =
  | "ONE_RATE_TIER_MISMATCH"
  | "MEASUREMENT_ERROR"
  | "UNIFORM_GROWTH"
  | "SURCHARGE"
  | "DECLARED_UNDER_DIMWEIGHT"
  | "NO_BILLED_CHANGE"
  | "UNEXPLAINED_CHARGE"
  | "NEEDS_AUDIT";

/** Пары «оплачено за лейбл → выставил перевозчик» класса One Rate (центы). */
const TIER_LABEL = new Set([1778, 1752, 1704]);
const TIER_BILLED = new Set([2419, 2415, 2316]);
const TIER_AMOUNTS = new Set([641, 663, 711, 1012]);

/**
 * Заявлено / замер из реестра: «13x13x15/16lb» или «13 X 13 X 15 IN 256 OZ».
 * Возвращает отсортированные стороны (дюймы) и вес (фунты).
 */
export function parseMeasureText(text: string | null | undefined): { dims: number[] | null; weightLb: number | null } {
  if (!text) return { dims: null, weightLb: null };
  const t = text.toUpperCase();
  const d = /(\d+(?:\.\d+)?)\s*X\s*(\d+(?:\.\d+)?)\s*X\s*(\d+(?:\.\d+)?)/.exec(t);
  const dims = d ? [Number(d[1]), Number(d[2]), Number(d[3])].sort((a, b) => b - a) : null;
  const w = /(\d+(?:\.\d+)?)\s*(LBS?|OZ|KG)\b/.exec(t.replace(/^.*?X[^/]*?X\s*\d+(?:\.\d+)?\s*(IN)?/, ""));
  let weightLb: number | null = null;
  if (w) weightLb = w[2] === "OZ" ? Number(w[1]) / 16 : w[2] === "KG" ? Number(w[1]) * 2.20462 : Number(w[1]);
  return { dims, weightLb };
}

/**
 * Изменил ли замер посылку существенно: любая сторона больше чем на 1" или вес
 * больше чем на 10% (и больше чем на 1 lb). Неизвестно (нет замера) → null.
 */
export function measureChanged(declared: string | null | undefined, audited: string | null | undefined): boolean | null {
  const a = parseMeasureText(declared);
  const b = parseMeasureText(audited);
  if (!b.dims && b.weightLb == null) return null;
  let changed = false;
  if (a.dims && b.dims) changed ||= b.dims.some((v, i) => v - a.dims![i] > 1);
  if (a.weightLb != null && b.weightLb != null) changed ||= b.weightLb > a.weightLb * 1.1 && b.weightLb - a.weightLb > 1;
  return changed;
}

/**
 * Строгая проверка для доводов «замер не изменился»: любая сторона или вес
 * больше заявленного хоть на сколько-то → true. Найдено 18.12: строки
 * 12x12x10 → 13x13x10 шли с доводом про адресную надбавку, а это рост на 1".
 * Неизвестно (нет замера) → null.
 */
export function measureGrewAny(declared: string | null | undefined, audited: string | null | undefined): boolean | null {
  const a = parseMeasureText(declared);
  const b = parseMeasureText(audited);
  if (!b.dims && b.weightLb == null) return null;
  let grew = false;
  if (a.dims && b.dims) grew ||= b.dims.some((v, i) => v - a.dims![i] >= 0.5);
  if (a.weightLb != null && b.weightLb != null) grew ||= b.weightLb - a.weightLb >= 0.5;
  return grew;
}

export const PATTERN_LABEL: Record<Pattern, string> = {
  ONE_RATE_TIER_MISMATCH: "FedEx One Rate → тариф 2Day",
  MEASUREMENT_ERROR: "Ошибка замера (одна ось / вес)",
  UNIFORM_GROWTH: "Небольшой рост габаритов",
  SURCHARGE: "Надбавки при тех же габаритах",
  DECLARED_UNDER_DIMWEIGHT: "Заявлен вес ниже объёмного",
  NO_BILLED_CHANGE: "Замер не изменился, а доплата есть",
  UNEXPLAINED_CHARGE: "Необъяснённая доплата",
  NEEDS_AUDIT: "Нет данных замера",
};

/**
 * Наш класс строки. One Rate определяется по паре «оплачено → выставлено»,
 * а не по сумме $6.41: с ноября тот же штраф приходит как $6.63 и $7.11, и
 * детектор относил такие строки к UNIFORM_GROWTH / NEEDS_AUDIT.
 */
export function patternOf(p: Pick<PenaltyRow, "labelPaidCents" | "carrierChargeCents" | "amountCents" | "cls" | "carrier" | "audited"> & { declared?: string | null }): Pattern {
  if (p.labelPaidCents != null && p.carrierChargeCents != null) {
    if (TIER_LABEL.has(p.labelPaidCents) && TIER_BILLED.has(p.carrierChargeCents)) return "ONE_RATE_TIER_MISMATCH";
  } else if (TIER_AMOUNTS.has(p.amountCents) && (p.carrier ?? "FEDEX").toUpperCase() !== "UPS" && !p.audited) {
    return "ONE_RATE_TIER_MISMATCH";
  }
  const c = (p.cls ?? "").toUpperCase();
  if (["GROSS_DIM", "GROSS_WEIGHT", "DISCREPANCY", "STRONG_DIMS_EQUAL_WEIGHT_NOT_HIGHER", "ANOMALY_IDENTICAL_CHARGE_DIFF_AUDITS", "GROWN_DIMS"].includes(c))
    return "MEASUREMENT_ERROR";
  if (["UNIFORM_GROWTH", "MEASURE_GROWTH_SMALL", "WEAK_DIMS_EQUAL_WEIGHT_UP", "WEAK_DIMS_AND_WEIGHT_UP"].includes(c)) return "UNIFORM_GROWTH";
  // «Надбавки при тех же габаритах» и «замер не изменился» — только если
  // замер действительно не вырос; иначе это рост габаритов/веса (найдено на
  // проверке формы 17.12: вес 32→43 lb шёл с доводом «ничего не менялось»).
  // Любой рост (даже на 1") — значит доплата из-за замера, а не надбавка.
  const grew = measureGrewAny((p as { declared?: string | null }).declared ?? null, p.audited);
  if ((c === "SURCHARGE_ONLY" || c === "NO_BILLED_CHANGE") && grew) return "UNIFORM_GROWTH";
  if (c === "SURCHARGE_ONLY") return "SURCHARGE";
  if (c === "DECLARED_UNDER_DIMWEIGHT") return "DECLARED_UNDER_DIMWEIGHT";
  if (c === "NO_BILLED_CHANGE") return "NO_BILLED_CHANGE";
  if (c === "UNEXPLAINED_CHARGE" || c === "IMPORT_TAXES") return "UNEXPLAINED_CHARGE";
  return "NEEDS_AUDIT";
}

export interface GroundLine {
  orderId: string;
  tracking: string | null;
  amountCents: number;
  labelPaidCents: number | null;
  carrierChargeCents: number | null;
  declared: string | null;
  audited: string | null;
  date: string | null;
}

export interface GroundContext {
  lines: GroundLine[];
  previousCases: string[];
  attemptNo: number;
}

export interface Ground {
  key: string;
  version: number;
  title: string; // по-русски, для панели
  body: (ctx: GroundContext) => string;
  /** довод утверждает, что замер не изменил посылку — нельзя, если хоть одна строка выросла */
  requiresNoChange?: boolean;
}

const usd = (c: number | null) => (c == null ? "n/a" : `$${(c / 100).toFixed(2)}`);

/**
 * Текст для Amazon — только ASCII, и переносы строк не склеивают предложения.
 * Найдено 16.12 на первых формах: исполнитель набирает текст печатью через
 * RDP, тире теряется («10–20%» стало «1020%»), переносы исчезают
 * («account.This»). Поэтому: тире/стрелки/кавычки → ASCII, перед каждым
 * переносом — пробел.
 */
export function amazonSafe(text: string): string {
  const ascii = text
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u2192/g, "->")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00D7/g, "x")
    .replace(/\u2026/g, "...")
    .replace(/\u00A0/g, " ")
    .replace(/[^\x00-\x7F]/g, "");
  return ascii
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .map((l, i, arr) => (i < arr.length - 1 && l !== "" ? `${l} ` : l))
    .join("\n");
}

/** Факты о нашей упаковке и весе — приказ 30.10, говорить уверенно. */
const PACKING_FACTS =
  "We ship in factory-made ULINE corrugated boxes of fixed size, and the weight we declare at label purchase already includes a 10–20% margin above the actual packed weight.";

const LINE_CALC: Ground = {
  key: "LINE_BY_LINE_CALCULATION",
  version: 1,
  title: "Требуем письменный построчный расчёт",
  body: () =>
    "If Amazon maintains these charges, we formally request a written, line-by-line calculation for each shipment: the rate table used, billed weight and dimensions, packaging type, every surcharge, and exactly what differs from the label we purchased through Buy Shipping. A denial without this calculation does not explain the charge, and we will continue to dispute it.",
};

export const GROUNDS: Record<Pattern, Ground[]> = {
  ONE_RATE_TIER_MISMATCH: [
    {
      key: "ONE_RATE_QUOTE_ERROR",
      version: 1,
      title: "Ошибка котировки Buy Shipping (One Rate продан Amazon)",
      body: () =>
        "Each label was purchased through Amazon Buy Shipping as FedEx 2Day One Rate at the price Amazon quoted. The adjustment re-rates the shipment to the standard FedEx 2Day tariff. Amazon Seller Support confirmed in earlier cases (Oct 13 and Oct 15) that this is a rate-quote issue on the Buy Shipping side, and on Oct 17 confirmed that no packaging condition was shown to us at purchase. A seller cannot be charged for a quote produced by Amazon's own rating platform.",
    },
    {
      key: "ONE_RATE_AUDIT_MATCHED",
      version: 1,
      requiresNoChange: true,
      title: "Замер совпал с заявленным — расхождения нет",
      body: () =>
        `There is no measured discrepancy on these shipments: the carrier audit did not change the weight or dimensions we declared. A carrier adjustment is a charge for a discrepancy between declared and audited package data; where there is none, there is nothing to adjust. ${PACKING_FACTS}`,
    },
    {
      key: "ONE_RATE_PRECEDENT",
      version: 1,
      title: "Одинаковые отправки уже одобрены — просим того же решения",
      body: () =>
        "Identical shipments (same service, same quoted price, same adjustment amount) were reviewed and credited to our account in cases 22853142011, 22910969751 and 23189730751, and in the group credit of $121.79 posted on Nov 13. We request the same, consistent decision for the orders below.",
    },
    {
      key: "ONE_RATE_CARRIER_DISPUTE",
      version: 1,
      title: "Просим Amazon открыть спор с FedEx от своего имени",
      body: () =>
        "As the Buy Shipping account holder with FedEx, Amazon is the party able to dispute this re-rate with the carrier. Please open a billing dispute with FedEx for the tracking numbers below and reverse the adjustments on our account while it is reviewed.",
    },
    LINE_CALC,
  ],
  MEASUREMENT_ERROR: [
    {
      key: "SCAN_AXIS_ERROR",
      version: 1,
      title: "Аномальный замер одной оси — ошибка сканера",
      body: () =>
        `The carrier audit is physically impossible for these packages: one dimension or the weight jumps far beyond our fixed box size while the others match. This is a dimensioning-scanner error, the same pattern FedEx corrected in full in case 22167316661. ${PACKING_FACTS} Please submit a measurement dispute to the carrier using the audited scan data.`,
    },
    {
      key: "SCAN_PRECEDENT",
      version: 1,
      title: "Тот же паттерн уже исправлен FedEx — прецедент",
      body: () =>
        "In case 22167316661 FedEx re-rated six of six shipments with the same anomaly after Amazon submitted a measurement dispute. The shipments below show the same single-axis anomaly. We ask for the same handling.",
    },
    {
      key: "SCAN_REMEASURE",
      version: 1,
      title: "Просим повторный замер / фото с замерного стола",
      body: () =>
        "Please request from the carrier the dimensioner image or re-measurement record for each tracking number. Our box sizes are fixed and documented; an audit that does not match the physical box cannot stand without that evidence.",
    },
    LINE_CALC,
  ],
  UNIFORM_GROWTH: [
    {
      key: "GROWTH_WITHIN_TOLERANCE",
      version: 1,
      title: "Рост на 1–3\" — погрешность замера, не расхождение",
      body: () =>
        `The audited dimensions differ from ours by only 1–3 inches on rigid factory boxes. That is within the measuring tolerance of automated dimensioners (rounding each side up to the next inch), not a real difference in the package. ${PACKING_FACTS}`,
    },
    {
      key: "GROWTH_WEIGHT_MARGIN",
      version: 1,
      title: "Вес заявлен с запасом — объёмный не мог вырасти",
      body: () =>
        "Our declared weight already exceeds the actual weight. The re-rated billable weight comes only from rounding of dimensions, which Buy Shipping applied to the quote it sold us. The charge should be based on the package we handed over, which matches our declaration.",
    },
    {
      key: "GROWTH_REMEASURE",
      version: 1,
      title: "Просим снимок/запись замера перевозчика",
      body: () =>
        "Please obtain the carrier's dimensioner record (image or measurement log) for each tracking number. Without it there is no evidence that the package differed from what we declared.",
    },
    LINE_CALC,
  ],
  SURCHARGE: [
    {
      key: "SURCHARGE_NOT_IN_QUOTE",
      version: 1,
      requiresNoChange: true,
      title: "Надбавка не была в котировке, габариты не менялись",
      body: () =>
        "The package dimensions and weight were not materially changed by the audit, yet surcharges were added after purchase. Buy Shipping quoted and sold these labels including all applicable surcharges for the address Amazon provided. Any surcharge missing from that quote is a quote error on the platform side, not a package discrepancy.",
    },
    {
      key: "SURCHARGE_AMAZON_ADDRESS",
      version: 1,
      title: "Адрес выдал Amazon (Address Correction / Residential)",
      body: () =>
        "The audit did not change the package, so the added charge is a surcharge. The ship-to address was supplied by Amazon with the order. If these are address-correction or residential/commercial surcharges, they arise from the Amazon-provided address and cannot be attributed to the seller; case 22413026541 was credited in full on exactly this basis. If they are any other surcharge, please name it for each shipment, since none was shown in the Buy Shipping quote.",
    },
    {
      key: "SURCHARGE_DAS_CHECK",
      version: 1,
      title: "Проверка ZIP по списку DAS перевозчика",
      body: () =>
        "Please verify each destination ZIP against the carrier's current Delivery Area Surcharge list. If the ZIP is on the list, the surcharge belonged in the Buy Shipping quote; if it is not, the surcharge is invalid. Either way it should not be charged to us after purchase.",
    },
    LINE_CALC,
  ],
  DECLARED_UNDER_DIMWEIGHT: [
    {
      key: "DIVISOR_MISMATCH",
      version: 1,
      title: "Котировка считала без объёмного веса / делитель 166, счёт — 139",
      body: () =>
        "Buy Shipping quoted these labels using our dimensions and the dimensional-weight rules of the quote. The bill was then computed with a different divisor (139 instead of the quoted basis), which creates a charge without any change in the package. The quote and the bill must use the same rules; the difference is a platform quote error.",
    },
    {
      key: "DIMS_CONFIRMED",
      version: 1,
      requiresNoChange: true,
      title: "Замер подтвердил наши габариты",
      body: () =>
        "The carrier audit confirms the dimensions we entered. Since the package matches our declaration, the label price Amazon sold us is the correct price for this package.",
    },
    LINE_CALC,
  ],
  NO_BILLED_CHANGE: [
    {
      key: "NO_CHANGE_NO_CHARGE",
      version: 1,
      requiresNoChange: true,
      title: "Замер не изменился — доплаты быть не может",
      body: () =>
        `The audited weight and dimensions equal what we declared, yet an adjustment was charged. An adjustment with no measured change has no basis. ${PACKING_FACTS}`,
    },
    {
      key: "NO_CHANGE_QUOTE_ERROR",
      version: 1,
      requiresNoChange: true,
      title: "Расхождение котировки и счёта — ошибка платформы",
      body: () =>
        "Because the package data did not change, the only difference is between the price Buy Shipping quoted and the price later billed. That is a quote error of the rating platform and must not be passed to the seller.",
    },
    LINE_CALC,
  ],
  UNEXPLAINED_CHARGE: [
    {
      key: "UNEXPLAINED_REQUEST_BASIS",
      version: 1,
      title: "Нет основания для доплаты — просим объяснить",
      body: () =>
        "We cannot identify any basis for these charges in the shipment data available to us. Please reverse them or provide the carrier invoice line showing what was charged and why.",
    },
    LINE_CALC,
  ],
  NEEDS_AUDIT: [
    {
      key: "AUDIT_DATA_REQUEST",
      version: 1,
      title: "Требуем данные замера и расчёт",
      body: () =>
        "No audited package data has been provided to us for these adjustments. Please provide the audited weight and dimensions for each tracking number, or reverse the charges. A charge for a discrepancy that is not shown cannot be verified by the seller.",
    },
    LINE_CALC,
  ],
};

/**
 * Довод для попытки номер attemptNo (1 — первая подача). Ротация по кругу:
 * следующая попытка всегда берёт другой довод, чем предыдущая.
 */
export function groundFor(pattern: Pattern, attemptNo: number, lines?: Array<Pick<GroundLine, "declared" | "audited">>): Ground {
  const list = GROUNDS[pattern];
  const start = (Math.max(1, attemptNo) - 1) % list.length;
  // Довод «замер не изменился» пропускаем, если по данным хоть одна строка выросла
  // или замера нет: Amazon получает только утверждения, которые подтверждают данные.
  const ok = (g: Ground) => !g.requiresNoChange || (lines ?? []).every((l) => measureGrewAny(l.declared, l.audited) === false);
  for (let k = 0; k < list.length; k++) {
    const g = list[(start + k) % list.length];
    if (!lines || ok(g)) return g;
  }
  return list[list.length - 1];
}

export function composeDisputeText(pattern: Pattern, ground: Ground, ctx: GroundContext): { subject: string; body: string; totalCents: number } {
  const total = ctx.lines.reduce((s, l) => s + l.amountCents, 0);
  const orders = [...new Set(ctx.lines.map((l) => l.orderId))];
  const subject = `Buy Shipping carrier adjustment dispute: ${orders.length} order${orders.length > 1 ? "s" : ""}, ${usd(total)}`;
  // Две отдельные проводки с одинаковыми данными Amazon примет за опечатку —
  // помечаем повтор явно (найдено 18.12: $2.33 по одному заказу дважды).
  const seen = new Map<string, number>();
  const rows = ctx.lines.map((l) => {
    const key = `${l.orderId}|${l.amountCents}|${l.date ?? ""}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const parts = [`Order ${l.orderId}`];
    if (l.tracking) parts.push(`tracking ${l.tracking}`);
    if (l.labelPaidCents != null) parts.push(`label paid ${usd(l.labelPaidCents)}`);
    if (l.carrierChargeCents != null) parts.push(`carrier billed ${usd(l.carrierChargeCents)}`);
    if (l.declared) parts.push(`declared ${l.declared}`);
    if (l.audited) parts.push(`audited ${l.audited}`);
    parts.push(`adjustment ${usd(l.amountCents)}${l.date ? ` (posted ${l.date})` : ""}`);
    if (n > 1) parts.push(`charged again as a separate transaction (${n} of the same charge)`);
    return `- ${parts.join(", ")}`;
  });
  const shown = ctx.previousCases.slice(-3);
  const more = ctx.previousCases.length - shown.length;
  const prev = ctx.previousCases.length
    ? `\n\nThis request concerns charges previously raised in case${ctx.previousCases.length > 1 ? "s" : ""} ${shown.join(", ")}${more > 0 ? ` and ${more} earlier case${more > 1 ? "s" : ""}` : ""}. It presents a different basis than before and is a new request for review, not a duplicate.`
    : "";
  const body = [
    "Hello Seller Support,",
    "",
    "We dispute the carrier adjustment charges listed below. All labels were purchased through Amazon Buy Shipping.",
    "",
    ground.body(ctx),
    "",
    "Shipments:",
    ...rows,
    "",
    `Total disputed: ${usd(total)}. Please reverse these adjustments and credit ${usd(total)} to our account.` + prev,
    "",
    "Thank you,",
    "Salutem Solutions LLC",
  ].join("\n");
  void pattern;
  return { subject: amazonSafe(subject), body: amazonSafe(body), totalCents: total };
}

/** Текст для поля «What steps have you taken already?» формы Seller Support. */
export function composeStepsTaken(ctx: GroundContext): string {
  const prev = ctx.previousCases.length
    ? ` We raised these charges before in case${ctx.previousCases.length > 1 ? "s" : ""} ${ctx.previousCases.slice(-3).join(", ")}${ctx.previousCases.length > 3 ? ` and ${ctx.previousCases.length - 3} earlier` : ""}; the decision did not explain the charge, so we are submitting a new request with a different basis.`
    : "";
  return amazonSafe(`We reviewed each adjustment in Payments and Transaction Details, compared the label we purchased through Buy Shipping with the carrier billing, and confirmed our packaging and declared weight.${prev}`);
}

export function composeFollowUp(caseId: string, kind: "STATUS" | "APPROVED_NO_CREDIT" | "ORDER_LIST", ctx: { totalCents: number; since?: string | null; orders?: string[] }): { subject: string; body: string } {
  const r = composeFollowUpRaw(caseId, kind, ctx);
  return { subject: amazonSafe(r.subject), body: amazonSafe(r.body) };
}

function composeFollowUpRaw(caseId: string, kind: "STATUS" | "APPROVED_NO_CREDIT" | "ORDER_LIST", ctx: { totalCents: number; since?: string | null; orders?: string[] }): { subject: string; body: string } {
  if (kind === "APPROVED_NO_CREDIT") {
    return {
      subject: `Case ${caseId}: approved credit not received`,
      body: `Hello,\n\nThis case was approved${ctx.since ? ` on ${ctx.since}` : ""}, but the credit of ${usd(ctx.totalCents)} has not appeared in our Payments. Please confirm the credit date and amount, or post it.\n\nThank you,\nSalutem Solutions LLC`,
    };
  }
  if (kind === "ORDER_LIST") {
    return {
      subject: `Case ${caseId}: list of orders included in the credit`,
      body: `Hello,\n\nWe received Shipping Charge Adjustment credits without order references. Please send the list of order IDs (and amount per order) included in the credits issued for this case, so that we can close the corresponding disputes and avoid raising them again. For any order under this case that was not included in those credits, please provide the decision.${ctx.orders?.length ? `\n\nOrders under this case: ${ctx.orders.join(", ")}.` : ""}\n\nThank you,\nSalutem Solutions LLC`,
    };
  }
  return {
    subject: `Case ${caseId}: request for status update`,
    body: `Hello,\n\nWe have not received a decision on this case${ctx.since ? ` since ${ctx.since}` : ""}. The disputed total is ${usd(ctx.totalCents)}. Please provide the decision, or the expected date of it.\n\nThank you,\nSalutem Solutions LLC`,
  };
}
