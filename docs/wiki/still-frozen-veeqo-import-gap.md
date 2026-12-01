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

- storeId строк Still Frozen / NAN Health в /shipping = `still-frozen` /
  `nan-health` — те же id, что в глобальном фильтре магазинов
  (`src/lib/store-filter/shopify.ts`).

## Тип товара Still Frozen во вкладках /shipping (2026-12-01)

Владелец: #1004 (мини-эклеры) висел в **Untyped**, «надо, чтобы все заказы от
нашего проекта шли именно сюда… правильная фильтрация».

Причина: тип брался только из тегов Veeqo по товару, а у товаров Still Frozen
и у служебной строки кулера SF-DLV их нет.

Как теперь (уточнение CMO: в полном каталоге Still Frozen есть и chilled,
поэтому канал сам по себе температуру **не** определяет):

- Температура берётся из канона конкретного товара — метаполя Shopify
  `custom.temp` (`frozen` / `chilled` / …). Мост
  `still-frozen-order` / `still-frozen-open-orders` отдаёт его как
  `product.temp` (read-only, выкачено на сервер 2026-12-01).
- SF-DLV (`SF delivery code`) — служебная строка: получает самый строгий класс
  реальных товаров заказа и только когда все они известны.
- Тег Veeqo и ручной класс (Set Frozen/Dry, SkuTemperatureClass) важнее канона.
- Нет `custom.temp` у товара → строка остаётся Untyped (не угадываем).
- Расчёт тарифов (`/api/shipping/plan`) **не менялся** — это вне поручения о
  видимости. Короткая попытка «весь канал = Frozen» в plan (коммит 985a05c1e)
  откатана.

## Открытые вопросы

1. **Точная причина пропуска импорта не установлена.** Проверить настройку
   канала Still Frozen в Veeqo (фильтры импорта, статусы, риск-заказы) и
   квитанцию/лог синхронизации, если Veeqo её отдаёт.
2. Риск заказа MEDIUM / INVESTIGATE — пока только наблюдение; причинная связь с
   пропуском импорта **не** доказана. Риск заказа не обходим.
3. Тарифы: `/api/shipping/plan` для не-Amazon товара без тега Veeqo ставит
   **Dry**. Для Still Frozen это может дать «сухой» тариф на заморозку. Канон
   `custom.temp` уже доступен через мост; переключать plan на него — отдельное
   решение владельца (денежные тарифы).
4. Placed-гейт: вики `still-frozen-gift-fulfillment` ведёт Still Frozen через
   Procurement, а dashboard и plan пропускают Placed-гейт для всех Shopify
   каналов. Поведение не меняли; нужно решение, если Still Frozen должен ждать
   Placed.

Связано: [[still-frozen-gift-fulfillment]], [[shipping-labels]].

## Обновление 2026-12-01 (полоса General)

- #1005: Джеки проверяет в Veeqo, почему заказ не импортировался, и подтянет
  его штатным импортом, без ручного создания. Запрос уже отправлен из полосы
  General, дублировать не нужно. Пометку «Awaiting Veeqo sync» оставляем.
- Где покупать этикетки Still Frozen. Магазин на тарифе Shopify Basic, поэтому
  страховка Shopify до $200 не действует: она требует Grow+ и Shopify Payments.
  Защита Amazon Buy Shipping / A-to-z распространяется только на заказы с
  Amazon. Получается, что Veeqo и Shopify Shipping дают одинаковую базовую
  страховку перевозчика. Порчу заморозки при опоздании не покрывает ни тот,
  ни другой. Пока покупаем через Veeqo. Переход на покупку в Shopify Admin,
  как у NAN, — только по решению владельца.
