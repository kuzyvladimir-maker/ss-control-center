---
name: Плейбук споров по корректировкам доставки Amazon
description: "Штрафы Amazon Buy Shipping (FedEx/UPS/USPS): где искать, как снять замер, классы, как подавать, что сработало ($848.82, кейс 22167316661) и что нет"
updated: 2026-10-17
tags: [business, amazon, shipping, adjustments, disputes]
author: claude-code
status: active
---
# Плейбук споров по корректировкам доставки Amazon

[[QUICK-INDEX]] · хронология: `memory/shipping_adjustments_dispute_path.md` · монитор: `memory/rule_shipping_penalty_monitor.md`

Модуль: `salutemsolutions.info/adjustments`. Там дашборд, очередь «готов к подаче» с текстами и таблица «что работает / что нет». Код: `src/lib/adjustments/playbook.ts`, `dispute-learning.ts` и `dispute-composer.ts` в репозитории `ss-control-center`.

Опыт 20.09–01.10.2026, аккаунты Salutem Solutions (store1, VPS `209.208.63.54`) и AMZ Commerce (store3, VPS `209.208.78.229`). Retailer Distributor заблокирован, споры по нему не подаём.

## ★ FedEx One Rate в своих коробках — главный довод (17.10.2026)

- Справка Amazon `G201276510`: «You can use your own packaging, as long as the volume aligns with the corresponding small, medium, large, and extra-large box restrictions». ULINE 11x8x6 (528 куб. дюймов) и 10x8x8 (640) = Medium (421–650).
- News_Amazon 30.04.2024: «…or bring your own box». KJ_Amazon (форум, 2025): «Sellers are not required to use FedEx-branded packaging when purchasing One Rate shipping services».
- Признание Mohiuddin, кейс 22422031321, 17.10 12:06 ET: справка не показывает, где условие упаковки One Rate отображается продавцу при покупке ни в Seller Central, ни через Amazon Shipping API.
- Отказ «только FedEx-упаковка» (Jewel, 17.10) противоречит этим источникам. Слабое место: общий пункт Buy Shipping о правилах перевозчиков; редакцию справки на дату покупки подтверждать веб-архивом.
- **18.10.2026 итог:** Leadership Amazon (Sayari, Case 325715496702) отказал окончательно: G201276510 лишь решает, показывать ли One Rate по объёму, а биллинг идёт по FedEx Service Guide (нужна упаковка FedEx). На уровне Seller Support этот довод не работает; One Rate в чужих коробках = гарантированный пересчёт.
- Доказательства: `data/adjustments/onerate/disclosure_evidence_20261017.md`, `evidence/case22422031321_chat_transcript_20261017b.md`. Решение: `memory/decisions.md` 17.10 14:25.

## Где искать штрафы

- SP-API Finances `2024-06-19/transactions`: штраф = `Adjustment / LabmanLabelChargeBack`, item `PostageBilling_PostageAdjustment`. `CustomerPackagingCharge` — уплачено за лейбл, `CarrierPackagingCharge` — сколько выставил перевозчик. Старый v0 номер заказа не отдаёт.
- Лаг публикации ~48 ч.
- Кредит по выигранному спору = `MiscellaneousLedgerAdjustment / MiscAdjustment` без номера заказа. В Transaction View это тип Other, «Shipping Charge Adjustment». Привязка к заказу — по уникальной сумме (±$0.05). По order ID в Transaction View кредит не находится.
- Отсечка базового пакета: Salutem — по 11.09, AMZ Commerce — по 18.09. Новые штрафы — после неё; детектор `scripts/shipping_penalty_monitor.py` запускается ежедневно в 08:40 ET.

## Как снять замер перевозчика

- Seller Central → Payments → Transaction View → `/payments/event/view?accountType=ALL&orderId=<ORDER>` → клик по сумме Total → `/payments/event/details?financialEventId=<ID>`. Там: Customer Entered и Carrier Audited (габариты/вес), тип коррекции, разбивка.
- Только с VPS своего аккаунта. Массово — `shipping_penalty_monitor.py harvester <store>` в консоли Chrome на VPS, затем `ingest-audit`.
- FedEx Track API = аудит (сошлось с Amazon до цифры), но вес там фактический. **UPS Track API = наш манифест**, доказательством не является.
- Второй RDP выбивает первого — перед входом проверить, что VPS свободен.

## Классы

| Класс | Оспоримо | Признак |
|---|---|---|
| `GROSS_DIM` | STRONG | одна ось ≥2× и +8″, две другие ±1.5″ |
| `GROSS_WEIGHT` | MEDIUM | габариты ±1″, вес ≥1.5× и выше объёмного |
| `UNEXPLAINED_CHARGE` | CHECK | замер тот же, перевозчик выставил ≥2× от уплаченного |
| `UNIFORM_GROWTH`, `DISCREPANCY`, `DECLARED_UNDER_DIMWEIGHT` | WEAK | шум, несколько осей, заявлен вес ниже объёмного |
| `SURCHARGE_ONLY` | NO | адресные надбавки |
| `NO_BILLED_CHANGE` | MEDIUM | габариты ±1", расчётный вес (делители 139 и 166) не выше оплаченного: доплату не объясняет вес/объём. Аргумент: «дайте разбивку по статьям и котировку лейбла». Гипотеза, не доказано (06.10.2026: 35 Salutem $182.26 + 3 AMZ $8.35) |

## Концентрация по коробкам (06.10.2026)

Штрафы сидят в нескольких стандартных коробках. Salutem: 6×8×11, 10×12×12, 13×16×24, 13×13×15 = $536 из $561 с аудитом. AMZ Commerce: 6×12×12, 13×13×15 = ~$112 из $140. Перевес растёт на +1" по оси лишь частью замеров, поэтому слепое «+1"» не лечит. Профилактика = расчётный вес в лейбле (MASTER_PROMPT, п.5); сама по себе она не экономит, деньги дают споры. Базис для сравнения через неделю: Salutem 122 строки / $739.13, AMZ 22 / $149.11.
| `NEEDS_AUDIT` | — | сначала харвест Transaction Details |

## Как подавать

1. Один кейс = один аккаунт + один тип дефекта. Номера кейсов и заказы другого аккаунта не упоминать.
2. Путь: Help → My issue is not listed → Buy Shipping → Refund → How to Request Refund → Order ID → Contact an associate → Get help with Buy Shipping → ASIN → Email/Chat. После AI-рерайта нажать «Use original text».
3. В открытом кейсе — Reply → Chat (Email-вкладки нет). Описание ≤ ~1000 символов, остальное отдельными сообщениями. Чат 9:00–21:00 ET, транскрипт сохранять.
4. В тело: заказ, трекинг, заявлено/аудит, сумма; CSV и скриншот Transaction Details по каждому заказу.
5. «Подано» = номер кейса виден в Manage support cases. Номер сразу записать: `shipping_penalty_monitor.py mark <store> <order> FILED <case>`.
6. «Выиграно» = кредит в Payments / SP-API. Письмо «approved» кредитом не считается.

## Что сработало

- **Кейс 22167316661 (Salutem): 6 FedEx, $848.82 из $848.85.** FedEx одобрил 29.09, кредит MiscAdjustment подтверждён 01.10.
- Довод — аномалия по одной оси: 12×12×10 → 13×42×11, 13×41×11, 15×26×13, 22×13×13; 11×8×6 → 39×12×7. Две другие стороны совпали, вес не выше заявленного.
- Оплачиваемый вес считался как объёмный от ошибочной стороны (13×42×11 → 37 lb при 11 lb на весах).
- Сработала просьба к Amazon подать measurement dispute перевозчику от своего имени, чтобы тот проверил audited scan data по трекингам.
- Однотипные строки дописывали в тот же открытый кейс, без нового кейса.
- Доказательство — заводская маркировка коробки ULINE S-12593 (12×10×12).

- **Кейс 22768302881 (Salutem), 26.10.2026: одобрен возврат $57.69 (9×$6.41)** по классу $6.41 One Rate. Формулировка Amazon: заявленные и аудированные габариты идентичны (528 куб. дюймов), вес <50 lb → посылка подпадает под FedEx One Rate по volume rule Buy Shipping, перерасчёт в стандартный тариф без основания. Это первое решение против отказа Leadership 18.10. Довод: «замер не вырос, вес ниже заявленного». Кредит обещан за 7–14 дней — проверять в Payments.

## Что не сработало

- UPS: сверка с SSCC carrier-track сравнивала наш манифест с нашим же манифестом. Кейс 22167069131 — финальный отказ.
- Довод «вес вырос в 6–15 раз» — на деле это объёмный вес. Заявленный вес был ниже объёмного (22357089981, 4 UPS, отказ).
- Слабые строки (+30–40% при тех же габаритах, рост нескольких сторон на 1–3″) — шаблонный отказ «consistent with the carrier's measurement»: 31 из 37 в 22197250461, все 68 в 22196683861.
- Кейс не переоткрывается через 5 дней после ответа; «no further action» не переоткрывать.
- Дубли кейсов запрещены (пустой 22198660051 при 22198202261).
- Raw scan images и reason codes у Amazon не запрашивать — их нет.
- «Dispute is valid» от первой линии — ещё не возврат. Канала выше live chat нет.
- USPS APV (22235365411) и адресные надбавки не возмещаются. Claims Protected на carrier corrections не распространяется.
- Профилактика на будущее: при покупке лейбла заявлять объёмный вес коробки.
- Повторный пересмотр 4 FedEx в кейсе 22167316661 (13×13×7 и 13×7×13 при коробке 11×6×8; 22×16×14 при 13×13×15) — окончательный отказ 01.10 16:47 ET: «valid per FedEx billing policy». Рост двух осей на 5–7″ — не тот паттерн, что выиграл; повторно не подавать.
- AMZ Commerce 113-2917742 (12×12×10 → 25×14×11, $50.84): довод «одна ось вдвое» подан дважды (22198660051, 22356228091), в чате ответ «no further alternatives». Без нового факта не подавать.

## Подача 04.10.2026: что уточнилось

- Форма Salutem (`/help/center` → My issue is not listed) может увести не туда: на первый текст ИИ-классификатор спросил **FNSKU** (FBA-ветка). Лечится первой фразой описания: «Buy Shipping refund request (merchant-fulfilled order, label bought with Amazon Buy Shipping, not FBA)». Тогда ветка `mfn_buy_shipping` → Refund → How to Request Refund.
- На последнем шаге у Salutem снова есть вкладка **Email** (не только Chat/Phone). Кейс создаётся сразу, номер виден на экране и в `/cu/case-lobby`.
- Вложение: положить файл в `media/` на сервере, в диалоге Upload files ввести `\\tsclient\uploads\<файл>` (RDP-диск). Текстовая выжимка Transaction Details (`ev_<order>.txt`) принимается.
- Харвест Transaction Details из консоли Chrome: вставка клипбордом в Console, затем `copy(JSON.stringify(window.__RES))` и `xclip -o` на сервере — RDP-клипборд отдаёт 200+ КБ без потерь.
- AMZ Commerce: оператор в чате **не может открыть второй кейс** («only the seller can create cases»), но добавляет однотипный заказ в текущий кейс и подтверждает письменно.
- Строки без order ID (у Salutem 7 шт., $39.62) харвестом не снимаются: Transaction View ищет только по заказу.
- USPS у AMZ Commerce: замер совпал до унции, а Amazon всё равно показывает «Carrier Adjustment Charge» ($4.83 и $1.66). Это APV-класс, прецедент отказа 22235365411 — не подаём.

| Кейс | Аккаунт | Заказ | Сумма | Довод | Статус 04.10 |
|---|---|---|---|---|---|
| 22413026221 | Salutem | 114-8570287-3594616 | $66.87 | одна ось 6/8″ → 41″ (паттерн выигрыша) | подан, email |
| 22413026541 | Salutem | 113-4569927-0296232 | $32.95 | габариты те же, $25.50 Address Correction на адрес от Amazon | подан, email |
| 22412956331 | AMZ Commerce | 113-6391339-7333827, 114-5774248-4142642 | $20.45 + $13.97 | габариты те же, вес 16 → 25/24 lb | подан, чат Abby |

Итог: `.state/pending/adjustments-disputes-2026-10-04.result.md`.
