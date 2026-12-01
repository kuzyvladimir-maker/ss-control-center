---
title: Still Frozen — заказ есть в Shopify, но не в Veeqo (follow-up)
type: follow-up
source: /shipping lane, 2026-12-01
privacy: internal (no customer PII)
status: open
updated: 2026-12-01
---

# Still Frozen: пропуск импорта Shopify → Veeqo

## Что установлено (2026-12-01)

- Shopify #1005 (PAID / UNFULFILLED, $150.44) отсутствует во **всех** статусах
  Veeqo канала Still Frozen (channel 1212612) — в API Veeqo его нет.
- #1004 в Veeqo есть ровно один раз; его выбранная дата отгрузки 2026-12-09, а
  /shipping ошибочно показывал его в **Today** (брал наш запасной срок +2 дня).

## Что сделано в /shipping

- `/api/shipping/dashboard` читает открытые заказы Still Frozen через read-only
  мост `nan-shipping/still-frozen-open-orders` и добавляет те, которых нет в
  Veeqo, как строку `needAttentionReason: "missing_in_veeqo"`
  (`sourceSystem: "shopify_only"`). Сверка по номеру заказа внутри канала
  Still Frozen — как только Veeqo импортирует заказ, строка Shopify исчезает и
  остаётся одна строка Veeqo (дублей нет). Код:
  `src/lib/shipping/still-frozen-reconcile.ts`.
- Такая строка: ярлык **Awaiting Veeqo sync**, ссылка **Open in Shopify**, нет
  кнопки покупки этикетки, нет чекбокса bulk/merge, нет гифт-этикетки.
- Выбранная покупателем дата Still Frozen (`shipDate`) теперь задаёт ship-by и
  корзину дня (#1004 → Later, 09.12).
- Каналы разделены общим `salesChannelKey` (`src/lib/sales/channel-identity.ts`,
  полоса General): Amazon / Still Frozen / NAN Health — отдельные фильтры.

## Тип Still Frozen = Frozen (решение владельца 2026-12-01)

Слова владельца: «надо, чтобы все заказы от нашего проекта шли именно сюда…
правильная фильтрация». #1004 (мини-эклеры, Frozen в названии) висел в
**Untyped**, потому что тип брался только из тегов Veeqo по товару.

Что из этого следует: весь канал Still Frozen (1212612) считается Frozen — и в
`/api/shipping/dashboard` (вкладки типов), и в `/api/shipping/plan` (тариф).
Раньше plan для не-Amazon товара без тега ставил **Dry**, то есть заморозка
могла уйти по «сухому» тарифу. Ручная отметка Set Frozen/Dry и ручной
SkuTemperatureClass по-прежнему важнее правила канала.

## Открытые вопросы

1. **Точная причина пропуска импорта не установлена.** Проверить настройку
   канала Still Frozen в Veeqo (фильтры импорта, статусы, риск-заказы) и
   квитанцию/лог синхронизации, если Veeqo её отдаёт.
2. Риск заказа MEDIUM / INVESTIGATE — пока только наблюдение; причинная связь с
   пропуском импорта **не** доказана. Риск заказа не обходим.
3. Placed-гейт: вики `still-frozen-gift-fulfillment` ведёт Still Frozen через
   Procurement, а dashboard и plan пропускают Placed-гейт для всех Shopify
   каналов. Поведение не меняли; нужно решение, если Still Frozen должен ждать
   Placed.

Связано: [[still-frozen-gift-fulfillment]], [[shipping-labels]].
