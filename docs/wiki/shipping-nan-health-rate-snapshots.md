# NAN Health (Shopify): live rates on /shipping (2026-10-26)

**Problem.** Shopify's `shippingLabelPurchase` API returns no list of rates and
cannot buy FedEx. The Shopify admin "Buy shipping label" page shows all of
them. For order #1374 the cheapest was FedEx Ground Economy at $6.98.

## Owner rules

- **No iMac.** The collector must not use the owner's browser on the iMac and
  must not poll it. It runs on our server, with its own session in the NAN
  Shopify admin.
- **On demand only.** It runs when the owner presses "Обновить" on the card,
  or once when a new NAN order appears.
- **Nothing is bought here.** The owner buys in Shopify.

## API

All paths are under `/api/shipping/nan-rates`.

| Call | Who | What it does |
|---|---|---|
| `POST /api/shipping/nan-rates` | collector | Sends `{captured_at, orders:[{order_name:"#1374", shopify_order_id, dest:{city,state,country}, package:{l,w,h,in,weight_lb}, rates:[{carrier,service,price_usd,eta_text,cheapest,fastest}]}]}`. Keeps the **latest** snapshot per order, so an older capture never overwrites a newer one. A snapshot newer than the refresh request clears that request. |
| `GET /api/shipping/nan-rates?orders=1374,…` | card | Returns the latest snapshot per order. |
| `POST /api/shipping/nan-rates/refresh {order}` | "Обновить" button | Sets `refreshRequestedAt`. |
| `GET /api/shipping/nan-rates/pending` | collector | Lists `{order_name, shopify_order_id, refresh_requested_at}`, oldest request first. |

**Collector auth.** The collector sends the header `x-nan-rates-secret`, whose
value is the env `NAN_RATES_SECRET` (at least 16 characters, set in Vercel).
The proxy lets that secret through for the two collector calls only, the POST
and the pending read. Every other call needs the normal login or API token.

**Storage.** One row per order in the `NanRateSnapshot` table. It was created
by `scripts/turso-migrate-nan-rate-snapshot.mjs`. The older one-off
`ShippingRateSnapshot` table is kept but unused.

## Card ("Тарифы", NAN orders only)

- Rates from cheapest to dearest, with Media Mail last.
- Carrier filter: FedEx, UPS, USPS, DHL.
- The cheapest rate is highlighted green, the fastest in blue.
- Snapshot age, e.g. "3 мин назад". After 30 minutes the block turns grey and
  is marked "устарел".
- "Обновить" queues a refresh.
- "Купить в Shopify" opens `admin.shopify.com/store/1bndby-p8/orders/<id>`. When
  the Shopify order id is unknown, it opens the order search instead.

## Code

- `src/lib/shipping/nan-rates.ts` and its test
- `src/lib/shipping/nan-rates-auth.ts`
- `src/app/api/shipping/nan-rates/**`
- `src/proxy.ts`
- `src/app/shipping/page.tsx`

## Live collector (2026-10-26, 02:10 ET)

**Script.** `scripts/server/nan_rates_http.py` in the repo. It runs from
`/root/.openclaw/workspace/scripts/` on the server and uses only HTTP: no
browser and no iMac.

**How it works.**
1. It reads the open, unfulfilled NAN orders through the official Admin API,
   using the NAN app's client credentials. It gets each order's address and
   total weight.
2. For each order it replays the admin's internal `FetchShippingRates` call.
   Jackie captured the template once and stored it with the cookies and the
   csrf token in `.secrets/nan_shopify_session.json`. The template keeps the
   captured label id and swaps in the order's destination and weight. Shopify
   returns that order's rates; a test with a different address and weight gave
   a different, correct set.
3. It posts the rates to `/api/shipping/nan-rates`.

**Auth.** The `JACKIE_API_TOKEN` bearer, the same one the other server scripts
use. It also sends `x-nan-rates-secret` once that secret exists in Vercel.

**Schedule (server crontab).**

| Tag | When | What |
|---|---|---|
| `NAN_RATES_PENDING` | every 2 min | Only the orders where "Обновить" was pressed |
| `NAN_RATES_ALL` | :03, :18, :33 and :48 | All open NAN orders, so snapshots stay under 30 min |

The log is `/var/log/nan-rates.log`.

**Session expiry.** If Shopify answers 401 or 403, the script posts a single
alert to Telegram topic 135, guarded by a flag file. Rates then stop
refreshing until the session is renewed by logging into the NAN admin again
and updating `.secrets/nan_shopify_session.json`.

**Known limits.**
- The package is the captured 12x10x6 box; the weight is the order weight
  plus 0.5 lb.
- For international orders, the customs HS code and origin come from the
  template, because the app has no `read_products` scope.

## Buying NAN labels from the Command Center (2026-10-26, evening)

Since API 2026-07 Shopify has an official `shippingLabelPurchase` mutation
([guide](https://shopify.dev/docs/apps/build/orders-fulfillment/order-management-apps/purchase-shipping-labels)).
It replaces the old "no purchase API" note at the top of this page.

**What it needs.**
- Inputs: `fulfillmentOrderId`, `shippingDatetime` (must be in the future),
  `totalWeight`, `packageInfo.customPackage {weight, dimensions, type}`,
  `preferredRateSelection {carrierCode, serviceCode}` and `notifyCustomer`.
- Shopify answers asynchronously, `PENDING_PURCHASE` → `PURCHASED` /
  `PURCHASE_FAILED`. The result's `shippingLabels` carry `trackingInfo` and
  the `shippingDocuments` LABEL PDF url.
- **FedEx is not supported** by the mutation. Of the 7 NAN orders
  #1372–#1378, 3 went FedEx; those stay a Shopify-admin buy.

**Probed without buying.**
- The NAN app has `write_orders` and `write_merchant_managed_fulfillment_orders`.
- A call on a CLOSED fulfillment order (#1378) with a past date returned the
  business error `FULFILLMENT_ORDER_INVALID`, not an access error. So the
  app-only token may use the mutation.
- Whether the shop's Shopify Shipping terms and billing let it actually buy
  is unknown until the first real purchase. That purchase happens only on
  the owner's word.

**Rate codes.** The admin's internal `FetchShippingRates` returns
`carrierCode`/`serviceCode` for every rate (e.g. `ups_shipping`/`93` UPS
Ground Saver, `usps`/`GroundAdvantage`, `fedex`/`fedex_ground_economy`). The
collector now forwards them as `carrier_code`/`service_code`, and
`normalizeNanRates` keeps them.

**Code.**
- `src/lib/shipping/nan-shopify-buy.ts` (+ test): token, find order, purchase
  once, poll.
- `src/app/api/shipping/nan-buy/route.ts`: `POST` buys, `GET ?order=` reads
  the state of the last purchase, `GET ?config=1` reports whether the
  credentials are set.
- Card: when the rate can be bought this way, "Buy label" buys here in one
  click (the confirm popup was removed on 2026-11-29), and tracking and PDF
  come back like any other order (Drive, auto-print, a bought
  `ShippingPlanItem`). FedEx, or a rate without codes, shows "Buy in Shopify"
  and opens Shopify admin (without the server bridge; see 2026-11-29 below).
- The card always shows "In Shopify pick: carrier · price · box · weight"
  with a Copy button.

**Duplicate guard.**
1. Shopify first: an OPEN fulfillment order and no tracking number, so a
   label bought anywhere blocks.
2. A per-order lock row, `Setting nan_label_buy:<order>`, is written BEFORE
   the mutation. If that write fails, nothing is bought.
3. The mutation is sent once. An unknown outcome is recorded as `unknown`
   and never re-sent. Only a synchronous refusal or `PURCHASE_FAILED`
   (nothing bought) frees the order.

**Deep link to the Shopify label page.** None exists. The working page is
`/shipping_labels/purchase/<uuid>`, a session the "Create shipping label"
button creates. Order-id routes redirect to /orders. Checked in the server
browser, read-only.

**Not active yet.** Vercel needs `NANHEALTH_SHOP`, `NANHEALTH_CLIENT_ID` and
`NANHEALTH_CLIENT_SECRET`, the same values as the server's
`.secrets/shopify_nanhealth_app.env`. The Claude Code guard refused writing
them, so the owner or Jackie sets them. Until then the page keeps opening
Shopify admin.

## Живой мост, перекотировка за 1–2 с и покупка любого перевозчика (2026-11-29)

> Эта секция заменяет ограничения выше: «FedEx только в админке Shopify» и
> «тарифы обновляются в течение ~2 мин». Сборщик и снапшоты остаются как
> запасной путь.

### Серверный мост `nan-shipping-bridge`

- **Где.** `https://mcp.salutem.solutions/nan-shipping/` → systemd-сервис
  `nan-shipping-bridge.service` на сервере, порт `:8798`.
- **Как берёт тарифы.** Только HTTP, без браузера и без iMac: тот же
  внутренний вызов админки `FetchShippingRates` (GET), что и у сборщика, но
  синхронно, на конкретный заказ, с переданными коробкой, весом и датой
  отправки.
- **Самовосстановление.** Если Shopify ответил `401`/`403`/`404` (сменился
  hash запроса или протух CSRF-токен), мост сам перечитывает свежий hash и
  CSRF из сессии админки и повторяет **чтение** тарифов. Это касается только
  чтения; покупка никогда не повторяется (см. ниже).

### Перекотировка на карточке

`POST /api/shipping/nan-rates/refresh` принимает
`{ order, shopifyOrderId?, package?: { l, w, h, weight_lb }, shipDate?: "YYYY-MM-DD" }`.

| Ответ | Что делает `/shipping` |
|---|---|
| `{ ok: true, live: true, snapshot }` — мост ответил (обычно 1–2 с) | Сразу подставляет свежий снапшот на карточку; если выбранный ранее тариф выпал из списка, выбор сбрасывается на самый дешёвый. |
| `{ ok: true, live: false, refreshRequestedAt, bridgeError? }` — мост недоступен | Ставит заявку сборщику (как раньше), перечитывает снапшот через ~2,5 мин и показывает короткое предупреждение с `bridgeError`. |

Перекотировка запускается:
- после **Save** в `Edit package` (новые габариты и вес) — для NAN в режиме
  Shopify Veeqo больше **не** перекотируется, единственный источник тарифов —
  Shopify;
- при смене **`Ship`** на карточке NAN (у Shopify одна дата отправки, поэтому
  вместо пары Amazon `Label` + `Ship` показывается одно поле `Ship`; ручная
  дата подсвечивается синим, во время запроса крутится спиннер);
- кнопкой **`Refresh rates`** и при смене **`Ship date`** в окне
  «Shopify rates». В окне также видны текущая коробка и вес
  (например, `12×10×8 in · 5 lb`) и вкладки перевозчиков: `All`, `FedEx`,
  `UPS`, `USPS`, `DHL` и любые другие, которые вернул Shopify
  (`DHL eCommerce`, `DHL Express` и т. п.).

### Покупка любого перевозчика из Command Center

`GET /api/shipping/nan-buy?config=1` → `{ configured, bridgeConfigured, supportsAllCarriers }`.
Когда `supportsAllCarriers = true`, кнопка **`Buy label`** покупает **любой**
тариф Shopify прямо в Command Center. Ссылка **`Open in Shopify`** остаётся на
карточке и в окне тарифов как запасной выход.

`POST /api/shipping/nan-buy` получает
`{ orderNumber, shopifyOrderId, carrierCode, serviceCode, carrier, service, price, pkg, shipDate, destCountry, items, etaText, product, qty }`.
`items` — все строки заказа (`{ productTitle, sku, quantity }`), по ним
строится короткое имя товара; `etaText` — срок доставки выбранного тарифа, по
нему оценивается EDD. `product` и `qty` оставлены для обратной совместимости.
Маршрут выбирается на сервере:

| Тариф | Как покупается |
|---|---|
| США: UPS / USPS / DHL | Официальная мутация `shippingLabelPurchase` с `shippingDatetime` из `shipDate` |
| FedEx и любые международные | Серверный Shopify Admin Bridge (`/buy-admin`) |

Для обоих путей действуют одни и те же защиты:
1. проверка в Shopify, что у заказа ещё нет этикетки;
2. блокировка заказа в Turso **до** покупки (если запись не удалась — ничего
   не покупается);
3. **один POST, ноль повторов**: неизвестный результат записывается как
   `unknown` и проверяется только чтением;
4. ценовой порог: если живая цена ушла от показанной на карточке, покупка
   отклоняется.

После покупки: трек-номер и PDF возвращаются на карточку, PDF сохраняется в
Google Drive в папку дня `shipDate`, этикетка уходит на автопечать DYMO,
ручная дата `Ship` у купленного заказа очищается. Ответ:
`{ ok, state: "bought", tracking, trackingUrl, carrier, service, price, labelUrl, pdfBase64, driveFileId, driveError, shipDate, edd }`.

### Быстрая покупка через админку, реальный PDF и покупка в один клик (2026-11-29)

- **Fast Admin Buy (развёрнуто и проверено на сервере).** `scripts/server/nan_admin_buy.py`
  переведён на событийные ожидания (без слепого 25-секундного ожидания тарифов до выбора
  коробки и без 12-секундной паузы, когда коробка/вес/дата не менялись; live dry-run `#1449`
  прошёл за **11,8 с** вместо ~50 с). После покупки мост забирает настоящий термо-PDF 4×6
  (`%PDF-`) через `ShippingLabelsDocumentCreate` (3-уровневый фолбэк: перехват ответа →
  прямой HTTP с кэшируемым хешем → JS-клик по Polaris-кнопке печати; live-проверка на `#1453`
  дала 8 610 байт `%PDF-`). PDF загружается в Google Drive
  `Shipping Labels / MM Month / DD / Shopify` (папка дня `shipDate`) и при включённом
  `Print: auto-open` автоматически открывается в новой вкладке.
- **Один клик и массовая покупка (`Buy selected`).** `Buy label` на `/shipping`
  покупает сразу, без браузерного окна подтверждения — так же, как Amazon и
  Walmart. Заказы NAN со свежим тарифом теперь выбираются чекбоксами и покупаются
  пачкой кнопкой `Buy selected (N)` (последовательно, 1 запрос на заказ, ноль
  повторов; все купленные PDF объединяются в одну ленту печати).
- **Кнопка `Open / Print PDF` на купленной карточке и защита модального окна.**
  Модальное окно результата (`BuyReportDialog`) больше не закрывается случайным
  кликом мимо окна. На каждой купленной карточке NAN (и в отчёте, если PDF не
  вернулся сразу) есть прямая ссылка `/api/shipping/nan-label-pdf?order=…` — она
  забирает настоящий PDF 4×6 через мост (`POST /fetch-pdf`), автоматически
  догружает его на Google Drive при отсутствии и сразу открывает в браузере.
- **Коробка/вес и устаревшие тарифы на карточке.** Ячейка `PACKAGE` для NAN
  показывает актуальные `weight_lb` и `L×W×H` из снапшота Shopify (а не только
  план Veeqo, из-за чего раньше оставалось «Set weight/size»); `EditPackageDialog`
  предзаполняет поля из `nanPkg`, пропускает запись в Veeqo (`skipVeeqo: true`)
  и сразу обновляет карточку с живым пересчётом тарифа. Если тарифы на карточке
  устарели, рядом с предупреждением есть прямая кнопка `Refresh rates` в один клик.
- **Короткие имена в Drive.** PDF называется по сводке всего заказа, например
  `2x Magnesium + 1x Vit C + 2x Vit D3-K2 + 1x Omega-3 -- 6.pdf`. Правило:
  [Label PDF Filename Format](label-filename-format.md).
- **Окно результата.** Для NAN показывает купленную коробку и вес
  (`6×6×6 in · 2.5 lb`) и EDD (или срок тарифа) из самой покупки, а не из
  плана Veeqo. Если PDF не сохранён на Drive, предлагает скачать его из Shopify,
  а при наличии байтов PDF — кнопку `Open PDF`.

Если `supportsAllCarriers = false` (мост не настроен), действует прежнее
правило: через API покупаются только тарифы с кодами Shopify и не FedEx,
остальные — кнопкой `Buy in Shopify`.

### Автообновление тарифов, профиль коробки, сортировка и прокрутка отчёта (2026-11-29)

- **Автообновление при открытии `/shipping` и по `Refresh`.** В режиме Shopify
  заказы NAN в состоянии `ready_to_buy` без снапшота или с устаревшим снапшотом
  перекотируются в фоне (не больше 4 запросов одновременно) на общую `Ship date`.
  Без ручного выбора карточка берёт самый дешёвый тариф; после свежего ответа с
  коробкой и тарифом, который можно купить, активны чекбокс и `Buy label`.
  Повторный `Refresh` останавливает прежний проход, а заказ с незавершённым
  запросом второй раз не запрашивается. На карточке применяется только ответ на
  последний запрос по заказу, поэтому фоновый ответ не перетирает только что
  сохранённую коробку или новую дату.
- **Коробка и вес для одинаковых заказов.** Перекотировка и обе покупки (одна
  этикетка и `Buy selected`) передают `packingSignature`, а для заказа из одной
  строки без подписи — `sku`. Если для заказа ещё нет своей коробки, сервер
  сам берёт сохранённую по этим ключам (`PackingProfile` / `SkuShippingData`).
  После подтверждённой покупки коробка и вес сохраняются под тем же ключом для
  следующих таких же заказов NAN (`src/lib/shipping/nan-saved-package.ts`).
- **Сортировка `Product name`** учитывает весь состав заказа и не зависит от
  порядка добавления в корзину: одинаковые многотоварные заказы стоят рядом
  (`src/lib/shipping/product-sort.ts`). Срочные заказы по-прежнему сверху.
- **Окно результата покупки** (`BuyReportDialog`) ограничено `max-h-[85vh]`:
  заголовок с `X`, счётчики и кнопка `Close` закреплены, список купленных и
  неудачных заказов прокручивается.

**Код (UI):** `src/app/shipping/page.tsx` — `nanApiBuyable`,
`requestNanRefresh`, `changeOrderShipDate`, `NanShopifyRateDialog`, NAN-ветка
`buyOne`.

### Тарифы перестали приходить: самоблокировка, прокси MacBook, вылет сессии (2026-12-11)

**Симптом.** Карточки NAN висят в `Shopify: updating…` / «Shopify rates are
being refreshed», тарифов нет (#1487 DDP в Канаду, #1488). Последний снапшот
сборщика — 2026-12-01 19:02, последний ответ `/quote` — 2026-12-03 10:53 (502).

**Причины, по порядку слоёв (OpenClawHelper):**
1. **Самоблокировка.** Cron `NAN_RATES_PENDING` запускал сборщик под
   `flock -n /tmp/nan_rates.lock`, а `nan_shipping_service` внутри берёт тот же
   файл (`fcntl.flock LOCK_EX`) → процесс ждёт сам себя. Запуск от 05.12 15:40
   висел шесть дней; за ним стояли 12 потоков `nan-shipping-bridge`, поэтому и
   живые `/quote` с карточки не завершались. **Исправлено:** cron теперь берёт
   отдельный `/tmp/nan_rates_cron.lock` и `timeout 600`. Перед снятием замка
   `nan-shipping-bridge.service` перезапущен, чтобы старые запросы из очереди
   (в т.ч. возможные покупки) не выполнились спустя дни.
2. **Прокси только через MacBook.** `nan_admin_buy.py` ходил в
   admin.shopify.com только через `127.0.0.1:1082` (`macbook-socks-shopify`),
   а MacBook офлайн → `ERR_PROXY_CONNECTION_FAILED` при каждом обновлении
   сессии. **Исправлено:** выбирается живой SOCKS (1082, иначе iMac 1081).
3. **Сессия админки вылетела.** Профиль `browser-profiles/nan-macbook`
   разлогинен (accounts.shopify.com). Автолечение (`--refresh-session`) только
   обновляет cookies и не умеет входить заново. Вход по паролю + коду из почты
   один раз прошёл до экрана «Review your security settings», но сессия не
   закрепилась; после этого Shopify для аккаунта сразу запускает passkey и не
   предлагает пароль. **Открыто:** передано Джеки.
4. Попутно: в `nan_shopify_login.py` была ошибка `set(code_ids())` (float) —
   исправлена; рабочий `GOG_KEYRING_PASSWORD` лежит в `.secrets/gog_cron.env`
   (значение в `/root/.bashrc` устарело, почта с кодами не читалась).

**Про API (проверено интроспекцией Admin GraphQL 2026-10, приложение NAN).**
Запроса тарифов на этикетки в публичном API нет: есть только
`shippingLabelPurchase` (покупка по заранее известным `carrierCode/serviceCode`)
и чтение `shippingLabel`. Список тарифов Shopify отдаёт только внутренним
`FetchShippingRates` админки, поэтому для тарифов нужен вход в админку.

**Пока сессии нет:** `Buy in Shopify` на карточке открывает заказ в админке
Shopify в браузере владельца, там тарифы видны как обычно.

#### Решение владельца и восстановление (2026-12-11, вечер)

Слова владельца: «Надо делать не через MacBook, а через iMac, который у меня
на работе стоит. Старенький iMac 2012… он стационарный, он включён… можно
поставить, чтобы он не уходил в спящий режим»; «На том iMac залогинен как раз
Shopify… если наш командный центр не работает, мы именно на том iMac и
покупаем лейблы».

Что из этого сделано:
- **Выход в Shopify — только рабочий iMac.** Это `Vladimirs-iMac` (iMac13,2,
  macOS 12.7.4, tailnet `vladimirs-imac`, тот же внешний адрес, что у
  сотрудников). На сервере `workimac-socks-shopify.service` (SOCKS
  `127.0.0.1:1083`, `ssh -D` под `amazon@`), `nan_admin_buy.py`:
  `PROXY_PORTS = (1083,)`. MacBook из цепочки убран.
- **iMac не засыпает.** `pmset` уже стоял `sleep 0` (экран гаснет через
  15 мин, по журналу 23 дня без сна). Дополнительно LaunchAgent
  `~/Library/LaunchAgents/com.salutem.keepawake.plist` (`caffeinate -i -s`,
  без sudo) — `PreventSystemSleep = 1`.
- **Сессия берётся из Chrome на рабочем iMac** (профиль `Profile 16`, в нём
  открыта админка NAN). `scripts/server/nan_session_from_workimac.py`:
  копия cookies во временную папку → отдельный невидимый Chrome через `open`
  (в сеансе рабочего стола Chrome сам расшифровывает свои cookies, связку
  ключей мы не читаем) → DevTools-туннель → cookies в профиль
  `nan-macbook` → `--refresh-session` = `REFRESH_OK` → копия удаляется.
  Запуск по `ssh` без `open` не работает: вне сеанса рабочего стола cookies
  не расшифровываются.
- **Автовосстановление.** Cron `NAN_SESSION_GUARD` каждые 10 минут:
  `xvfb-run … nan_session_from_workimac.py --if-flag`. Действует только когда
  сервис поднял `data/nan_rates_session_expired.flag`; после успеха снимает
  флаг и пишет в топик 135. Если не вышло — одно предупреждение
  (`nan_session_restore_failed.flag`). Старый флаг от 03.12 снят: пока он
  лежал, новые тревоги о вылете сессии не отправлялись.

**Проверка на проде:** #1487 (Winnipeg) — DHL eCommerce $20.92 / 7 дн.,
DHL Express $38.75 / 1 дн.; #1488 (Ashkelon) — DHL Express $56.12 / 2 дн.;
`POST /api/shipping/nan-rates/refresh` для #1488 — `live: true` за 1,7 с.
