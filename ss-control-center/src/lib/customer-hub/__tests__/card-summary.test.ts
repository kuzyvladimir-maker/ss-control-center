import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCardSummary, carrierFromService, plainWords, shortService, splitDecision, splitFactLine } from "../card-summary";

// The decision screen (owner, 2026-11-29: "one solid block of text — I did not
// even read it"). The screen shows structured facts, so the mapper is tested on
// the shapes of real cases of that day.

const NOW = new Date("2026-11-29T23:00:00Z");

const UPS_EVENTS = [
  { date: "2026-11-22", time: "11:14", description: "Shipper created a label, UPS has not received the package yet. ", status: "M", location: "US" },
  { date: "2026-11-23", time: "20:09", description: "Arrived at Facility", status: "I", location: "Clearwater, FL, US" },
  { date: "2026-11-23", time: "21:13", description: "Departed from Facility", status: "I", location: "Clearwater, FL, US" },
  { date: "2026-11-24", time: "15:40", description: "Package transferred to post office", status: "I", location: null },
  { date: "2026-11-25", time: "04:19", description: "Received by the local post office", status: "I", location: null },
  { date: "2026-11-25", time: "12:16", description: "Package delivered by local post office ", status: "D", location: null },
];

const FROZEN_NOTE = "Замороженный заказ ушёл неускоренным сервисом (UPS Ground Saver (Tender to UPS only), обещанный срок 3 дн.); обычно для заморозки берём двухдневную доставку.";

function snapshot(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    collectedAt: "2026-11-29T22:05:02.922Z",
    items: [
      { key: "M1", present: true, fact: "", factRu: "текст покупателя", tried: [{ source: "Gmail", ok: true }] },
      { key: "M3", present: true, fact: "", factRu: "заказ Shipped, 1× Variety Pack, $115.69", tried: [{ source: "SP-API Orders", ok: true }, { source: "Veeqo", ok: false }] },
      { key: "M8", present: false, fact: "", factRu: "", tried: [] },
    ],
    evidence: {
      receivedAt: "2026-11-25T17:21:49.000Z",
      threadMode: "new",
      previousBuyerMessages: 0,
      label: { state: "purchased", at: "2026-11-22T19:14:36.032Z", checkedAt: "2026-11-29T22:05:02.100Z", source: "Veeqo" },
      tracking: { live: true, checkedAt: "2026-11-29T22:05:02.791Z", events: UPS_EVENTS, source: "UPS API (1Z16D1R0YW94310032)" },
      issues: [],
      dates: { purchased: "2026-11-21", shipBy: "2026-11-23", deliverBy: "2026-11-25" },
      purchasedLabel: { plannedShipDay: "2026-11-22", service: "UPS Ground Saver (Tender to UPS only)", carrier: "UPS", promisedDate: "2026-11-25", buyShipping: true, source: "Shipping Labels" },
      orderLines: [{ qty: 1, title: "Smucker's Uncrustables Frozen Sandwich Variety Pack, 24 Count" }],
    },
    decision: {
      ready: true,
      pattern: "MATRIX_PATTERN",
      action: null,
      rule: "Матрица CS T7",
      issues: [],
      threadMode: "new",
      notesRu: [FROZEN_NOTE, "По сканам посылка передана почте USPS для доставки «последней мили»."],
      delivery: {
        service: "UPS Ground Saver (Tender to UPS only)",
        promisedServiceDate: "2026-11-25",
        deliverBy: "2026-11-25",
        shipBy: "2026-11-23",
        lateVsService: false,
        lateVsDeliverBy: false,
        shippedOnTime: true,
        handedOverAsPlanned: null,
        buyShipping: true,
        delivered: true,
        serviceClass: "non_expedited",
        missingRu: ["передали ли перевозчику в день, на который куплен тариф — не доказано"],
        factRu: "",
        factEn: "",
      },
      priority: { amazonRelay: false, overdue: true, hoursWaiting: 101, rank: 1, reasonRu: null },
      factsRu: ["время в пути: около 40 ч"],
      lastMile: { handedToUsps: true, failedAttempt: null, deliveredTo: null, deliveredWording: null },
    },
    ...over,
  });
}

const ROW = {
  customerName: null,
  amazonOrderId: "114-9973587-4401856",
  storeName: "Salutem Solutions",
  product: "1× Smucker's Uncrustables Frozen Sandwich Variety Pack, Burstin' Blueberr (B0HDY9JWFB)",
  asin: "B0HDY9JWFB",
  productType: "Frozen",
  quantity: 1,
  orderDate: "2026-11-21",
  orderTotal: 115.69,
  carrier: "Buy Shipping",
  service: "UPS Ground Saver (Tender to UPS only)",
  trackingNumber: "1Z16D1R0YW94310032",
  requestedShippingService: "Standard",
  action: "clarify",
  whoShouldPay: "none",
  caseDataJson: snapshot(),
};

const BRIEF = [
  "Факты:",
  "- UPS Ground Saver (Buy Shipping). Доставлена 25.11 12:16, около 40 ч.",
  `- ${FROZEN_NOTE}`,
  "- Нет данных: состав Variety Pack.",
  "Решение: clarify, просим фото. После фото решаете вы (сумма $115.69 больше $50).",
  "Чего не пишем: состав набора, деньги, замену.",
  "Правило: MATRIX_PATTERN — Матрица CS T7: возврат в черновике — только без первого скана.",
].join("\n");

test("delivered order: the three fact blocks come from the snapshot, not from prose", () => {
  const s = buildCardSummary(ROW, { buyerName: "Jason", payload: { decisionRu: BRIEF }, now: NOW });
  assert.equal(s.buyer.name, "Jason", "the name found in mail history wins over the empty row");
  assert.equal(s.buyer.receivedAt, "2026-11-25T17:21:49.000Z");
  assert.deepEqual([s.order.purchasedOn, s.order.shipBy, s.order.deliverBy], ["2026-11-21", "2026-11-23", "2026-11-25"]);
  assert.equal(s.order.lines[0].title, "Smucker's Uncrustables Frozen Sandwich Variety Pack, 24 Count", "the full title from the order, not the truncated row");
  assert.equal(s.order.total, 115.69);
  assert.equal(s.order.productType, "Frozen");
  assert.equal(s.delivery.state, "delivered");
  assert.equal(s.delivery.carrier, "UPS", "'Buy Shipping' is how the label was bought, not a carrier");
  assert.equal(s.delivery.service, "UPS Ground Saver");
  assert.equal(s.delivery.serviceFull, "UPS Ground Saver (Tender to UPS only)");
  assert.equal(s.delivery.buyShipping, "yes");
  assert.equal(s.delivery.firstCarrierScan, "2026-11-23 20:09");
  assert.equal(s.delivery.deliveredAt, "2026-11-25 12:16");
  assert.equal(s.delivery.transitHours, 40);
  assert.equal(s.delivery.handedOverOnTime, "yes");
  assert.equal(s.delivery.handedOverAsPlanned, "unknown", "not proven stays unknown");
  assert.equal(s.delivery.withinServicePromise, "yes");
  assert.equal(s.delivery.withinDeliverBy, "yes");
  assert.equal(s.delivery.handedToPostOffice, true);
  assert.equal(s.delivery.labelPurchasedAt, "2026-11-22T19:14:36.032Z");
});

test("timeline keeps the key scans only: label, first carrier scan, hand-offs, delivery", () => {
  const s = buildCardSummary(ROW, { now: NOW });
  assert.deepEqual(s.delivery.timeline.map((t) => t.kind), ["label", "first_scan", "handoff", "handoff", "delivered"]);
  assert.equal(s.delivery.timeline[1].location, "Clearwater, FL, US");
  assert.equal(s.delivery.timeline[4].description, "Package delivered by local post office", "the carrier's wording, trimmed");
  assert.equal(s.delivery.scans.length, 6, "every scan stays available for the details section");
});

test("parcel still on its way: latest scan, carrier estimate, promises pending", () => {
  const events = [
    { date: "2026-11-25", time: "12:40", description: "Shipper created a label, UPS has not received the package yet. ", status: "M", location: "US" },
    { date: "2026-11-25", time: "19:03", description: "Arrived at Facility", status: "I", location: "Clearwater, FL, US" },
    { date: "2026-11-26", time: "10:20", description: "Departed from Facility", status: "I", location: "Jacksonville, FL, US" },
  ];
  const base = JSON.parse(snapshot());
  base.evidence.tracking.events = events;
  base.evidence.dates = { purchased: "2026-11-25", shipBy: "2026-11-27", deliverBy: "2026-12-07" };
  base.evidence.purchasedLabel.promisedDate = "2026-12-04";
  base.decision.delivery = { ...base.decision.delivery, promisedServiceDate: "2026-12-04", deliverBy: "2026-12-07", shipBy: "2026-11-27", delivered: false, handedOverAsPlanned: true };
  base.decision.carrierEstimate = { date: "2026-12-04", afterDeliverBy: false };
  base.decision.notesRu = [];
  base.decision.lastMile = null;
  base.cancelRequest = { requestedAt: "2026-11-27T11:15:10.000Z", beforeShipment: false };
  const s = buildCardSummary({ ...ROW, productType: "Dry", caseDataJson: JSON.stringify(base) }, { now: NOW });
  assert.equal(s.delivery.state, "in_transit");
  assert.equal(s.delivery.deliveredAt, null);
  assert.equal(s.delivery.withinServicePromise, "pending");
  assert.equal(s.delivery.withinDeliverBy, "pending");
  assert.equal(s.delivery.carrierEstimate, "2026-12-04");
  assert.equal(s.delivery.handedOverAsPlanned, "yes");
  assert.deepEqual(s.delivery.timeline.map((t) => t.kind), ["label", "first_scan", "latest"]);
  assert.equal(s.delivery.lastScan?.location, "Jacksonville, FL, US");
  assert.deepEqual(s.buyer.cancelRequest, { requestedAt: "2026-11-27T11:15:10.000Z", beforeLabel: false });
  assert.equal(s.warnings.length, 0);
});

test("a late delivery is said to be late, against each promise separately", () => {
  const base = JSON.parse(snapshot());
  base.decision.delivery = { ...base.decision.delivery, lateVsService: true, lateVsDeliverBy: false, shippedOnTime: false };
  const s = buildCardSummary({ ...ROW, caseDataJson: JSON.stringify(base) }, { now: NOW });
  assert.equal(s.delivery.withinServicePromise, "no");
  assert.equal(s.delivery.withinDeliverBy, "yes");
  assert.equal(s.delivery.handedOverOnTime, "no");
});

test("FedEx scans keep their own instants for an exact Eastern time on the screen", () => {
  const events = [
    { date: "2026-11-18", time: "16:18", instant: "2026-11-18T16:18:25-05:00", description: "Shipment information sent to FedEx", status: "OC", location: "US" },
    { date: "2026-11-18", time: "17:33", instant: "2026-11-18T17:33:00-05:00", description: "Picked up", status: "PU", location: "SAINT PETERSBURG, FL, US" },
    { date: "2026-11-25", time: "08:01", instant: "2026-11-25T08:01:00-05:00", description: "On FedEx vehicle for delivery", status: "OD", location: "WARWICK, RI, US" },
    { date: "2026-11-25", time: "12:07", instant: "2026-11-25T12:07:22-05:00", description: "Delivered", status: "DL", location: "West Warwick, RI, US" },
  ];
  const base = JSON.parse(snapshot());
  base.evidence.tracking.events = events;
  const s = buildCardSummary({ ...ROW, caseDataJson: JSON.stringify(base) }, { now: NOW });
  assert.deepEqual(s.delivery.timeline.map((t) => t.kind), ["label", "first_scan", "out_for_delivery", "delivered"]);
  assert.equal(s.delivery.timeline[3].instant, "2026-11-25T12:07:22-05:00");
});

test("no snapshot: the row's own fields are used and nothing is invented", () => {
  const s = buildCardSummary(
    { ...ROW, caseDataJson: null, trackingEvents: JSON.stringify(UPS_EVENTS), promisedEdd: "2026-11-25", shippedOnTime: true },
    { payload: { dataRu: ["заказ Shipped [источник: SP-API Orders; 2026-11-29T22:05:02.922Z]", "без источника"] }, now: NOW },
  );
  assert.equal(s.collectedAt, null);
  assert.equal(s.order.shipBy, null, "Ship by lives only in the snapshot — unknown, not guessed");
  assert.equal(s.order.deliverBy, "2026-11-25");
  assert.equal(s.order.lines[0].title, "Smucker's Uncrustables Frozen Sandwich Variety Pack, Burstin' Blueberr");
  assert.equal(s.order.lines[0].qty, 1);
  assert.equal(s.delivery.carrier, "UPS", "read from the service name");
  assert.equal(s.delivery.buyShipping, "unknown");
  assert.equal(s.delivery.withinServicePromise, "unknown", "no promised date of the service — no verdict");
  assert.equal(s.delivery.withinDeliverBy, "yes");
  assert.equal(s.delivery.handedOverOnTime, "yes");
  assert.equal(s.delivery.labelPurchasedAt, null);
  assert.deepEqual(s.details.facts, [
    { label: null, value: "заказ Shipped", sources: ["SP-API Orders"] },
    { label: null, value: "без источника", sources: [] },
  ]);
});

test("empty case: every value is unknown, never a default", () => {
  const s = buildCardSummary({}, { now: NOW });
  assert.equal(s.buyer.name, null);
  assert.equal(s.order.total, null);
  assert.deepEqual(s.order.lines, []);
  assert.equal(s.order.productType, null);
  assert.equal(s.delivery.state, "unknown");
  assert.equal(s.delivery.carrier, null);
  assert.equal(s.delivery.handedOverOnTime, "unknown");
  assert.equal(s.delivery.withinDeliverBy, "unknown");
  assert.deepEqual(s.delivery.timeline, []);
  assert.equal(s.decision.structured, false);
  assert.equal(s.decision.headline, null);
});

test("warnings: the top alert is danger, owner notes are warnings, the hand-off the timeline shows is not repeated", () => {
  const s = buildCardSummary(ROW, { payload: { alertRu: "Покупатель запросил отмену до отгрузки", decisionRu: BRIEF }, now: NOW });
  assert.deepEqual(s.warnings.map((w) => w.tone), ["danger", "warn"]);
  // Without scans there is no timeline to show the hand-off, so the note stays, as context.
  const bare = JSON.parse(snapshot());
  bare.evidence.tracking.events = [];
  assert.deepEqual(buildCardSummary({ ...ROW, caseDataJson: JSON.stringify(bare) }, { now: NOW }).warnings.map((w) => w.tone), ["warn", "note"]);
  assert.equal(s.warnings[1].text, FROZEN_NOTE);
  assert.equal(s.decision.reasons.length, 2, "the reason that repeats the warning word for word is shown once, as the warning");
  assert.ok(!s.decision.reasons.some((r) => r.startsWith("Замороженный заказ")));
});

test("details: snapshot facts carry a label and only the sources that answered", () => {
  const s = buildCardSummary(ROW, { now: NOW });
  assert.deepEqual(s.details.facts, [{ label: "Order", value: "заказ Shipped, 1× Variety Pack, $115.69", sources: ["SP-API Orders"] }]);
  assert.deepEqual(s.details.ruleFacts, ["время в пути: около 40 ч"]);
  assert.deepEqual(s.details.unknown, ["передали ли перевозчику в день, на который куплен тариф — не доказано"]);
});

test("missing facts are listed line by line", () => {
  const s = buildCardSummary(ROW, { payload: { missingRu: "• Нет: трекинг. Искали: Veeqo → API перевозчика.\n• Нет: тип товара. Искали: теги Veeqo." }, now: NOW });
  assert.deepEqual(s.missing, ["Нет: трекинг. Искали: Veeqo → API перевозчика.", "Нет: тип товара. Искали: теги Veeqo."]);
});

// ── The analyzer's brief ──────────────────────────────────────────────

test("brief is split by its markers; the action word leaves the headline", () => {
  const d = splitDecision(BRIEF);
  assert.equal(d.structured, true);
  assert.equal(d.headline, "Просим фото.");
  assert.equal(d.actionWord, "clarify");
  assert.deepEqual(d.next, ["После фото решаете вы (сумма $115.69 больше $50)."], "a full stop inside $115.69 does not split a sentence");
  assert.equal(d.reasons.length, 3);
  assert.equal(d.reasons[0], "UPS Ground Saver (Buy Shipping). Доставлена 25.11 12:16, около 40 ч.");
  assert.deepEqual(d.notSaid, ["состав набора, деньги, замену."]);
  assert.equal(d.rule, "MATRIX_PATTERN — Матрица CS T7: возврат в черновике — только без первого скана.");
  assert.equal(d.raw, BRIEF);
});

test("brief with bulleted 'what we do not write' and blank lines between sections", () => {
  const d = splitDecision(
    "Факты:\n- Доставлен 27.11 11:56.\n- Суть жалобы\n  неизвестна.\n\nРешение: clarify — просим описание и фото. Возврат $53.91 (> $50) — только по вашему решению.\n\nЧего не пишем:\n- Ни о возврате, ни о замене.\n- Отправка только по вашей команде.\nПравило: MATRIX_PATTERN — T11",
  );
  assert.equal(d.headline, "Просим описание и фото.");
  assert.deepEqual(d.next, ["Возврат $53.91 (> $50) — только по вашему решению."]);
  assert.deepEqual(d.reasons, ["Доставлен 27.11 11:56.", "Суть жалобы неизвестна."], "a wrapped bullet stays one reason");
  assert.deepEqual(d.notSaid, ["Ни о возврате, ни о замене.", "Отправка только по вашей команде."]);
});

test("a decision that does not start with an action word keeps its wording", () => {
  const d = splitDecision("Факты:\n- В пути.\nРешение: T10 «в пути» — отмена невозможна, без возврата денег. Ответьте на официальный запрос отмены в Seller Central (отклонить как отгруженный). Проверьте второй заказ.\nЧего не пишем: «refuse/return», обещание денег.");
  assert.equal(d.headline, "«в пути» — отмена невозможна, без возврата денег.", "the matrix row number is not part of the decision line");
  assert.equal(d.actionWord, null);
  assert.ok(d.raw.includes("T10"), "the row number stays in the full text");
  assert.deepEqual(d.next, ["Ответьте на официальный запрос отмены в Seller Central (отклонить как отгруженный).", "Проверьте второй заказ."]);
  assert.equal(d.rule, null);
});

test("a brief without its markers is not split — the screen shows it whole", () => {
  for (const raw of ["Не хватает фактов / конфликт правил: нет трекинга.", "Решения нет: не хватает данных (см. выше).", "—", "Факты:\n- только факты, решения нет"]) {
    const d = splitDecision(raw);
    assert.equal(d.structured, false, raw);
    assert.equal(d.headline, null);
    assert.deepEqual(d.reasons, []);
    assert.equal(d.raw, raw);
  }
  assert.equal(splitDecision(null).raw, "");
});

test("a bare action word is not stripped into an empty headline", () => {
  assert.equal(splitDecision("Решение: clarify.").headline, "Clarify.");
});

test("the decision line starts with a capital letter", () => {
  assert.equal(splitDecision("Решение: проверка места доставки, затем A-to-z. Платит не продавец.").headline, "Проверка места доставки, затем A-to-z.");
});

// ── Small helpers ─────────────────────────────────────────────────────

test("service and carrier names", () => {
  assert.equal(shortService("FedEx Ground Economy (Tender to FedEx only)"), "FedEx Ground Economy");
  assert.equal(shortService("FedEx 2Day® One Rate (Saturday)"), "FedEx 2Day One Rate (Saturday)", "Saturday is part of the service");
  assert.equal(shortService(null), null);
  assert.equal(carrierFromService("FedEx 2Day® One Rate"), "FedEx");
  assert.equal(carrierFromService("USPS Ground Advantage"), "USPS");
  assert.equal(carrierFromService("Standard"), null);
});

test("fact line: the source tail is split off, its timestamp dropped", () => {
  assert.deepEqual(splitFactLine("тип Frozen [источник: теги Veeqo первой позиции; 2026-11-29T22:05:02.922Z]"), { label: null, value: "тип Frozen", sources: ["теги Veeqo первой позиции"] });
  assert.deepEqual(splitFactLine("ответ просрочен: ждёт 101 ч"), { label: null, value: "ответ просрочен: ждёт 101 ч", sources: [] });
});

test("the screen says rule names in words and marks UTC times; the brief itself stays as written", () => {
  assert.equal(plainWords("Первое сообщение и запрос отмены — после этикетки; CANCEL_BEFORE_LABEL не применим."), "Первое сообщение и запрос отмены — после этикетки; случай «отмена до покупки этикетки» не применим.");
  assert.equal(plainWords("Этикетка куплена 25.11 20:40Z; UPS принял 25.11 19:03."), "Этикетка куплена 25.11 20:40 UTC; UPS принял 25.11 19:03.");
  assert.equal(plainWords("Доставлено 25.11 12:16, в срок."), "Доставлено 25.11 12:16, в срок.");
  const brief = "Факты:\n- Этикетка 25.11 20:40Z; CANCEL_BEFORE_LABEL не применим.\nРешение: «в пути» — отмена невозможна.\nЧего не пишем: деньги.\nПравило: CANCEL_MESSAGE_SHIPPED — отмена после отгрузки";
  const split = splitDecision(brief);
  assert.deepEqual(split.reasons, ["Этикетка 25.11 20:40 UTC; случай «отмена до покупки этикетки» не применим."]);
  assert.match(split.rule || "", /CANCEL_MESSAGE_SHIPPED/, "the rule line under Details keeps the identifier");
  assert.equal(split.raw, brief);
});
