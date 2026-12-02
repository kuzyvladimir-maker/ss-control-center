# 📅 Ship Date Trick (Frozen Monday-shift)

> **Полный канон алгоритма выбора тарифа:** [shipping-rate-selection.md](shipping-rate-selection.md).

## Суть
Для холодовых Amazon-заказов (`FROZEN` и `CHILLED`) отгрузка в конце недели часто либо не даёт ни одного тарифа в разрешённом окне транзита, либо оставляет только дорогие экспресс-/субботние варианты. Сдвиг **физического дня отгрузки** (`physicalShipDate`) на следующий рабочий понедельник открывает более дешёвые (или более быстрые) будничные тарифы, при этом **дата этикетки для Amazon** (`labelDate`) не меняется (обычно сегодня; после 15:00 ET при запасе по `Ship by` — следующий рабочий день) — Late Shipment Rate не страдает.

Алгоритм автоматический для `Live`, `Summer` и `Shadow`. `Shadow` сохраняет выбор v3.5.

## Когда запускается (`plan/route.ts`)
Условия в `src/app/api/shipping/plan/route.ts`:
- `isAmazon` (включая `Merged Orders`) и `productType === "Frozen"` (то есть `FROZEN` или `CHILLED`);
- оператор не задал явный `shipDateOverride`;
- сегодня не понедельник (`dayInfo.dayName !== "Mon"`) и `effectiveShipDay` не понедельник (если планируем в воскресенье на понедельник — на *следующий* понедельник через неделю не прыгаем);
- `nextMonday = nextMondayFrom(effectiveShipDay)` (автоматически пропускает федеральные праздники США) хотя бы на 1 день раньше дедлайна (`monDeadlineDays >= 1`).

## Как котируется понедельник (в `/api/shipping/plan`)
1. Вызывается `getRatesForLaterShipDay(order, nextMonday, effectiveShipDay, newApiParcel, baseRates)` → **`POST /shipping/api/v1/rates`** с `preferred_shipment_date = "${nextMonday}T16:00:00Z"` и габаритами из нашего каталога.
2. **Проверка честности якоря (`anchorHonored` / `quoteAnchorDay`):**
   - `getRatesForLaterShipDay` сравнивает `delivery_promise_date` общих сервисов между базовой датой и понедельником (с учётом `pickupGapBusinessDays`, чтобы `Sun → Mon = 0` не считалось ошибкой).
   - Если сравнение с базовой датой сдвига не показало, делается проба `laterYmd + 1 рабочий день` (Пн против Вт): сдвиг EDD между ними означает, что дата учитывается.
   - Если Veeqo **проигнорировал** `preferred_shipment_date` (`anchorHonored = false`, доказанный баг Veeqo от 2026-10-06), EDD возвращаются **без изменения** с `quoteAnchorYmd = effectiveBusinessDay(baseYmd)`. Понедельничный кандидат отклоняется. Для базовой будущей котировки план сохраняет якорь в `quoteAnchorDay` и использует его при проверке транзита и дедлайна в обоих селекторах.
3. **Выбор лучшего тарифа понедельника:**
   - В **`Live`**, если для базового дня был доступен погодный движок, запрашивается новый прогноз и запускается `selectTempAwareRate` с тем же `summerCapDays`. При отсутствии прогноза понедельника погодный кандидат пуст.
   - В **`Summer` / `Shadow`** и при пропуске погодного движка на базовой дате запускается `selectBestRate` от `nextMonday`.
4. **Решение «Сегодня vs Понедельник» (`chooseTodayOrMonday` в `src/lib/shipping/rate-selection.ts`):**
   При валидном тарифе понедельника достаточно **любого** из трёх условий:
   1. **Сегодня нет валидного тарифа** (`!todayPick && mondayPick`);
   2. **Понедельник быстрее в транзите** (`mondayTransit < todayTransit`) **и дороже не более чем на `$3`** (`mondayPrice <= todayPrice + $3`, `FROZEN_SPEED_TOLERANCE_USD = 3`);
   3. **Понедельник более чем на 15% дешевле** (`mondayPrice < todayPrice * 0.85`, `MONDAY_SHIFT_MIN_SAVING_PCT = 0.15`), даже если транзит дольше (оба варианта уже прошли холодовой лимит и дедлайн).
   - Иначе остаётся базовый вариант.
5. Если победил понедельник, `actualShipDay` становится `nextMondayFrom(baseShipDay)`, `physicalShipDate` — `nextMondayFrom(labelDate)`. `labelDate` остаётся прежней, `shipDateTrickApplied = true`, в `notes` появляется `Shifted to Mon YYYY-MM-DD: <reason>`. Понедельничная котировка сама по себе не меняет заказ в Veeqo.

## Как применяется при покупке (в `/api/shipping/buy` и `/api/shipping/merge/buy`)
Покупка идёт через Allocation Pool, который привязан к `order.dispatch_date`, поэтому при `physicalShipDate !== labelDate` выполняется **dual-date dance**:
1. `PUT /orders/{id}` → `dispatch_date = physicalShipDate T06:59:59.000Z`.
2. Живая перекотировка `GET /shipping/rates/{allocationId}` (с ретраем пустого пула) и сопоставление через `matchLiveRate`.
3. **ДО покупки (`POST /shipping/shipments`)**: `PUT /orders/{id}` → `dispatch_date = labelDate T06:59:59.000Z`, чтобы этикетка напечаталась с датой `Label` для Amazon. Если re-quote не нашёл ставку или покупка упала, `dispatch_date` остаётся на `labelDate` (исходную дату `buy/route.ts` возвращает только после разового переякоривания и ручной `Label` при совпадающих датах).
4. `POST /shipping/shipments` (строго 1 POST, 0 retry).
5. Для одиночной покупки employee note Veeqo получает `📅 SHIP ON YYYY-MM-DD`, а папка PDF в Google Drive выбирается по `physicalShipDate`. У групп отдельный маршрут (§5.7 канона).

## Связанные файлы
- `ss-control-center/src/lib/shipping/rate-selection.ts` — `chooseTodayOrMonday`, `FROZEN_SPEED_TOLERANCE_USD`, `MONDAY_SHIFT_MIN_SAVING_PCT`
- `ss-control-center/src/lib/veeqo/client.ts` — `getRatesForLaterShipDay`, `getRatesForShipDate`
- `ss-control-center/src/lib/shipping/dates.ts` — `computeLabelDate`, `nextMondayFrom`, `pickupGapBusinessDays`
- `ss-control-center/src/app/api/shipping/plan/route.ts` — запуск и сравнение
- `ss-control-center/src/app/api/shipping/buy/route.ts` и `merge/buy/route.ts` — dual-date dance при покупке

## 🔗 Связи
- **Канон:** [Выбор ставки (канон)](shipping-rate-selection.md)
- **Часть:** [Shipping Labels](shipping-labels.md)
- **Зависит от:** [Frozen Shipping Rules](frozen-shipping-rules.md), [Timezone правила](timezone-rules.md), [Veeqo API](veeqo-api.md)

## История
- 2026-11-27 (вечер): Починен срыв Monday-shift во второй половине пятницы: `getRatesForLaterShipDay` при пустой `today`-котировке или уже перекатившемся на понедельник пятничном cutoff дополнительно проверяет сдвиг EDD на `laterYmd + 1 рабочий день` (Пн vs Вт); в `plan/route.ts` добавлен `retryIfEmptyRates` на понедельничную котировку и выровнен `baseShipDay` после 15:00 ET cutoff; `PickRateDialog` теперь открывается на `physicalShipDate` заказа, а кнопка `clear` сбрасывает и принудительную дату, пересчитывая автоматический Monday-shift.
- 2026-11-27: Документ обновлён под актуальный механизм `POST /shipping/api/v1/rates` (`getRatesForLaterShipDay` + `anchorHonored`/`quoteAnchorDay`) и правила `chooseTodayOrMonday` (нет сегодня / быстрее и ≤+$3 / >15% дешевле), а также работу в `Live` с погодой понедельника.
- 2026-10-25: Monday-shift заработал в `Live`-режиме через погодный движок; добавлена проверка `pickupGapBusinessDays` и отказ от сдвига при `anchorHonored = false` (EDD перевозчика никогда не сдвигается вручную).
- 2026-10-06: Доказан баг Veeqo с игнорированием `preferred_shipment_date` → добавлена проверка `anchorHonored` / `quoteAnchorDay`.
- 2026-06-12 (Master Prompt v3.5): Переход с `PUT dispatch_date + 800ms + GET` на новый Rate Shopping API `POST /shipping/api/v1/rates` и правила `chooseTodayOrMonday` (`$3` / `>15%`).
- 2026-05-14: Первая автоматическая реализация (тогда через временный `PUT dispatch_date → 800ms → GET` и гард `monDeadlineDays >= 1`).
