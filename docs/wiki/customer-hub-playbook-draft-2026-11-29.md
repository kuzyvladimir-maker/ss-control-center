> **Status: DRAFT, 2026-11-29 — not applied to the hub yet.** Built from 145 real cases in the
> owner's ChatGPT support chat (19 Mar – 19 Oct 2026). The hub's rules change only after the
> owner rules on section E. Plain-language summary:
> [customer-hub-playbook-summary-ru-2026-11-29](customer-hub-playbook-summary-ru-2026-11-29.md).
> Parent: [Customer Hub](customer-hub.md). Frame numbers (fNNNN) point into the private chat
> transcript kept on the agent server, never in git.

# Customer-service decision playbook — draft from 8 months of handled cases

Draft of 2026-11-29. Built from the three extraction files of the owner's ChatGPT chat (19 Mar – 19 Oct 2026, frames f0001–f0475) and compared with the hub's current matrix, wiki and code. Nothing here is implemented.

**How to read the support marks**

| Mark | Meaning |
|---|---|
| **OWNER RULE** | The owner said it explicitly (Russian quote given). |
| **ESTABLISHED** | 3 or more consistent cases, no owner objection. |
| **WEAK** | 1–2 cases, or only ChatGPT's uncontested proposal. |
| **CONFLICT** | The history contradicts itself or a standing owner rule. Listed for the owner in section E. |

Ranking used throughout: standing owner rules (given in the task) > explicit owner statements in the chat > what was actually sent > what ChatGPT proposed. Where practice changed, the latest frames win unless the owner reversed them later.

Frames are cited as `fNNNN`. Buyer names in quoted replies are replaced by `{Name}`, places by `{city}`, tracking numbers by `{tracking}`.

**Base:** 145 distinct cases (28 + 67 + 51, one case spans parts 2 and 3). The owner seldom wrote "sent", so "final reply" means the last draft after his last input.

---

## A. Fact pack — what a case needs before any decision

The owner's 3–4 screenshots carried the facts below. The owner stated the requirement himself:

> «…описать по датам, когда заказ якобы поступил, до какой даты он должен был быть отправлен, до какой даты он должен приехать, и потом по факту, когда он был отправлен, когда он по факту приехал, с задержкой или нет, и что человек пишет…» (f0187–0188)
> Every case record: order date, ship-by, deliver-by, actual ship, actual delivery, delay yes/no, the buyer's message.

> «…что произошло с этим заказом с точки зрения именно трекинга. То есть он вовремя пришёл, с опозданием, либо ещё не пришёл, либо он потерялся…» (f0168)
> Classify every case first by tracking state: on time / late / not yet arrived / lost.

| # | Fact | Why it matters | Decisions that turn on it |
|---|---|---|---|
| F1 | Buyer's message, literal, and who wrote it (buyer / Amazon CS relay / brand owner / return request form) | The claim type selects the branch. An Amazon CS relay is not an order to refund (f0367, f0400). A "listing inaccuracy" letter outside Amazon's channels is a brand owner, not Amazon (f0359). | All |
| F2 | Earlier messages in the thread and what we already answered or did | The owner repeatedly demanded this: «Мы уже отвечали на это сообщение. У тебя должна быть вся информация.» (f0403; also f0425, f0437, f0453, f0474). A follow-up gets a short next step, not a re-tell. The count of contacts changes the wording, not the decision. | B1, B2, B3, B7 |
| F3 | Order page: purchase date, **Ship by**, **Deliver by** | Ship by and Deliver by are deadlines, not plans (f0381–0382). "Delivered after Deliver by" is the owner's test for a carrier delay (f0175). | B3, B4, B7 |
| F4 | Order status (Unshipped / Shipped / Delivered) and whether a label exists, with the label purchase time | Unshipped inside Ship by is not a problem (f0381). The label time against an official cancellation request decides the standing "cancel before label" rule. | B4, B7 |
| F5 | Items, quantity, pack configuration as listed (for example "2 Count, Pack of 3"), and what was physically packed | Most "missing item" claims were misread listings or a 1 × 2 lb pack sent for 2 × 1 lb (f0387, f0463, f0466, f0473). | B6 |
| F6 | Order total, item price, shipping paid by the buyer | Money above $50 is the owner's decision. Shipping-cost complaints need the amount the buyer paid. | B9, any refund |
| F7 | Shipping level the buyer selected (Standard / Next Day) and the service we bought (FedEx 2Day, UPS Ground, UPS Ground Saver, Next Day Air Saver…) | «Смотри именно на шиппинг-сервис, который мы выбрали.» (f0411). It decides fault: 2-day service that took 2 days is not a delay; a buyer who paid Next Day and got Ground is a mismatch (f0138); a buyer who chose Next Day pays for it (f0275). | B2, B3, B9 |
| F8 | Label source (Amazon Buy Shipping / Veeqo) and the badges "Claims Protected", "OTDR Protected", "A-to-z eligible" | The owner's doctrine rests on it: «мы покупали сервис у amazon а значит я считаю что это ответственность amazon» (f0430). | B1, B3, B8 |
| F9 | **First carrier scan** (pickup) date and time, against the label date and Ship by | Label 25 Mar, pickup 30 Mar turned a "carrier delay" into our own late handover; the owner accepted this: «Я думаю ты прав мы действительно фактически отправили этот заказ 30 марта» (f0082). No scan at all = the standing "label only" rule. | B2, B3, standing rules |
| F10 | Tracking events: hand-offs (UPS → USPS), exceptions ("incorrectly sorted", "customer not available or business closed", "hold at Access Point", "notice left", "postage due"), last scan and place | These explain most "where is it" messages without any money (f0030, f0230, f0295, f0332). A carrier-admitted exception is the proof for the A-to-z route (f0413). | B3, B4, B16 |
| F11 | Delivered date, time, place; **days and hours in transit from the first scan** | The owner judges plausibility by hours: under 48 h he does not accept a spoilage claim (f0375); 72 h is the packaging's design limit (f0268). | B2, B3 |
| F12 | Proof of delivery: scan wording ("Left at front door", "Left at the Dock", "handed to an individual"), "Received by …", the delivery photo and what it shows | A photo is the strongest defence (f0217). An ambiguous photo (grass, several boxes) changes the question asked (f0422, f0468). A named receiver changes the case (f0440). | B1 |
| F13 | Destination type (house / apartment / business / institution / PO box / locker) and the city/ZIP on the order against the delivery scan | Tailors the check list (f0311, f0315, f0321). City names on tracking are often hubs; ZIP and street decide (f0071, f0203). | B1 |
| F14 | Product type: frozen / chilled / shelf-stable / bakery / non-food. From Veeqo tags only. | Chilled products are not meant to arrive frozen (f0458). Bakery cannot survive a reship (f0295). Non-food returns follow the normal Amazon return flow (f0424). | B2, B5, B17 |
| F15 | Packaging actually used for this item (foam cooler + gel packs; or foil + gel packs + foam wrap for small items; retail carton removed or kept) | The owner corrected invented packaging twice: «мы его не отправляем в пенопластовом контейнере» (f0376); «Почему ты пишешь два?» (f0374). | B2, B8 |
| F16 | What has already been done: refund, replacement shipped (with tracking), cancellation, A-to-z claim, chargeback | "Refund already issued" turns the reply into a short confirmation (f0108, f0323, f0401). | All |
| F17 | Official cancellation request from Amazon (time) against label time | Standing rule: a request before the label forbids refusing a refund. A plain message is not an official request (f0470). | B7 |
| F18 | Weekday of any planned (re)shipment | Frozen replacements leave on Monday so they do not sit in carrier warehouses over the weekend (f0089, f0258). | B11 |
| F19 | What we actually paid for the label (internal) | Used for the owner's cost-based decisions (f0291) and once, at his request, in the buyer text (f0450). | B3, B9 |

Missing from the hub's mandatory set M1–M8 today: F7 as two separate values (level paid for vs service bought), the F8 badges, F12 in detail (photo content, "Received by"), F13, F15, F18. See section F.

---

## B. Decision tree by situation (ordered by frequency)

### B0. Two situations governed by standing rules, not by the history

The history has no buyer-facing case of either, so the standing rules decide alone.

- **Tracking shows only "label created", no carrier scan.** Our fault. Apologise for the delay and promise shipment within 1–2 business days. Never cite Buy Shipping, never send to A-to-z. The nearest history case is f0075–0085 (label 25 Mar, pickup 30 Mar), where the owner accepted that the late handover was ours.
- **Official cancellation request arrived before the label was bought, and we shipped anyway.** Refusing a refund is forbidden; the owner decides the refund. The history has two cases that would fall under this rule and were handled the other way before the rule existed (f0409, f0462–0465). See D7.

### B1. Delivered per carrier, buyer says not received — 29 cases

Frames: f0015–0026, f0038–0040, f0050–0052, f0070–0075, f0198–0207, f0208–0220, f0291, f0293–0294, f0299–0302, f0310–0316, f0320–0321, f0338–0341, f0356–0357, f0390, f0397–0406, f0410–0411, f0416–0417, f0420–0422, f0440, f0447–0448, f0467–0468; plus f0011–0014 (parcel destroyed after delivery).

**Facts that select it:** F10–F13 show "Delivered"; the buyer says it is not there, or asks for a refund or a reship.

**Decision:** reply only. No refund, no replacement, at any contact. **OWNER RULE**

> «Почему мы должны делать возврат или замену, если мы отправили этот товар и его доставили? Ну, мы все свои обязательства выполнили. Зачем мы будем опять еще раз отправлять? Перевозчик подтвердил, что товар был доставлен вовремя по нужному адресу.» (f0400)
> Why refund or replace if we shipped it and it was delivered? We met all our obligations. The carrier confirmed on-time delivery to the right address.

> «…чтобы она посмотрела его где-то рядом с собой. Ну, либо обратилась, если он был потерян в Amazon A2Z гарантию.» (f0397)
> Let her look around; if it is lost, she goes to Amazon's A-to-z guarantee.

> «Какой полный возврат? Мы-то тут при чём? Пускай, не знаю, клайм делает, A2Z… мы выполнили свою часть работы» (f0012)
> What full refund? Why is this on us? Let them file an A-to-z claim; we did our part.

**Who bears the cost:** nobody on our side. Amazon decides under A-to-z.

**Reply by sub-case**

| Sub-case | Reply | Support |
|---|---|---|
| First contact, clear proof (photo at door, scan wording) | Carrier, date, time, place, scan wording, photo. A check list fitted to the address type. Then, in the same message: if still not found, contact Amazon Customer Service and request an A-to-z Guarantee review. | ESTABLISHED: f0390, f0411, f0416, f0420, f0448 (Jul–Sep). Owner asked for the A-to-z sentence himself at f0320. |
| First contact, ambiguous photo (no door visible, several boxes, wooded area) | One question only: do you recognise this place as your property? No "check by your door", no A-to-z yet. | WEAK: f0422, f0468 |
| Parcel is at a post office, PO box, locker or a UPS Access Point | Explain the hand-off; point to the mailbox key or notice, the local post office or UPS. | ESTABLISHED: f0025, f0030, f0073, f0291, f0295, f0332. **CONFLICT** with the hub's ban on sending buyers to the carrier (E9). |
| Tracking shows a different city | Explain that it is a sorting hub; the final scan matches the order's ZIP. If the final scan really differs, ask the buyer to confirm the ZIP and address first. | WEAK: f0071, f0206 |
| Business or institution, named receiver | Give the receiver name and the scan wording; ask to check receiving, mailroom, front desk. If already checked: A-to-z. | ESTABLISHED: f0038, f0299, f0315, f0321, f0440 |
| Second and later contacts | Short and firm. Add that the shipping service was bought through Amazon Buy Shipping. State that we cannot issue a replacement or refund for a parcel confirmed delivered. A-to-z. Do not repeat the check list. | **OWNER RULE** f0400, f0404; ESTABLISHED: f0210, f0338, f0400–0406 |
| Amazon CS relays "customer wants a replacement" | Same answer, to the buyer. The relay is not an obligation. | OWNER (f0400) |
| Lost or damaged after delivery (animals, sun, theft) | Same branch: not ours. | OWNER RULE f0012; f0346–0352 |

**Verbatim, first contact (f0390):**

> Hello,
> Thank you for contacting us.
> We reviewed the shipment and confirmed that UPS marked the package as delivered on July 15 at 3:10 PM. The carrier also provided a delivery photo confirming the package was delivered to the destination.
> Since the carrier confirms successful delivery, we kindly ask that you please:
> * check around your property and usual delivery locations,
> * ask other household members if someone accepted the package,
> * check with nearby neighbors in case it was placed there by mistake.
> If you are still unable to locate the package after checking these places, please contact Amazon Customer Service and request an A-to-z Guarantee review. Amazon can investigate the carrier's delivery records and assist with the appropriate resolution.
> Thank you for your understanding.
> Best regards,
> Customer Support Team

**Verbatim, repeat contact, after the owner's «Надо еще добавить, что мы покупали сервис доставки именно у Amazon» (f0404):**

> Hello {Name},
> Thank you for your message.
> We completely understand your frustration, and we're sorry this situation has been inconvenient.
> We have carefully reviewed your order again. According to the carrier's official tracking records, the package was successfully delivered to the shipping address provided with your order.
> We also want to mention that the shipping service for this order was purchased directly through Amazon Buy Shipping. We fulfilled our responsibilities by preparing your order, shipping it on time, and using the shipping service provided by Amazon.
> Unfortunately, because the carrier has confirmed delivery, we are unable to issue a replacement or refund from our side for a package that has been marked as delivered.
> If Amazon Customer Service has directed you back to us, we kindly ask that you contact them once more and request an A-to-z Guarantee review, explaining that the carrier shows the package as delivered but you did not receive it or receive a delivery notification. Since the shipping service was purchased through Amazon, Amazon is able to review the carrier records and determine the appropriate resolution.
> We truly wish we could do more directly, but once a shipment has been confirmed as delivered by the carrier, Amazon is the appropriate team to investigate a potential delivery issue.
> Thank you for your understanding.
> Best regards,
> Customer Support Team

**Never in the text:** "possibly lost", "we will refund", "we delivered to the wrong city", any doubt about the buyer's honesty, the owner's sarcasm (ChatGPT refused «раз она не может найти письмо…», f0405).

**Owner decides, not the hub:** the buyer answers that the photo is not their property, or the receiver/location plainly does not fit the address. The history is silent on the next step in the first case and contradictory in the second: a full refund in March (f0050–0051), A-to-z in September (f0440). See E2.

**Open:** a reply sent while we were late answering ("Over SLA", f0015–0020) has no visible outcome.

### B2. Arrived thawed, warm or spoiled, delivered on time — 24 cases

Frames: f0048–0050, f0075–0085, f0094–0096, f0220–0228, f0251–0259, f0262–0270, f0286–0290, f0300–0301, f0318–0328, f0346–0352, f0361–0362, f0373–0380, f0391–0393, f0401–0403, f0407–0410, f0417–0419, f0431–0436, f0446–0447, f0458–0460, f0472–0475.

**Facts that select it:** delivered inside the Amazon window and inside the bought service's transit time (F9, F11); the buyer reports thawed / warm / mold / smell / "not cold".

**Decision:** reply only: facts, then a request for evidence. No refund and no replacement in the first reply. **OWNER RULE**

> «Тут посылка была доставлена менее чем 48 часов. Учитывая этот кейс, я бы не признавал, что товар испортился.» (f0375)
> Delivered in under 48 hours. I would not concede that the product spoiled.

> «Я не хочу просто так сразу делать рефанд. Надо разобраться в ситуации. Я не верю, что товар испортился; надо больше узнать у человека, что случилось с этим товаром, и может ли он прислать фотографии.» (f0253)
> No instant refund. Find out what happened and whether they can send photos.

> «Единственная причина, если только посылка была повреждена критически, но если она повреждена, тогда надо спрашивать фотографии, и тогда эта ответственность перейдет именно на перевозчика.» (f0458–0459)
> The only explanation is critical damage to the parcel. Then ask for photos, and responsibility passes to the carrier.

ChatGPT proposed an immediate full refund at f0222, f0251 and f0262, and in its March SOP (f0001–0006). The owner rejected it each time (f0224, f0253, f0264). He also rejected a drafted replacement for a delivery under 48 hours (f0290).

**Reply skeleton (stable from mid-August):**
1. Thanks and one sympathy line.
2. Facts: service, pickup date/time, delivery date/time, "approximately N hours", inside the window.
3. The packaging actually used for this item (F15).
4. "If it truly arrived warm, the insulated packaging may have been damaged in transit" and a request for photos of the outer box, the insulation, the gel packs and the product.
5. "Please do not consume the product if…" when the buyer reports warmth or odour.
6. "Once we review the photos we will determine the appropriate next step."

**Verbatim (f0432):**

> Hello {Name},
> We're very sorry to hear that the food arrived spoiled. We reviewed the shipment and confirmed that it was shipped frozen in insulated packaging with frozen gel ice packs using FedEx 2Day service. FedEx picked up the package on August 25 at approximately 5:48 PM and delivered it on August 27 at approximately 1:45 PM, so the total transit time was approximately 44 hours.
> Because the shipment arrived within the intended transit period, we would like to determine whether the insulated packaging may have been damaged or compromised during transportation. Could you please send us a few photos of the outer shipping box, the insulated container, the ice packs, and the product as received?
> Please do not consume the product if you believe it arrived spoiled. Once we review the photos, we will determine the appropriate next step as quickly as possible.
> Thank you,
> Customer Support Team

**Variants**

| Variant | Reply | Support |
|---|---|---|
| Chilled (not frozen) product, gel packs soft | "Shipped chilled, not frozen… thawed gel packs by themselves do not indicate that the product was outside the required temperature range." Photos only if the box was damaged. | OWNER RULE f0458; f0361, f0083 |
| "Arrived fully frozen, it usually does not" | Not a defect; ask what was actually wrong beyond being frozen. | WEAK: f0472–0475 (one buyer, two rounds) |
| Worried, nothing proven ("ice partly melted, is it OK?") | Explain the packaging and the transit window. No verdict on edibility. | ESTABLISHED: f0268, f0318, f0361 |
| Parcel left in the sun / delivery instructions ignored | Placement is the carrier's act; Amazon Customer Service reviews it. Three rounds, same answer. | WEAK: f0346–0352 |
| Amazon CS relays "spoiled, wants refund" | Same skeleton, addressed to the buyer. | f0407 |
| Vague "watery / leaked" | One clarifying question instead of photos: was the product warm, or is it moisture inside the packaging? The owner: «Так а зачем фотографии?» (f0325) | WEAK: f0323–0328 |
| Transit 48–84 h but inside the promised window | Same skeleton with "within the promised delivery window" in place of the hour count. | WEAK: f0318 (66–74 h), f0401–0403 (about 84 h, chilled) |

**Follow-up if the buyer writes again**

| What comes back | Decision | Support |
|---|---|---|
| Photos show a cracked or crushed cooler, a soaked box | Carrier damage: go to B8. | OWNER (f0392, f0458–0459) |
| No photos possible, product discarded | "We are unable to verify the reported condition… please contact Amazon Customer Service regarding the order." A-to-z is deliberately not named, because the carrier performed. | WEAK: f0447 |
| Buyer simply repeats the claim | Hold the position, shorter each time. | ESTABLISHED: f0346–0352, f0431–0447, f0472–0475 |
| Photos that show real spoilage with an intact box | **Unresolved.** April–May: a free replacement, owner-decided (f0258, f0264–0267, f0286–0288). July: a replacement with extra ice on the second contact (f0379–0380). After mid-August: none offered. See E3. | CONFLICT |

**Who bears the cost:** nobody, unless the owner chooses a goodwill replacement. Every replacement and every refund in this branch was the owner's own decision (f0036, f0258, f0267, f0323, f0380). The hub must not propose one by default.

**When the owner chose a replacement, he allowed no alternative in the text:**

> «Не надо предлагать другого варианта… Просто напиши замену товара и попроси, чтобы подтвердили адрес доставки. Не надо никаких альтернативных решений.» (f0267)
> Offer no other option. Write "replacement" and ask them to confirm the address. No alternatives.

**Never in the text:** "physically impossible", "could not spoil", "you are wrong", "prove it", any accusation of lying, "it is safe to eat", "you can consume it", a guarantee that it stayed frozen, an invented number of gel packs. The owner used all of these in dictation (f0224, f0377, f0392, f0402, f0409, f0431, f0461); ChatGPT kept them out and the owner accepted the drafts. One reply broke the rule at the owner's insistence: "the product should still be safe for consumption" (f0300–0301, raw ground beef). It conflicts with the standing rule that food safety is not argued and was not repeated after May. See C4.

### B3. Carrier late: delivered after the deadline, or visibly delayed — 15 cases

Frames: f0040–0043, f0052–0055, f0092–0094, f0097–0102, f0112–0116, f0279–0280, f0291–0293, f0343–0346, f0352–0358, f0367–0370, f0401, f0412–0415, f0427–0431, f0436–0438, f0439, f0443, f0453, f0455–0456.

**Facts that select it:** label through Buy Shipping/Veeqo (F8); first carrier scan on or before Ship by (F9); the carrier delivered after the deadline or records its own exception (F10, F11).

**Decision:** reply only. No refund, no replacement. Politely send the buyer to Amazon Customer Service for an A-to-z Guarantee review. **OWNER RULE**, stated four times between April and September:

> «…в каждом ордере есть дата-дедлайн, который Amazon обозначает как Deliver it by… если мы покупаем этикетку у Amazon через Buy Shipping, либо через его партнёра Vico, и сервис, который мы купили… привёз позже, чем дата Deliver it by… то тогда Amazon должен компенсировать расходы по улаживанию этого кейса. Вот этот момент надо обязательно учесть.» (f0175)
> Every order has a deadline Amazon calls "Deliver by". If we bought the label through Buy Shipping or Veeqo and the service delivered later than that date, Amazon must cover the cost of settling the case.

> «Если перевозчик привёз позже, чем дата delivered by… то за это платит Amazon, и в таком случае надо направить клиента вежливо на гарантию от Amazon от А до Я.» (f0184)
> If the carrier delivered later than the Deliver-by date, Amazon pays, and we politely direct the buyer to Amazon's A-to-z guarantee.

> «Я не буду ему делать возврат. Пускай обращается в A2Z гарантию.» (f0344)
> I will not refund him. Let him use the A-to-z guarantee.

> «…мы отправили 24 как и надо было отправить по условиям но [перевозчик] должен был доставить до 27 он доставил через семь дней и мы покупали сервис у amazon а значит я считаю что это ответственность amazon» (f0429–0430)
> We shipped on the 24th as required; the carrier should have delivered by the 27th and took seven days; we bought the service from Amazon, so it is Amazon's responsibility. (This overrode ChatGPT's proposed full refund.)

**Tone is part of the rule. OWNER RULE:**

> «я бы правда хотел ему помочь, но это реально будет наш убыток, поэтому надо как-то вежливо ему очень объяснить… сделайте клейм на A2Z… гораздо быстрее решиться… чтобы он не расстраивался… чтобы мы вместе это уладили» (f0370)
> I would like to help, but it would be our loss. Explain very politely: file the A-to-z claim, it resolves faster; he should not be upset; we settle it together.

**Reply skeleton:** sympathy → shipped on time with {service} bought through Amazon Buy Shipping → the carrier delivered on {date}, after the scheduled {date}; outside our control → for perishables "please do not consume the product if it arrived warm or thawed" → contact Amazon Customer Service and request an A-to-z Guarantee review; "Amazon can review the carrier tracking and determine the appropriate resolution" → apology for the inconvenience.

**Verbatim (f0430–0431, after the owner's override):**

> Hello {Name},
> We're very sorry that your frozen order arrived in this condition. We reviewed the shipment in detail and confirmed that the order was shipped on time using a Claims Protected shipping service purchased through Amazon Buy Shipping.
> The expected delivery date was August 26-27. However, according to the carrier tracking, FedEx did not deliver the package until August 31. This significant carrier delay was outside of our control and caused the frozen shipment to remain in transit far beyond its intended delivery time.
> Because the shipping service was purchased through Amazon and the order was shipped on time, please contact Amazon Customer Service regarding the carrier delay and request an A-to-z Guarantee review for the order. Amazon can review the carrier tracking and determine the appropriate reimbursement for this delivery-related issue.
> Please do not consume the product if it arrived warm or thawed.
> We sincerely apologize for the inconvenience caused by the carrier delay.
> Best regards,
> Customer Support Team

**Verbatim, warm version the owner asked for (f0370):**

> Hello,
> Thank you for your reply. We completely understand your frustration, and we truly wish this delivery had gone as expected.
> We shipped your order on time using the expedited FedEx 2Day service purchased through Amazon Buy Shipping. Unfortunately, the carrier was unable to complete the delivery within the purchased service timeframe, which was outside of our control.
> We absolutely want you to receive the appropriate resolution. The fastest way to resolve this is to submit an Amazon A-to-z Guarantee claim directly through your Amazon order. Since the shipping service was purchased through Amazon and the delivery delay was caused by the carrier, Amazon can review the shipment details and typically resolve these situations much faster than if we first dispute the shipment with the carrier ourselves.
> We sincerely apologize for the inconvenience. We truly appreciate your patience and understanding, and we hope Amazon will resolve this for you as quickly as possible.
> Best regards,
> Customer Support Team

**Variants**

| Variant | Reply | Support |
|---|---|---|
| Still in transit, Amazon window still open | Latest scan, window end, "contact us again if not delivered by the end of the window". No A-to-z yet. | WEAK: f0439 |
| Late, buyer "no longer needs it", wants to return it | No return: perishable food is not eligible for return. A-to-z for compensation. Owner: «Нет, какой нахрен возврат?… продукты питания не подлежат возврату» (f0355) | OWNER RULE f0355 |
| Buyer paid for Next Day, we bought Next Day, carrier is late | State that we bought the paid service and handed it over on time. Ask for the condition on arrival. | WEAK: f0448–0451. The owner asked to state both amounts; see E-notes in C4. |
| Third request, "Amazon says you were not contacted" | Say we replied through Buyer-Seller Messaging; same route again. | WEAK: f0455–0456 |
| Buyer then adds "not as described" and a legal threat | Do not answer the threat or admit anything; note the concerns "for our internal review"; same route; stop. | WEAK: f0438 |
| Returned to sender after a failed attempt; Amazon CS asks us to refund | Reply to Amazon: we met our obligations; please review under A-to-z. Owner: «В чем наша тут вина?» (f0366) | WEAK: f0365–0367, one case |

**Who bears the cost:** Amazon, in the owner's view. ChatGPT's caveats were not contested but are unverified: a seller who refunds first is not reimbursed (f0430); Claims Protection most clearly covers a parcel that did not arrive, not condition (f0430, f0469); Amazon may still debit the seller. Internal action for the card: keep the evidence (order page with the badge, the promised date, the tracking).

**Never in the text:** a promise that Amazon will pay; "this is Amazon's responsibility" as a flat statement; "we refuse a refund"; "let them sort it out"; emotion about the carrier; SAFE-T (standing rule; it also failed in practice: «я уже в который раз пробую сделать этот safety climb, но у меня не получается», f0115).

**Owner decides:** nothing in the standard case. The trigger itself is unsettled; see E1.

### B4. Where is my order: in transit, not yet shipped, carrier process — 14 cases

Frames: f0027–0031, f0119–0142, f0228–0231, f0286, f0294–0295, f0304–0305, f0329–0332, f0372–0373, f0380–0383, f0393–0394, f0396–0397, f0399, f0448–0451.

**Decision:** reply only, with facts. No money.

**OWNER RULE for the worried buyer inside the window:**

> «…скажи, что мы действуем не просто в рамках тех, которые были оговорены в заказе, но мы даже действуем на опережение. И согласно данным… вы заказали 19 июля, мы должны отгрузить 20 июля, и доставка должна быть до 27 июля. Мы покупаем ускоренную доставку, чтобы доставить товар максимально быстро, и поэтому он к вам приедет уже завтра… И в таких случаях всегда надо вот именно так писать.» (f0393–0394)
> Say we do not just meet the order's terms, we act ahead of them: order date, ship-by, deliver-by, and that we bought expedited shipping so it arrives sooner. Always write it this way in such cases.

**Verbatim (f0394):**

> Hello,
> Thank you for your message.
> We completely understand your concern and wanted to reassure you that your order is already on its way.
> According to your order details, the order was placed on July 19. The estimated delivery window provided at checkout is by July 27.
> Although we are only required to ship the order by the scheduled ship date, we always try to get frozen and refrigerated products to our customers as quickly as possible. For this reason, we purchased an expedited shipping service at our own expense.
> According to the latest carrier tracking information, your package is currently in transit and is scheduled for delivery tomorrow, July 22.
> We appreciate your patience and are confident your order should arrive much sooner than the original delivery window.
> Best regards,
> Customer Support Team

| Sub-case | Reply | Support |
|---|---|---|
| "Did not arrive" while the order is still Unshipped inside Ship by | We ship on {day}; it will arrive about {date}, well before the window ends. Do not cancel. Owner: «А с чего ты взял, что мы отменили его заказ?… 14 это дата до которой надо отгрузить» (f0381–0382) | OWNER RULE; the ship day comes from the owner |
| Buyer in a hurry before shipment | The owner upgraded to FedEx 2Day at our cost and said so (f0396, f0399). Costs money: his decision. | WEAK, owner-decided |
| Attempted delivery, notice left, held at the post office, Access Point | Explain the carrier's process and where to collect. "We did not request this change" for an Access Point redirect. | ESTABLISHED: f0030, f0230, f0295, f0332 |
| "Delivered to the wrong address" while tracking shows in transit | State the facts: shipped to the address on the order, not yet delivered, due {date}. Owner: «Мы отправили на верный адрес.» (f0330) | WEAK |
| Buyer paid Next Day, we shipped a slower service | "Shipped promptly using the fastest available shipping option"; in transit; due {date}. Never mention that the rate was not offered. | WEAK: f0139, ChatGPT's wording, owner gave the facts |
| Buyer reports it arrived fine, or was found | Two-line warm close. | f0305, f0373 |

**Never in the text:** an apology for a delay that does not exist (f0028); a cancellation suggestion for a shipped order (f0121, f0137; standing rule); "refuse the delivery" (used once in April at f0230; banned by the standing rule).

### B5. Wrong item — 9 cases

Frames: f0007–0010, f0020–0022, f0102–0109, f0231–0235, f0295–0298, f0362–0363, f0451–0455, f0464.

**Step 1, when we are not sure:** ask for photos of the item, the package fronts and labels, and everything received together. **OWNER RULE**

> «Пусть она пришлет фотографию, чтобы понять, тот товар не тот товар» (f0102)
> «100% отправляли именно этот товар, который она заказывала. Может быть запросить фото.» (f0452)

**Step 2, when the error is ours:** we fix it ourselves. Never send it to Amazon. **OWNER RULE**

> «Блин, почему ты решил, что если отправлен не тот товар, то надо обращаться в службу поддержки Amazon? Ну, в данном случае это же получается наша ошибка. Мы отправили не тот товар, и тут получается, мы должны либо предложить замену, либо сделать возврат.» (f0362–0363)
> Why send a wrong item to Amazon support? It is our mistake. We must offer a replacement or refund.

**What was offered, in time order**

| Date | Frames | Outcome | Decided by |
|---|---|---|---|
| Mar | f0008, f0021 | Replacement, address confirmation | Owner, over ChatGPT's refund |
| Apr | f0108 | Full refund already issued | Owner |
| Apr | f0232–0235 | Partial refund to keep a similar item | Owner |
| May | f0295–0296 | Full refund: buns would not survive a reship | Owner |
| May | f0296–0298 | Thanks and "we will prevent this"; resolution not visible | Owner |
| Jul | f0362–0363 | Full refund, no return | Owner («возврат») |
| Sep | f0454 | Free expedited replacement; "not eligible for a standard return" | Owner |
| Sep | f0455 | Refund only against return of the goods, as an exception | Owner («Хочу какую-то справедливость навести») |
| Oct | f0464 | No return shipping paid; replacement offer stands | Owner |

**Current practice (September–October):** replacement first, expedited, address confirmed; money only if the buyer declines. For a product that cannot survive another trip (bakery), refund. This matches the hub's "replacement first".

**Verbatim photo request (f0452):**

> Hello {Name},
> Thank you for your message. We're sorry for the confusion. We have reviewed the order and our fulfillment records, and the item shipped was the Whole Wheat, Reduced Sugar version that was ordered.
> Since you mentioned that you received a different product, could you please send us clear photos of the items you received, including the front of the packages where the product variety is visible? If possible, please also include a photo showing all of the items received together.
> Once we receive the photos, we will review them and determine the appropriate next step.
> Thank you,
> Customer Support Team

**CONFLICTS:** the confirmed-error replies admit fault in words ("we apologize again for the fulfillment error", f0454; "we sincerely apologize for the mistake", f0363). The standing rule of 20 Oct forbids that; see E5. The return-for-refund exception (f0455) conflicts with "frozen food is never asked back"; see E10.

**Owner decides:** every refund here; whether a product can be reshipped.

### B6. Missing items, quantity, pack configuration — 8 cases

Frames: f0043–0045, f0272–0273, f0302–0310, f0387–0388, f0460–0462, f0463, f0465–0467, f0473–0474.

| Sub-case | Decision | Support |
|---|---|---|
| 1 × 2 lb shipped for 2 × 1 lb ordered | Explain: same total, only the package size differs. No money. Owner: «Тут, как обычно, мы отправили одну упаковку на 2 паунда» (f0473) | ESTABLISHED: f0387, f0463, f0473 |
| Buyer misread the pack count | State the configuration with the arithmetic (3 packs × 2 = 6). Owner: «Мы ему так и отправили 6 сэндвичей. Он видимо неправильно прочитал.» (f0466) | WEAK: f0466, f0272 |
| Claim we doubt ("only 2 of 6", "box was empty") | State that the item is packed as a complete unit; ask for photos of everything received, the outer box and inner packaging. No refund yet. | ESTABLISHED: f0044, f0302–0310, f0466 |
| Buyer's own count shows a small real shortage | Fix it in the buyer's own numbers and offer to send the missing units. | WEAK: f0461 |
| Mixed claim (shortage plus crushed items) | Split: replace the shortage; crushed items go to B8. | WEAK: f0461 |

**Verbatim (f0474):**

> Hello {Name},
> Thank you for your message. We apologize for any confusion regarding the packaging.
> Your order was for two 1 lb packages of Freshpet dog food, totaling 2 lbs. Instead, we shipped one 2 lb package of the same product, so the total quantity of food received is exactly what you ordered.
> The only difference is the packaging size, not the amount of product.
> Thank you for your understanding.
> Best regards,
> Customer Support Team

**Never in the text:** "you misunderstood", "you ordered wrong", "ask your household", "we never sent two" (the owner's wording at f0306; ChatGPT softened it and he did not object).

**Superseded:** a 50% goodwill refund for quantity confusion (f0272, April). Not repeated; the standing rule now bars partial refunds without our fault.

### B7. Cancellation requests — 7 cases, plus 3 inside other cases

Frames: f0031–0037, f0119–0142, f0228–0231, f0316–0318, f0333, f0357, f0441–0442, f0444, f0462–0465, f0470–0471.

| Sub-case | Decision | Support |
|---|---|---|
| Not shipped, buyer asks in a message | Do not cancel ourselves. Ask for an official cancellation request through the Amazon account; we approve it at once. | **OWNER RULE** f0470–0471 |
| Shipped, in transit | Cannot be cancelled. No refund. Food is non-returnable; no "return it after delivery". | **OWNER RULE** f0317, f0441–0442 |
| Already delivered | Cannot be cancelled; state the delivery facts. No return offer. | WEAK: f0444 |
| Shipped, plus "refund half the shipping" | No partial refund: the service was rendered. | WEAK: f0462 |
| We already cancelled and refunded | Two-line confirmation. | f0333 |
| Amazon's system cancelled it | Say so; do not invent a reason; invite a new order. | f0357 |
| Official request arrived before the label | Standing rule (B0). | Not in the history |

> «Если я сам сделаю отмену, то это повлияет на мою статистику, чтобы она сделала запрос на отмену официальный, а его не было.» (f0470–0471)
> If I cancel it myself it hurts my metrics. The buyer should file an official cancellation request, and there was none.

> «Ты помнишь, что согласно политике Amazon продукты питания невозможно вернуть? Ну это невозвращаемые товары.» (f0441–0442)
> Remember that under Amazon policy food cannot be returned.

**Verbatim, not shipped (f0470–0471):**

> Hello {Name},
> We understand, and we can cancel the order for you since it has not yet shipped.
> Please submit an official cancellation request for this order through your Amazon account. Once we receive the cancellation request through Amazon, we will promptly approve it and cancel the order.
> Thank you for your understanding.
> Best regards,
> Customer Support Team

**Verbatim, shipped (f0442):**

> Hello {Name},
> Thank you for your message. Unfortunately, your order has already been shipped and is currently in transit, so we are no longer able to cancel it.
> Please note that food products are non-returnable for food safety reasons. If there is any issue with the order after delivery, please contact us and we will be happy to assist you with the appropriate resolution.
> We apologize for the inconvenience and appreciate your understanding.
> Best regards,
> Customer Support Team

**Never in the text:** "you may refuse the delivery or request a return" (f0230, April; banned), "we have cancelled your order" unless the owner did it (f0381), the fact that we missed an earlier cancel attempt (f0409).

**Open:** a cancel message sent before the label, never filed officially, and we ship. See E8.

### B8. Physical damage in transit, delivered on time — 6 cases

Frames: f0273, f0363–0365, f0424–0425, f0433–0434, f0457, f0468–0470; also f0412–0415 (damage plus delay) and the crushed part of f0460–0462.

**Step 1, damage only claimed:** ask what exactly was damaged and for photos of the items, the outer box and the insulation; "please do not discard the packaging". ESTABLISHED: f0273, f0433, f0457.

**Step 2, the buyer has described or shown transit damage (cracked cooler, soaked box, crushed items):** apologise, state on-time dispatch and Buy Shipping, send to Amazon for an A-to-z review with the photos. **OWNER RULE**

> «…если посылка была разбита, тогда надо клаймать в Amazon, потому что мы покупали доставку у Amazon, и по гарантии от A до Я должны компенсировать тогда клиенту… Но клиент должен подтвердить, что посылка была разбита» (f0392)
> If the parcel was broken, claim through Amazon: we bought the delivery from Amazon and A-to-z should compensate the buyer. But the buyer must prove the parcel was broken.

> «Мы отправляли целый кулер, естественно… Это скорее всего разбил перевозчик… Поэтому я считаю это ответственность Amazon через A2Z гарантию. Как ты считаешь?» (f0468)
> We shipped an intact cooler. The carrier probably broke it, so I think it is Amazon's responsibility through A-to-z. What do you think?

Applied at f0413–0415, f0425, f0461.

**Verbatim (f0425):**

> Hello {Name},
> Thank you for explaining what happened, and we're very sorry your order arrived in this condition.
> We reviewed the shipment and confirmed that it was dispatched on time and delivered within the scheduled delivery window. Based on your description that the shipping package was damaged and the contents were soaked, it appears the insulated packaging may have been compromised during transit.
> Since the shipping service for this order was purchased through Amazon Buy Shipping, please contact Amazon Customer Service and request assistance under the A-to-Z Guarantee for a shipment damaged in transit. If possible, please keep and photograph the damaged outer box, insulated packaging, and the condition of the products, as these photos may help Amazon review the carrier damage.
> For food safety, if the meals arrived fully thawed and you are unsure how long they were above a safe temperature, please do not consume them.
> We sincerely apologize for the inconvenience and appreciate your help documenting the damage.
> Best regards,
> Customer Support Team

**CONFLICT, the latest frames:** in mid-October ChatGPT answered the owner's f0468 question with a different line: A-to-z is buyer protection, not our insurance against carrier damage; get photos, then replacement or compensation from us and a separate UPS claim (f0469). The owner's reaction is not visible and the reply text is collapsed. See E2.

**Packaging complaint, no damage** (individual packs without the retail carton): explain that the individual packs are the manufacturer's packaging and the outer carton is removed to fit more gel packs; ask how many packs were actually open. WEAK: f0363–0365; it came back as "not as described" at f0438.

### B9. Price and shipping-cost complaints — 6 cases

Frames: f0275, f0278–0279, f0316–0320, f0333–0335, f0423.

**Decision:** explain; no money. **OWNER RULE**

> «Потому что мы используем дорогущий шиппинг, чтобы ему в течение 48 или 72 часов доставляли. И используем специальную упаковку, чтобы сохранять температуру отрицательную.» (f0278)
> «клиент сам выбрал доставку Next Day, отдельную, платную. Изучи внимательно скриншоты. Поэтому ему пришлось заплатить эту сумму.» (f0275)

**Verbatim (f0423):**

> Hello {Name},
> Thank you for your question. This listing includes 3 large 56 oz packages of Tyson Grilled Sweet Teriyaki Chicken Fillets, for a total of 10.5 lbs of product.
> Since this is a frozen item, the price also reflects the insulated packaging, frozen gel packs, and expedited shipping required to keep the product cold during transit.
> We hope this helps clarify the price.
> Best regards,
> Customer Support Team

**Never in the text:** our costs or margin, "we earn almost nothing" (ChatGPT, accepted, f0316, f0320), the war reference the owner dictated (f0278, dropped).

**Superseded:** a $16 partial refund on upgraded shipping that was late, computed as paid minus spent (f0291, May; counted under B3). One case; barred by the later standing rule.

### B10. Product and pre-sale questions — 5 cases

Frames: f0259–0261, f0270–0271, f0280–0283, f0311–0312, f0313–0314.

| Sub-case | Reply | Support |
|---|---|---|
| "Do you have X?" | Links to our own listings (owner, f0260). | WEAK. Links are banned by the hub's content filter; see F. |
| Nutrition fact | Look it up from manufacturer data (owner, f0270). | WEAK |
| Count of pieces per box | Only what the listing and label state; never infer. Owner: «А как ты понял, что там шесть креветок в каждой пачке?» (f0281) | OWNER RULE (never invent) |
| Ingredient or allergen | Never yes/no without the label; refer to the packaging or the manufacturer. | WEAK: f0311–0312 |
| Item unavailable | Offer a substitute openly, with the quantity, and say the recipe may differ (owner, f0313–0314). Owner decides. | WEAK |

**Verbatim (f0311–0312):**

> Hello,
> Thank you for your question. Based on the product information currently available to us, we're unable to confirm whether this product contains onions.
> We recommend checking the ingredient list on the product packaging upon receipt or contacting the manufacturer directly for the most accurate and up-to-date ingredient information.
> Please let us know if there is anything else we can help with.
> Best regards,
> Customer Support Team

### B11. Replacement logistics — 4 cases, plus the replacement step of many others

Frames: f0020–0022, f0089–0092, f0258–0259, f0274, f0277, f0279–0280, f0284–0285, f0288–0289, f0379–0380.

All **OWNER RULES**, consistent from March to July:

1. **Confirm the address first.** «…Amazon после отправки заказа закрывает их адрес, и мы его не видим.» (f0020; also f0008, f0112, f0267, f0277, f0337, f0341, f0380)
2. **Ship frozen replacements on Monday.** «…отправлять мы будем в понедельник, чтобы эта посылка не задержалась в выходные на складах перевозчика.» (f0089; f0258)
3. **Expedited service, at our cost, and say so.** «Мы купили ускоренную доставку.» (f0280; f0101, f0284, f0285)
4. **Put the tracking number in the message as soon as the label exists.** (f0090)
5. **Small items: same packaging plus more ice.** (f0379–0380)

**Verbatim (f0259):**

> Hello {Name},
> Thank you again for your patience — we truly appreciate it.
> We've prepared a replacement shipment for you at no additional cost and scheduled it to ship out on Monday using expedited delivery, so it does not sit over the weekend at any carrier facilities.
> Your new tracking number is: {tracking} (FedEx)
> The package is being sent with fast transit (approximately 1-2 days), and you can expect delivery around Wednesday.
> We've taken extra care with packaging and timing to ensure the product arrives in proper condition.
> Please keep an eye on the tracking, and don't hesitate to reach out if you need anything at all — we're here to help.
> Best regards,
> Customer Support Team

If the replacement is then reported "not received", it goes to B1 (f0288–0289).

Note for the hub: the Monday rule and the standing "shipment within 1–2 business days" promise for label-only cases cannot both hold for a frozen order when the reply is written on Wednesday to Friday. See F.

### B12. Dates, expiry, illness, non-temperature quality — 4 cases

Frames: f0342, f0349–0350, f0395, f0411–0412.

| Sub-case | Decision | Support |
|---|---|---|
| "Out of date" or illness with a checkable claim | Do not argue about the illness. Ask for a photo of the printed date. No money yet. | WEAK: f0411–0412 |
| Individual packs carry no visible best-by date | Full refund, no return. Owner: «Если для него это принципиально, то мы ему просто сделаем возврат.» The line "he may eat it" was removed. | WEAK, owner-decided: f0395 |
| Short but valid best-by date | Shipped within shelf life; no money. | WEAK: f0342 |
| Cheap shelf-stable item "stale", Amazon CS asks to consider a refund | Full refund, no return. ChatGPT's proposal; the owner's decision is not visible. | WEAK: f0349–0350 |

Illness is on the hub's stop-list; the history gives one case and no reason to change that.

### B13. Feedback — 3 cases, plus 4 asks inside other cases

Frames: f0280, f0328–0329, f0383–0389, f0397, f0399, f0406, f0415–0416.

**The owner asked for a feedback request six times** (f0280, f0328, f0397, f0399, f0406, f0415), always after a good ending or a favour:

> «Надеемся, что им понравится наш сервис, и они поделятся своим положительным опытом о нас.» (f0280)
> «…если они захотят поделиться своим опытом на Амазоне, оставить фидбэк, то это помогло бы нам и нашим будущим клиентам» (f0328)
> «Давай попросим ревью.» (f0406)
> «Это новый кейс, может быть попросим у них отзыв? Что ты думаешь?» (f0415)

ChatGPT's limits, accepted: never "positive" or "5 stars", no incentive, no pressure; prefer Seller Central's "Request a Review" button (f0416).

**Verbatim (f0406):**

> Hello {Name},
> You're very welcome, and thank you for your understanding.
> We're glad we were able to resolve this for you. If you have a moment, we would greatly appreciate your feedback about your experience with our customer service.
> Thank you again for your business!
> Best regards,
> Customer Support Team

**Negative seller feedback that misstates how we shipped** (f0383–0389): a public reply; a Seller Support removal request arguing that the statement is factually inaccurate about fulfilment; a neutral message to the buyer asking what happened, with no request to change the feedback and no offer. One case, outcome unknown.

**CONFLICT:** the hub blocks any mention of reviews or feedback. See E7.

### B14. Our packing error (shipped without thermal packaging) — 2 cases

Frames: f0335–0337, f0341–0342. **OWNER RULE**, dictated both times:

> «…сотрудник ошибочно отправил этот заказ в таком виде приносим свои извинения мы предлагаем два варианта либо мы вам отправим этот заказ еще раз в правильном виде упаковки… либо если хотите можете запросить полный возврат… И если отправляем повторно, то нужен адрес shipping address для подтверждения.» (f0341)
> An employee shipped it this way by mistake; we apologise; two options: resend it properly packed, or a full refund if they prefer; for a resend we need the shipping address.

Decision: both options offered, replacement listed first in the later case; our cost.

**CONFLICT:** both replies state the error in words ("This was an error on our part", f0341). The 20 Oct standing rule forbids it. See E5.

### B15. Unauthorized purchase / "I did not order this" — 2 cases

Frames: f0046–0047, f0085–0089. Refer to Amazon Customer Service; no refund from us; no discussion of who ordered. ChatGPT's proposal, not contested. The owner wanted to cite "food is non-refundable"; ChatGPT corrected him (returns are barred, refunds are not, f0086). WEAK; the final text of the second case is not visible.

### B16. Postage due (UPS Ground Saver handed to USPS) — 2 cases

Frames: f0055–0070, f0235–0251.

- March: "please do NOT make any payment"; refund or replacement offered; the owner refunded in full and sought reimbursement from Amazon. SAFE-T was "not eligible".
- April: first "do not pay"; then two options, pay and we reimburse, or refuse the delivery and we refund when it returns. Root cause found: our own USPS Priority Mail boxes used with a UPS Ground Saver label (f0247).

> «Клиент всё оплатил. Я тоже оплатил всё… Зачем еще доплачивать?» (f0055)

Stable part: the buyer never bears the charge. **CONFLICT:** "refuse the delivery" is banned by the standing rule. See E10. Process rule from the root cause: no USPS Priority boxes with UPS Ground Saver.

### B17. Return requests — 2 cases

Frames: f0423–0424, f0444–0446.

- Food with a reason that does not fit ("item does not fit"): perishable food is not returnable; the reason does not apply; ask what was actually wrong, with photos. If the buyer only repeats or accuses: point to Amazon for an A-to-z review and stop. No reply to "scam". WEAK: f0445–0446.
- Non-food item (a foam cooler) with "damaged": the normal Amazon return flow; do not issue the refund until the return is tracked back. Internal advice only, outcome unknown. WEAK: f0424.

### B18. Rare, one case each — owner decides

| Situation | What was done | Frames |
|---|---|---|
| Chargeback | Dispute with facts only: order, ship and delivery dates, carrier, tracking, Buy Shipping; no product or emotion. | f0109–0111 |
| Letter about "listing inaccuracies" outside Amazon's channels | Treated as a brand owner: ask for the brand, ASINs, specifics and the missing attachment; concede nothing. Owner: «это по-любому не Amazon, Amazon так не пишет» | f0359–0360 |
| Returned to sender, Amazon CS asks for a refund | B3, last variant. | f0365–0367 |

---

## C. Global rules and style

### C1. The owner's standing rules from the chat (verbatim)

| # | Rule | Russian (frame) |
|---|---|---|
| 1 | Delivered after Deliver by, Buy Shipping label, shipped on time: Amazon pays; politely send to A-to-z; no replacement, no refund. | «Если перевозчик привёз позже, чем дата delivered by… то за это платит Amazon, и в таком случае надо направить клиента вежливо на гарантию от Amazon от А до Я.» (f0184) |
| 2 | Carrier-confirmed delivery: nothing from us. | «Мы все свои обязательства выполнили. Зачем мы будем опять еще раз отправлять?» (f0400) |
| 3 | Always say the service was bought from Amazon. | «Надо еще добавить, что мы покупали сервис доставки именно у Amazon. Поэтому со своей стороны мы выполнили все вовремя и качественно.» (f0404) |
| 4 | Under 48 hours in transit: do not concede spoilage. | «…я бы не признавал, что товар испортился.» (f0375) |
| 5 | No instant refunds on food complaints; find out first. | «Я не хочу просто так сразу делать рефанд. Надо разобраться в ситуации.» (f0253) |
| 6 | Damage must be shown by the buyer; then it is the carrier's and Amazon's. | «Но клиент должен подтвердить, что посылка была разбита» (f0392) |
| 7 | Our own error: we fix it; not Amazon. | «…это же получается наша ошибка… мы должны либо предложить замену, либо сделать возврат.» (f0362) |
| 8 | Food is never returned. | «Мы не признаем возврат и согласно политике Amazon продукты питания не подлежат возврату.» (f0355); f0441 |
| 9 | We do not cancel on a message; the buyer files an official request. | «Если я сам сделаю отмену, то это повлияет на мою статистику» (f0470) |
| 10 | Ship by and Deliver by are deadlines, not plans; never announce a cancellation he did not decide. | «14 это дата до которой надо отгрузить… А 17 число, это до которого должно приехать.» (f0381) |
| 11 | Worried buyer inside the window: show that we are ahead of the terms. | «И в таких случаях всегда надо вот именно так писать.» (f0394) |
| 12 | When a replacement is his decision: replacement only, plus the address. | «Не надо никаких альтернативных решений.» (f0267) |
| 13 | Replacement: confirm the address; Monday; expedited; tracking in the message. | f0008, f0089, f0090, f0258 |
| 14 | A-to-z redirects must be warm. | «…чтобы он не расстраивался… чтобы мы вместе это уладили» (f0370) |
| 15 | Never invent a fact. | «Почему ты пишешь два? Я сказал, что минус 20 градусов…» (f0374); «Прочитай внимательно скриншот.» (f0281) |
| 16 | Look at the shipping service bought before judging. | «Смотри именно на шиппинг-сервис, который мы выбрали.» (f0411) |
| 17 | Keep the case history; do not ask again for what was given. | «У тебя должна быть вся информация.» (f0403) |
| 18 | The buyer never pays extra postage. | «Зачем еще доплачивать?» (f0055) |
| 19 | The buyer who chose paid Next Day pays for it. | «клиент сам выбрал доставку Next Day» (f0275) |
| 20 | He reviews replies in Russian next to the English. | «Сделай два варианта, на русском и на английском, чтобы я смог это проверить.» (f0157) |

### C2. Greeting, sign-off, structure, tone

- **Greeting:** `Hello {First name},` when the name is known (from late April; all of part 3), otherwise `Hello,`. "Dear" appeared only in April simulations and is gone.
- **Opening:** "Thank you for your message." / "Thank you for contacting us." / "Thank you for following up." Then one line of sympathy for a complaint.
- **Sign-off in the history:** `Best regards,` + `Customer Support Team` in about 95% of replies (March–October). `Salutem Solutions` appears on Seller Support texts, in the April hub review and once to a buyer (f0416). No personal name. **CONFLICT** with the hub's rule of 6 Nov; see E6.
- **Apology:** one, for the inconvenience or the experience, never for a fault, unless the error was ours. "Don't say sorry for a delay that does not exist" (f0028). **CONFLICT** with the hub's "no apologies" rule; see E6.
- **Structure:** thanks → "We reviewed the shipment…" with facts → packaging where relevant → one ask or one redirect → food-safety line if relevant → closing.
- **Length:** 80–250 words; follow-ups and closings 3–5 lines; one ask per message.
- **Tone:** calm, factual, firm without the word "no". The owner's anger never reaches the text. Internal comment in Russian, buyer text in English.
- **Follow-ups:** answer only the new point (f0426, f0438, f0453).

### C3. Banned in buyer text

From the history (ChatGPT avoided, owner accepted the drafts) and from the standing rules:

- "it is safe to eat", "you can consume it", "it stayed frozen", "will not spoil", "could not spoil", "physically impossible";
- "you are wrong", "you misunderstood", "prove it", "ask your household", any hint that the buyer lies; no reply to "scam" or to a legal threat;
- "our mistake", "we made a mistake", "error on our part" (standing rule; the history used them, see E5);
- "refuse the delivery", "return it after delivery", any invitation to return food (standing rules; f0355, f0441);
- "we will refund" as a promise before the owner decides; reasons that would qualify for a refund;
- "Amazon will refund you", "this is Amazon's responsibility", "we refuse a refund", "not our responsibility", "let Amazon sort it out";
- "we could not buy Next Day", "Amazon did not offer that rate" (f0138);
- our costs and margins (but see C4, last row);
- a cancellation offer for a shipped order (standing rule; f0121);
- invented numbers: gel-pack count, piece count, dates (f0281, f0374);
- "identical" for a substitute; "positive review", "5 stars";
- emotion about the carrier; the owner's profanity.

### C4. How facts are stated, and claims to confirm before the hub repeats them

**How:** carrier and exact service; pickup and delivery date and time; "approximately N hours"; the Amazon window; scan wording quoted; the packaging used for this item. Transit is counted from the carrier's first scan, not the label (f0080–0082).

**Claims the sources disagree on or that nobody verified:**

| Claim used in replies | Where | Problem |
|---|---|---|
| "laboratory tested to maintain the required temperature for up to 48 hours" | Owner: f0346–0348, f0418, f0458. In replies f0348, f0419, f0459. | ChatGPT accepted it only if real test results exist (f0419). No report is mentioned anywhere. |
| "designed to maintain the proper temperature for up to 72 hours" | Owner: f0031, f0268, f0300–0301, f0318 | Conflicts with the 48-hour figure. The owner's own estimate: under 72 h "80–95%" hold temperature, under 48 h "97%" (f0318). Internal judgement, not a tested claim. |
| Ship temperature "approximately −20 °C (−4 °F)" | f0224, f0373–0375, f0391–0393 | The owner also said «минус 5 градусов Фаренгейта» (f0383). Close, but two numbers. |
| "packed with dry ice" | f0286, once | Everywhere else: frozen gel ice packs. |
| "two large frozen gel ice packs" | Owner f0361 | Owner at f0374: «Там было больше, чем два». Never state a count. |
| "insulated foam cooler" | Many drafts | Small items go in foil + gel packs + foam wrap, no cooler (f0376–0378). Needs a per-product packaging fact. |
| Blue "Perishable — Refrigerate Upon Arrival" sticker on the carton | f0256–0257 | Stated once; not confirmed as universal. |
| "not eligible for return under Amazon's return policy" | f0356, f0442, f0445 | The owner believed food is "не рефандабл" (f0085); ChatGPT said returns are barred, refunds are allowed (f0086). The return half needs a source check against Amazon's current policy. |
| "Amazon provides protections… A-to-z" for a late or damaged parcel | f0344, f0370, f0425 and others | ChatGPT's own later caveats: clear cover for non-arrival, not for condition or damage (f0430, f0469, f0475); a seller who refunds first is not reimbursed (f0430). None of it source-checked. |
| "the product should still be safe for consumption" | f0300–0301 | Breaks the standing rule. Do not repeat. |
| The address is hidden from us after shipment | f0008, f0020, f0112 | True of the Seller Central screen then. Check whether the hub has the address before asking the buyer. |
| What we paid for the label ("we actually paid $74.64") | f0450, at the owner's request | Contradicts "never our costs" (f0316). One case. Treat as owner-only wording. |

---

## D. How practice changed

| # | Topic | Timeline | Current practice | Open |
|---|---|---|---|---|
| D1 | Carrier late, food spoiled | 31 Mar: A-to-z (f0040). 4–7 Apr: free replacement, owner (f0092, f0101, f0112). 11 Apr: hard rule, A-to-z (f0184). 1 May: free replacement again, owner (f0279). From 12 Jun: A-to-z every time (f0344, f0355, f0366, f0370, f0430, f0436, f0443, f0453). | A-to-z, no money from us. | The trigger (E1). |
| D2 | Thawed claim, delivered on time | Mar SOP: always full refund (f0006, ChatGPT). Apr–May: photos, then a replacement by the owner (f0258, f0267, f0288). Jul: replacement on second contact (f0380). From mid-Aug: photos, then hold (f0402, f0407, f0410, f0419, f0432, f0447, f0459). | Photos first; no replacement offered. | What follows real proof (E3). |
| D3 | Delivered, not received: when A-to-z is named | Apr: in the first reply (f0210, f0216). May: not in the first reply (f0293, f0313). From late May: as the "if still not found" sentence (f0320, f0390 onward). | Conditional A-to-z sentence in the first reply; firm A-to-z on repeats. | — |
| D4 | Delivered, not received: refund | Mar: owner refunded a misdelivery (f0050). Aug–Sep: never, even with a named receiver (f0400, f0440). | No refund, no replacement. | Proven misdelivery (E2). |
| D5 | Wrong item | Mar: replacement. Apr–Jul: refunds (full, partial). Sep–Oct: replacement first; refund only against return. | Replacement first. | E5, E10. |
| D6 | Transit damage, on time | Aug–Sep: A-to-z (f0413, f0425, f0461). Oct: ChatGPT says photos, then our replacement plus a UPS claim (f0469); owner had proposed A-to-z. | Unsettled. | E2. |
| D7 | Cancellation | Apr–Sep: "shipped, cannot cancel". Aug: a missed cancel attempt treated as internal context only (f0409). Oct: official-request rule (f0470). 2 Nov, after the chat: standing rule on requests before the label. | Standing rule governs; f0409 and f0462–0465 predate it. | E8. |
| D8 | Returns of food | Apr–Jun: ChatGPT offered returns (f0230, f0234, f0353). 27 Jun: owner forbids (f0355). 10 Sep: repeated (f0441). 22 Sep: one return-for-refund exception (f0455). | No returns. | E10. |
| D9 | "Safe to eat" | ChatGPT's ban from April. May: owner dictated "safe for consumption" (f0300). After May: ban holds (f0319, f0361, f0368, f0395). | Never. | — |
| D10 | Partial refunds | Mar–May: 1 of 2 spoiled (f0049), similar item (f0232), 50% quantity (f0272), $16 shipping (f0291). After May: none; refused in Oct (f0462). | None. Matches the 27 Oct standing rule. | — |
| D11 | Photo requests | Apr: yes. End of May: «Так а зачем фотографии?» for a 2–3-day delivery (f0325). Jul–Oct: standard again (f0392, f0458). | Photos, or one clarifying question for a vague claim. | — |
| D12 | SAFE-T | Mar–Apr: ChatGPT recommended it; "not eligible"; repeated failures (f0063, f0115). | Not used for carrier delay (standing rule). | — |
| D13 | Sign-off | "Customer Support Team" throughout; "Salutem Solutions" for Amazon-facing texts. Hub rule 6 Nov: "Salutem Solutions". | See E6. | E6. |
| D14 | Feedback asks | May: "share your positive experience" (f0280). Jun–Aug: neutral asks (f0328, f0397, f0399, f0406, f0416). After Aug: none. | See E7. | E7. |
| D15 | Amazon CS relays | Apr: reply addressed to Amazon about "the customer" (f0101). Aug: addressed to the buyer (f0400, f0407). | To the buyer, except when Amazon asks us to refund a carrier failure (f0366). | — |
| D16 | Buyer paid Next Day, rate unavailable | Owner shipped the available service (f0138); ChatGPT advised asking the buyer first or cancelling (f0141). | Unsettled; a fulfilment question, not a reply question. | — |

---

## E. Questions for the owner (10)

**E1. What exactly makes a delivery "the carrier's delay" that goes to A-to-z?**
- (a) Delivered after the order's **Deliver by** date. Evidence: your rule, f0175, f0184.
- (b) Delivered after the **carrier's promised date for the service bought**, even if still inside Deliver by. Evidence: f0343 (Saturday service delivered Monday), f0427 (2Day two days late), f0453 (one day late), f0443 (six days in transit, delivered two days before the Amazon deadline, still sent to A-to-z).
- (c) Simply long transit for a frozen order (the hub's current "more than 3 days").
- Recommendation: (a) or (b), whichever is breached, with an on-time first scan and a Buy Shipping label required. Drop (c): about 84 hours inside the promise was treated as on time (f0401–0403).

**E2. The carrier's fault is shown, but the parcel arrived on time (cracked cooler, soaked box, crushed items, a delivery photo of someone else's property). Who settles it?**
- (a) Always Amazon through A-to-z. Evidence: your words f0392, f0418, f0458, f0461, f0468; replies f0413, f0425, f0461.
- (b) We replace or compensate and claim from the carrier. Evidence: ChatGPT's October advice f0469; the hub's matrix today ("after photos, replacement"); your March misdelivery refund f0050.
- Recommendation: (a) as the default text, because it is what you said five times; the card flags it for you whenever the order is above $50 or the buyer has already been sent back by Amazon once.

**E3. A thawed or spoiled claim on an on-time delivery, the buyer sends real photos or keeps writing. What is the end state?**
- (a) Hold: "unable to verify" or "contact Amazon Customer Service". Evidence: f0447, f0346–0352, f0475 (August–October).
- (b) Goodwill replacement on the second contact. Evidence: f0258, f0267, f0288 (April–May), f0380 (July).
- Recommendation: (a) is what the hub drafts; (b) stays a button only you press. The hub's current rule "spoilage means replacement first" would then change to "photos first".

**E4. Which packaging claims are true and may be repeated?** Is there a laboratory test report, and for which packaging and how many hours (48 or 72)? One ship temperature (−20 °C / −4 °F or −5 °F)? Gel packs or dry ice? Recommendation: until you confirm, the hub says only "insulated packaging with frozen gel packs" and the transit hours; no "laboratory tested", no hour guarantee.

**E5. When the error is ours (wrong item, no thermal packaging), what does the buyer read?**
- (a) An open admission with two options, refund or replacement. Evidence: your dictation f0337, f0341; f0363.
- (b) No admission; replacement first, money only if declined. Evidence: your rule of 20 Oct; replies f0454, f0464.
- Recommendation: (b), since the rule is later. But decide one exception: products that cannot be reshipped (bakery, f0295) get a refund at once.

**E6. Apology and signature.** The hub's code rule of 6 Nov says "no apologies" and "sign Salutem Solutions". Every reply in eight months has one apology for the inconvenience and is signed "Customer Support Team". Your label-only rule requires an apology for the delay, which the hub's send check would now reject.
- Recommendation: keep "Salutem Solutions"; allow exactly one "we're sorry for the inconvenience" (never for fault). Please confirm.

**E7. Feedback requests.** You asked for them six times (f0280, f0328, f0397, f0399, f0406, f0415). The hub blocks any mention of feedback.
- (a) A neutral sentence when the buyer thanks us. (b) Only Amazon's "Request a Review" button, with a reminder on the card. (c) Never.
- Recommendation: (b). The sentence may be allowed by Amazon in neutral form, but that needs a source check before the hub writes it.

**E8. A buyer writes "please cancel" before we bought the label, but files no official request.** The history: ask for the official request and do not cancel (f0470). The history is silent on what happens to the order meanwhile; in one case we shipped and later treated the cancel attempt as irrelevant (f0409).
- (a) The message alone puts the order on hold and counts as a request under your "before the label" rule. (b) Only Amazon's official notice counts.
- Recommendation: (a) for holding the shipment (the card warns you not to buy the label), (b) for the refund rule.

**E9. May the reply send the buyer to the carrier?** The history does it for post-office, locker, notice-left and Access Point cases (f0025, f0030, f0073, f0291, f0295, f0332, f0338). The hub forbids it.
- Recommendation: allow it only where the parcel is physically waiting at a post office, locker or Access Point.

**E10. Two exceptions the history made to your standing bans. Do they stay banned without exception?**
- "Refuse the delivery and we refund when it returns" for postage due (f0249) and for a missed delivery (f0230).
- "Return the product and we will refund" to a buyer who declined a replacement (f0455, «Хочу какую-то справедливость навести»).
- Recommendation: both stay banned in hub drafts. For postage due the text becomes "please do not pay; we will take care of it", and you choose resend or refund.

---

## F. Difference from today's hub

| # | Situation | Hub today | History says | Change needed |
|---|---|---|---|---|
| 1 | Spoiled/thawed, delivered on time | `decision-facts.ts`: any spoilage word selects `SPOILAGE_REPLACEMENT_FIRST`, action `replacement`. Matrix §4 T4: "после фото — замена". `refund-rule.ts` (a): the buyer's statement alone is a refund basis. | Photos first; no replacement promised; replacement only as the owner's manual goodwill (B2). | `decision-facts.ts`: pattern becomes "clarify, photos first" when delivery was on time. Matrix T4 row 1: drop "после фото — замена" pending E3. Matrix §3(a) and `refundBasis()`: the claim alone no longer opens a refund. |
| 2 | Carrier-delay trigger | Prompt principle 7 and Table B C2: "daysInTransit > 3", "no photo needed", and "claimsProtected = NO → replacement (us)". | Trigger is Deliver by or the bought service's date, with an on-time first scan (B3). No case without Buy Shipping exists. | Rewrite principle 7 and both C2 rows per E1; the no-protection row becomes "owner decides". Matrix T4 row 2 (">3 дн.") likewise. |
| 3 | "Do not consume" line | Principle 9: do not add it ("Don't lecture"). The owner-playbook section of the same prompt requires it. | Used in most delay and thaw replies from August (f0419, f0425, f0430, f0437). | Delete principle 9's ban; keep one food-safety line when warmth or odour is reported. |
| 4 | Transit hours as an argument | Hard-coded rule 2 and `decisionPrompt()`: "Do not infer food safety from delivery speed". | The owner's core argument is hours plus packaging (f0375, f0392, f0418), without a verdict on safety. | Clarify the wording: hours and packaging may be stated as facts; no conclusion "safe" or "unsafe". |
| 5 | "Refuse it on arrival" | Prompt, "NOT DELIVERED + CARRIER DELAY": "or refuse it on arrival if no longer needed". Contradicts the standing ban and the hub's own `REFUSE_DELIVERY_RE`. | Used once in April (f0230); banned since. | Delete the phrase. |
| 6 | Postage due | Prompt: "pay and we reimburse, or refuse delivery and we refund". | Same as f0249; conflicts with the standing ban. | Per E10; matrix T16 unchanged ("не платить"). |
| 7 | Sending the buyer to the carrier | Hard rule: "NEVER tell the customer to contact the carrier directly". | Seven cases where the parcel waits at USPS or a UPS Access Point. | Per E9: a narrow exception in Table A. |
| 8 | Worried buyer inside the window | Matrix T1: last scan and window end. Prompt mentions "expedited at our own expense" as optional. | Owner's "always write it this way": order date, ship by, deliver by, expedited at our cost, arrival date (f0394). | Make the four facts mandatory in the T1 row and in the prompt's "STILL IN TRANSIT" block. |
| 9 | "Not arrived" while unshipped inside Ship by | No row. | State the planned ship day and expected arrival; never cancel (f0381). | New T1 row; the card must ask the owner for the ship day. |
| 10 | Cancel message before any label | `decision-facts.ts`: the word "cancel" with no label selects `CANCEL_BEFORE_LABEL` → `full_refund` ≤ $50. Matrix T10 says "official request". The two disagree. | Ask for the official request; do not cancel; nothing to refund yet (f0470). | Split in `decision-facts.ts`: no label → T10 reply plus a hold warning; label bought after an official request → T10c. Per E8. |
| 11 | Repeat complaints | Principle 8 and Table G: third message → resolution, default replacement. | Repeats were held three and four rounds (f0346–0352, f0397–0406, f0431–0447, f0453–0456). | Remove the automatic replacement; a repeat changes length and firmness only. |
| 12 | Our own error, wording | Never admit fault; replacement first. | Admission in words; refund or replacement offered together (f0337, f0341, f0363, f0454). | Rules stay (later owner rule). Hide or rewrite these four replies in the example base. Per E5. |
| 13 | Missing or absent best-by date | Matrix T8: clarify → replacement. | Photo of the date; an absent date was refunded without return (f0395); a short valid date got nothing (f0342). | T8: "owner decides" after the photo; add a "valid but short date → no action" row. |
| 14 | Feedback | `REVIEW_ASK_RE` blocks; playbook says "dropped". | Owner asked six times. | Per E7. |
| 15 | Sign-off and apology | `reply-policy.ts`: "No apologies", "Salutem Solutions"; `assertSendPolicy` throws on "sorry". The prompt still says "Customer Support Team" and "one sincere apology"; the label-only block says "we apologize". | One apology; "Customer Support Team". | Make the prompt and the send check agree, per E6. |
| 16 | Links in replies | Content filter bans links. | Owner answered "do you have X?" with our own Amazon links (f0260). | Allow amazon.com/dp links to our own listings in T18 only, or mark such replies owner-only. |
| 17 | Mixed claims | No rule. | Split shortage from transit damage (f0461). | Add to Table C notes. |
| 18 | Replacement shipping | "NOT HANDED OVER": standard shipping, "about two business days". | Frozen replacements: expedited, Monday dispatch, tracking in the message (B11). | Add the Monday rule to the replacement note; reconcile with the standing 1–2 business days promise. |
| 19 | Return request for food with an odd reason | No row. | Not returnable; ask the real issue (f0445). | New Table D row. |
| 20 | Amazon CS asks us to refund a carrier failure | Prompt: reply always goes to the buyer. | One reply addressed to Amazon, asking for an A-to-z review (f0366). | Owner-decides row in Table H. |
| 21 | Mandatory data M1–M8 | No separate value for the level the buyer paid versus the service bought; no badge field; no photo description or "Received by"; no address type; no packaging per product; no weekday. | These decide B1, B2, B3, B11 (section A). | Extend `case-data-gate.ts`: M5 split into two values plus the badges; M6 to carry proof-of-delivery detail; new item for packaging by product. |
| 22 | Old playbook wiki and prompt header | `customer-hub-owner-playbook.md` states "refund, never replacement" for illness and treats October's ChatGPT caution on damage as settled. The prompt calls its playbook section "distilled from ~470 owner-approved answers". | Illness: the line rests on one uncontested ChatGPT remark (f0265) and one case (f0411). Damage: unsettled (E2). The source is 475 screenshots holding about 145 cases. | Mark the illness line as weak, the damage line as open, and correct the count when this draft is accepted. |

Rows where the hub already matches the history and nothing changes: delivered-not-received (no money), carrier delay → A-to-z, in transit inside the window, pack configuration, cancel after shipment, official cancellation request, price complaints, unauthorized purchase, ingredients, chargeback, "arrived frozen", partial refunds barred, T21 wording.

---

## G. Coverage

| Situation type | Part 1 (19 Mar–13 Apr) | Part 2 (14 Apr–8 Jul) | Part 3 (9 Jul–19 Oct) | Total | Trust |
|---|---|---|---|---|---|
| B1 Delivered, not received (incl. lost after delivery) | 8 | 12 | 9 | 29 | High |
| B2 Thawed/spoiled, on time | 3 | 12 | 9 | 24 | High for the first reply; low for the end state |
| B3 Carrier late | 4 | 5 | 6 | 15 | High for the decision; low for the trigger |
| B4 Where is my order / carrier process | 2 | 7 | 5 | 14 | High |
| B5 Wrong item | 4 | 4 | 1 | 9 | Medium: outcomes vary |
| B6 Missing / quantity / pack size | 1 | 2 | 5 | 8 | High for pack size; medium otherwise |
| B7 Cancellation (standalone) | 1 | 2 | 4 | 7 | Medium |
| B8 Transit damage / packaging, on time | 0 | 2 | 4 | 6 | Low: conflict in the last frames |
| B9 Price / shipping cost | 0 | 5 | 1 | 6 | High |
| B10 Product questions | 0 | 5 | 0 | 5 | Medium |
| B11 Replacement logistics | 1 | 3 | 0 | 4 | High (rules repeated inside other cases) |
| B12 Dates / illness / quality | 0 | 2 | 2 | 4 | Low |
| B13 Feedback | 0 | 1 | 2 | 3 | Low |
| B14 Our packing error | 0 | 2 | 0 | 2 | Low |
| B15 Unauthorized purchase | 2 | 0 | 0 | 2 | Low |
| B16 Postage due | 1 | 1 | 0 | 2 | Low |
| B17 Return requests | 0 | 0 | 2 | 2 | Low |
| B18 Chargeback, brand owner, returned to sender | 1 | 2 | 0 | 3 | Low: one case each |
| **Total** | **28** | **67** | **50** | **145** | |

Part 3 holds 51 case records; one is the end of a part 2 case and is counted there.

**Too few cases to trust (owner decides, hub drafts nothing by default):** illness, missing date marks, postage due, unauthorized purchase, chargeback, brand-owner letters, return requests, returned-to-sender, non-food products, substitutions, negative-feedback removal, a buyer who paid for a premium service.

**No case at all in the history:** label-only with no carrier scan as a buyer complaint; an official cancellation request before the label; an A-to-z claim already filed; a review threat; an order shipped without Buy Shipping; Walmart.

**Limits of the source:** the owner's "sent" is almost never visible; long owner messages are collapsed in several frames (f0040, f0247, f0364, f0396); final replies are collapsed at f0087, f0465, f0467, f0469; ChatGPT's answer on why SAFE-T fails is cut (f0115–0116).
