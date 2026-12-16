---
name: rule_shipping_penalty_monitor
description: "Монитор штрафов Amazon Buy Shipping (FedEx/UPS/USPS) по Salutem и AMZ Commerce: детектор без LLM, отсечка, реестры, dead-man, как вести споры из живой сессии"
metadata:
  node_type: memory
  type: rule
  subject_key: amazon_shipping_penalty_monitor
  topic: shipping_adjustments
---

# 🔴 Монитор штрафов Amazon за доставку — как устроен и как с ним работать

> 🔄 Последнее обновление (ночной проход): 2026-10-10: AMZ Commerce на полной паузе с 08.10.2026: на VPS не заходить, в кейсы не писать

**Создан 01.10.2026 14:20 ET.** Относится только к Salutem Solutions (store1) и AMZ Commerce (store3).
Retailer Distributor исключён: аккаунт заблокирован, споры не подаём. Канон спора —
[[shipping_adjustments_dispute_path]].

## Что работает само (без LLM)

| Что | Где |
|---|---|
| Детектор | `scripts/shipping_penalty_monitor.py run`, automation `9f68ad64-bf78-451d-ab2d-a41343e3c94f` `shipping-penalty-monitor`, 08:40 ET ежедневно, command payload |
| Dead-man | `… watchdog`, automation `19154894-423e-4eaa-a06e-54b11bcf0246`, 10:15 ET; тревога, если heartbeat старше 27 ч или прогон без источников |
| Конфиг и отсечка | `data/adjustments/monitor/config.json` |
| Реестр штрафов | `data/adjustments/cases/<salutem|amzcommerce>/penalties.csv` |
| Кредиты Payments | `data/adjustments/cases/<store>/credits.csv` |
| Heartbeat и журнал | `.state/shipping_penalty_monitor/heartbeat.json`, `runs.log` |

Доставка в топик `-1003865266319:topic:19167`. Нет нового — печатает `NO_REPLY`, сообщения нет.
Ошибка источника — exit 1, все источники упали — exit 2 и тревога текстом.

## Отсечка базового пакета

Последняя корректировка в исходном пакете: **Salutem 2026-09-11, AMZ Commerce 2026-09-18**
(`targets_raw*.json`, `audit_*.json`). Мониторим с 09-12 и 09-19 соответственно.
Сверено 01.10: до отсечки за сентябрь вне базового пакета осталось 8 строк Salutem на $18.63.

## Источники (проверено фактом 01.10.2026)

- **SP-API Finances `2024-06-19/transactions`** — штраф = `Adjustment / LabmanLabelChargeBack`,
  item `PostageBilling_PostageAdjustment`. Есть `ORDER_ID` (иногда пустой) и разбивка:
  `CustomerPackagingCharge` = уплачено за лейбл, `CarrierPackagingCharge` = выставил перевозчик.
  Старый `v0 financialEvents` order id не даёт — не использовать.
- **Кредит по спору** = `MiscellaneousLedgerAdjustment / MFNFulfillmentPromotions / MiscAdjustment`,
  без order id. Привязка по уникальной сумме (допуск $0.05). Неоднозначно — `AMBIGUOUS`, не закрывать.
- **SSCC `/api/adjustments`** — перевозчик, трекинг, заявленные габариты. `auditSource=FEDEX_API`
  годится как аудит габаритов (вес там фактический). `UPS_API_MANIFEST_UNRELIABLE` — это наш же
  манифест, монитор его как аудит не берёт.
- Настоящий аудит и разбивка — только Seller Central Transaction Details, только с VPS аккаунта.

## Классы (детерминированно, по исходам 20.09–01.10)

| Класс | Оспоримо | Признак |
|---|---|---|
| `GROSS_DIM` | STRONG | одна ось ≥2x и +8", две другие ±1.5" — так одобрены 6 FedEx на $848.82 |
| `GROSS_WEIGHT` | MEDIUM | габариты ±1", вес ≥1.5x и выше объёмного |
| `UNEXPLAINED_CHARGE` | CHECK | замер не изменился, перевозчик выставил ≥2x от уплаченного, ≥$10 |
| `UNIFORM_GROWTH`, `DISCREPANCY`, `DECLARED_UNDER_DIMWEIGHT` | WEAK | шум сканера, рост нескольких осей, заявлен вес ниже объёмного — Amazon отказывает |
| `SURCHARGE_ONLY` | NO | замер не изменился — адресные надбавки |
| `NEEDS_AUDIT` | UNKNOWN | нет аудит-габаритов, нужен харвест с VPS |

## Подача споров — только живая сессия, без субагентов

Isolated-крон субагентов не запускает. Спор ведёт **живая сессия** (Джеки в топике 19167 или
Claude Code) **сама**, без `sessions_spawn`:

1. `python3 scripts/shipping_penalty_monitor.py status` — что открыто.
2. `… harvester <store>` → JS в `media/harvest_<store>_<дата>.js`. Выполнить в консоли Chrome
   **на VPS этого аккаунта**: Salutem `209.208.63.54` (`scripts/ss_hands.sh`, заходить без спроса
   можно), AMZ Commerce `209.208.78.229` ⚠️ на полной паузе с 08.10.2026 (приказ 12:44 ET): на VPS не заходить, в кейсы 22421969111/22412956331 не писать, в отчётах — одной строкой «на паузе». Затем `copy(JSON.stringify(window.__RES))` → файл →
   `… ingest-audit <store> <file>`.
3. Перед входом на VPS убедиться, что его никто не занял: второй RDP выбивает первого
   (01.10 13:31 нас выбили).
4. STRONG — дописать в существующий кейс аккаунта, если оператор разрешает: Salutem
   `22167316661`. Новый кейс — только по одному классу дефекта. Дубли не плодить.
   Через 5 дней после ответа кейс не переоткрывается.
5. После подачи: `… mark <store> <order> FILED <case_id>` — в тот же шаг, до доклада.
6. **CREDITED ставит только `run`** по кредиту в SP-API Payments. Письмо об одобрении статус
   не меняет. `mark` с CREDITED запрещён кодом.

Аккаунты не смешивать: харвестер, пакет и текст — только одного store. Номер кейса Salutem
в обращении AMZ Commerce не упоминать. Платежей монитор не делает.

## Связано

[[shipping_adjustments_dispute_path]] · [[feedback_amazon_vps_only_never_imac]] ·
[[rule_payment_over_50_always_ask]] · [[wiki/agents/jackie-changelog]]

## Журнал обновлений
- 2026-10-10 (ночной проход, свод за 2026-10-09, свод/РЕШЕНИЯ): было «AMZ Commerce VPS 209.208.78.229 указан как рабочий для харвеста» → стало «AMZ Commerce на полной паузе с 08.10.2026: на VPS не заходить, в кейсы не писать»
