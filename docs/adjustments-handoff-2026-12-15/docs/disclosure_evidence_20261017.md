# Раскрывал ли Amazon/Veeqo условие упаковки для FedEx One Rate — доказательства (17.10.2026)

Собрано read-only: ничего не куплено, ничего не отправлено, Seller Central и iMac не трогались. Секреты не выводились.

## ИТОГ

**Вывод: Amazon публично говорил обратное. «Не раскрыли условие FedEx-упаковки» сказать можно, и даже сильнее: Amazon прямо писал, что своя коробка допустима.**

- Официальная справка Amazon «FedEx shipping services and restrictions» (G201276510): «You can use your own packaging, as long as the volume aligns with the corresponding small, medium, large, and extra-large box restrictions».
- Модератор Amazon KJ_Amazon на форуме (2025): «Sellers are not required to use FedEx-branded packaging when purchasing One Rate shipping services.»
- Прямого условия «One Rate требует фирменную упаковку FedEx» в публичных документах Amazon Buy Shipping / Veeqo НЕ найдено. Оно есть только у FedEx (Service Guide), на который Amazon отсылает через общую фразу «Third-Party Service Terms apply».
- Позиция Jewel (17.10, чат по кейсу 22422031321) противоречит справке Amazon и сообщениям его же модератора.

Осторожности (чтобы не соврать):
1. Мы не видели экран покупки в Veeqo и сырой ответ Veeqo по этим заказам. Что именно Veeqo показывал пользователю SSCC на экране, не проверено (SSCC покупает через API, UI Veeqo при покупке не показывается).
2. У Amazon есть контраргумент: BSA «Third-Party Service Terms apply... You are responsible for reviewing and complying with them» и «Rate Disclaimer: FedEx shipping quotes are estimates only». Формально отсылка к правилам FedEx в договоре есть.
3. Справка G201276510 снята 17.10.2026; дата последней правки страницы на ней не указана. Что именно было на ней в период 17.05–12.10.2026, не доказано (нужен Wayback/архив или скрин Amazon).

## 1. Публичные документы Amazon / Veeqo

### 1.1 Amazon: справка «FedEx shipping services and restrictions» — раскрытие ОБРАТНОЕ
URL: https://sellercentral.amazon.com/help/hub/reference/external/G201276510 (снято 17.10.2026 ~12:30 ET через серверный браузер, без логина)

Дословно:
> "The following restrictions apply to FedEx One Rate:
> When choosing a FedEx One Rate shipping method, there are two ways to see a FedEx One Rate quote and ship the item.
> You can use a FedEx flat-rate envelope, pack, box or tube. Refer to the FedEx One Rate website to order these items. FedEx One Rate will show as an available service when the package dimensions input (Length–Width–Height) exactly match one of the FedEx One Rate standard sizes as outlined in the table below.
> You can use your own packaging, as long as the volume aligns with the corresponding small, medium, large, and extra-large box restrictions in the table below."

> "If you are using your own box, ensure your package meets the following volume and weight criteria.
> Extra small (XS) Between 0 and 168 / Small Box Between 169 and 420 / Medium Box Between 421 and 650 / Large Box Between 651 and 1100 / Extra Large Box Between 1101 and 2200 (cubic inches), 50 lb or less"

Применительно к нашим коробкам (ULINE): 11x8x6 = 528 куб. дюймов, 10x8x8 = 640 — обе попадают в «Medium Box (421–650)», то есть подходят под правило Amazon «своя коробка».

Там же, что Amazon может привести в свою защиту:
> "Rate Disclaimer: FedEx shipping quotes are estimates only. Final rates may differ based on the actual package characteristics and FedEx terms."
> "FedEx reserves the right to adjust shipping charges when they weigh and measure your shipment at their facility."

### 1.2 Amazon: официальное объявление (News_Amazon), 30.04.2024
URL: https://sellercentral.amazon.com/seller-forums/discussions/t/25b476b7-d0c2-49eb-9c29-5d827d18b486 («Update to FedEx shipping methods on Amazon Buy Shipping», время поста по HTML 2024-04-30 16:34 UTC)

Дословно:
> "With FedEx One Rate, you can: Select a package size from one of the flat rate boxes, envelopes, packs, and tubes offered by FedEx, or bring your own box. Provide the dimensions of your box and we'll calculate the volume into a One Rate package type (small, medium, large, or extra-large). Packages must be under 50 lb and envelopes must be under 10 lb."

> "As long as your package dimensions are within the One Rate package type range, One Rate shipping options will be available to you for predictable shipping costs that don't require calculating."

Из комментариев в той же ветке (пользователь): «So, how do we know what FedEx box size to use? When we see this option it just says "FedEx One Rate" with no package size noted.» — подтверждает, что на экране покупки пакет не указывался.

### 1.3 Amazon: модератор KJ_Amazon, ветка «FedEx One Rate periodically being applied as not One Rate»
URL: https://sellercentral.amazon.com/seller-forums/discussions/t/6fd6d2d0-f9dd-487a-ad51-defe2dbdff16 (ветка от 2025-08-21; ответ KJ_Amazon в тот же период, «a year ago»)

Дословно:
> "Sellers are not required to use FedEx-branded packaging when purchasing One Rate shipping services. With FedEx One Rate, you can provide the dimensions of your box and we'll calculate the volume into a One Rate package type (small, medium, large, or extra-large). Packages must be under 50 lb and 2200 cubic inches to qualify for FedEx One Rate."
> "The most common reason I have seen for large FedEx carrier adjustments is that the original shipping label was purchased with dimensions/weights that qualified for One Rate but the carrier-audited information was not under 50 lb and 2200 cubic inches, and the shipment was charged at a different service rate."

### 1.4 Amazon: модератор KJ_Amazon, ветка «FedEx shipping adjustment theft...AGAIN!!!!»
URL: https://sellercentral.amazon.com/seller-forums/discussions/t/7834f9f6-c923-4c0e-9cc3-9ff86119f02b (ветка от 2025-07-07, ответ ~2025-08-25)

Продавец: «I saw something that said FedEx OneRate requires using their packaging, but ABSOLUTELY NO WHERE in the Amazon Buy Shipping pages does it say anything about that.» Ответ KJ_Amazon, дословно:
> "Sellers are not required to use FedEx-branded packaging when purchasing One Rate shipping services. With FedEx One Rate, you can provide the dimensions of your box and we'll calculate the volume into a One Rate package type (small, medium, large, or extra-large). Packages must be under 50 lb and 2200 cubic inches to qualify for FedEx One Rate."

Оговорка: это форум, пост модератора Amazon, не договор. Но это официальный представитель Amazon с меткой _Amazon.

### 1.5 Amazon: «Buy Shipping Services - Terms and Conditions» (на него ссылалась Jewel)
URL: https://sellercentral.amazon.com/help/hub/reference/external/G200672320 (снято 17.10.2026)
В тексте НЕТ слов про упаковку, One Rate, FedEx-brand. Есть общие положения, которые Amazon использует против нас:
> "You are purchasing delivery and related services you request ... from third parties and not from Amazon."
> "We reserve the right to adjust charges after they are initially posted to reflect adjustments by the applicable carrier or other service provider. We may limit or disallow services in our discretion."
> "Third-Party Service Terms apply. Your purchase and use of delivery and related services are also subject to the policies, terms, conditions, and other agreements between you and the applicable carrier or other service provider. You are responsible for reviewing and complying with them."
Ссылка «FedEx Terms and Conditions» ведёт на https://www.fedex.com/en-us/service-guide.html (то есть фирменное условие FedEx доходит до нас только по ссылке, без упоминания в тексте Amazon).

### 1.6 Amazon: «Carrier shipping correction charges»
URL: https://sellercentral.amazon.com/help/hub/reference/external/GD5FDC7MGAZMWTA4
Причины коррекции перечислены: неверные габариты/вес, неверный адрес возврата, «Unqualified item: The carrier determined that a shipping service was purchased for a product that does not qualify for that shipping service», «Differences between Amazon Buy Shipping and Carrier Rates». Про «упаковка не FedEx для One Rate» нет. Пункт «Unqualified item» — единственное место, под которое Amazon может подвести свою позицию (но он про товар, не про коробку). Оговорка Amazon: «You are responsible for any carrier shipping corrections caused by incorrect label information.» — наши габариты были верными (Jewel: «FedEx's measured dimensions matched the dimensions you entered»).

### 1.7 Veeqo
- Справка Amazon про Veeqo https://sellercentral.amazon.com/help/hub/reference/external/GPW2UV7N2KW2GZHD: Veeqo «offers Amazon's Buy Shipping rates for all of your orders». Про One Rate и упаковку ничего.
- help.veeqo.com: поиск не нашёл статьи про FedEx One Rate / требование упаковки (найдены только общие: Amazon Overview https://help.veeqo.com/en/articles/7238349-amazon-overview, Troubleshoot Missing Services https://help.veeqo.com/en/articles/6492145-troubleshoot-missing-services-and-being-unable-to-ship). Сами эти две статьи содержимым не вычитаны, вывод «нет» — по поисковой выдаче; помечено как НЕ исчерпывающее.
- veeqo.com/integrations/fedex упоминалась в поиске, но это про привязку собственного аккаунта FedEx; не вычитана.

Проверено и НЕ найдено прямого условия «One Rate требует упаковку FedEx» в: справке G201276510, G200672320, GD5FDC7MGAZMWTA4, GPW2UV7N2KW2GZHD, форумных постах Amazon (1.2–1.4), developers.veeqo.com (п. 2).

## 2. Veeqo API: что отдаёт котировка

Источники: https://developers.veeqo.com/rate-shopping-api/operations/get-rates/ и https://developers.veeqo.com/guides/ship-amazon-orders/ (прочитано 17.10.2026). Эндпоинт POST /shipping/api/v1/rates («Retrieve available shipping rates for a shipment without creating an order», carrier «currently Amazon Shipping V2»).

Поля котировки `quotes[]`: `carrier`, `carrier_nice_name`, `service_name`, `rate_id`, `total_charge`, `base_rate`, `currency_code`, `delivery_date`, `own_account`, `meets_delivery_promise`, `protected`, `protections` (CLAIMS_PROTECTED / OTDR_PROTECTED), `charges[]` (price, charge_id, charge_title, charge_type), `service_id` (например USPS_PTP_GAH), `shipping_service_options[]` (key/label/type/values: только дополнительные услуги вроде подтверждения доставки). Верхний уровень: `remote_shipment_id`, `request_token`, `expires_at`.

**Поля, сообщающего о требовании упаковки (package type / remarks / restrictions), в документированной схеме НЕТ.** Единственный намёк на ограничения: «No rates returned — Invalid addresses, unsupported destination, or carrier restrictions → check unavailable_quotes in the response» (для случая, когда котировок нет вовсе).
Запрос принимает один `parcel`: weight, weight_unit, length/width/height, dimension_unit. Типа упаковки в запросе нет, Veeqo/Amazon определяют категорию One Rate по объёму сами (это согласуется с п. 1.1–1.3).
Не проверено: реальный сырой ответ Veeqo для наших заказов (см. п. 3).

## 3. SSCC

Код: /tmp/ssccsrc/lib/shipping/order-parcel.ts, /tmp/ssccsrc/lib/veeqo/client.ts (getRatesForShipDate, строки ~300–380, normalizeV1Quote ~260).

- SSCC запрашивает тарифы так: POST /shipping/api/v1/rates, `parcels = [{weight (oz), weight_unit:"oz", length, width, height (in), dimension_unit:"in"}]`, размеры из нашего каталога/PackingProfile (коробка ULINE); поля «тип упаковки» в запросе нет. Название сервиса берётся из `quote.service_name` (поле `title`/`short_title`), тариф `total_charge`. `carrier`=`amazon_shipping_v2`.
- Следствие: SSCC честно передал Veeqo/Amazon реальные габариты ULINE-коробки, и Amazon сам вернул и продал One Rate для них. Комментарий в order-parcel.ts: при неверных габаритах «FedEx 2Day One Rate vanished» — то есть Veeqo/Amazon выдают или скрывают One Rate именно по габаритам (подтверждает, что выбор делался на основании размера коробки, а не бренда).
- В SSCC нет разбора никаких «remarks/packaging» полей — они в ответе Veeqo не документированы.
- Read-only эндпоинт SSCC с котировками Amazon/Veeqo: **НЕТ**. В каталоге MCP SSCC (47 инструментов, https://salutemsolutions.info/api/mcp, через skills/sscc/scripts/sscc_client.py list) есть только `walmart_label_rates` (Walmart, не наш случай) и `amazon_order_get`/`amazon_orders_list` (без котировок), `carrier_track`. Покупка Veeqo-лейбла в MCP не представлена. Сырой ответ по FedEx 2Day One Rate снять не удалось.
- Прямой вызов Veeqo API (POST /shipping/api/v1/rates по существующему неотгруженному заказу — это котировка, не покупка) не делал: это не SSCC и выходит за выданные рамки. Если нужен сырой ответ с тем, что видит SSCC, — отдельное разрешение. Ключ `.secrets/veeqo_api.env` существует.

## 4. FedEx: официальное правило One Rate про упаковку

FedEx Service Guide 2026: https://www.fedex.com/content/dam/fedex/us-united-states/services/Service_Guide_2026.pdf (скачан 17.10.2026, текст извлечён pdftotext)
- Раздел «FedEx One Rate®» (стр. 46): «FedEx One Rate, a flat rate pricing option, is available for qualifying U.S. shipments in FedEx packaging.»
- Раздел Terms and Conditions, определения (стр. 146): «“FedEx One Rate” is a pricing option for FedEx shipments ... Shippers are required to use FedEx packaging and the following FedEx U.S. shipping services: FedEx First Overnight, FedEx Priority Overnight, FedEx Standard Overnight, FedEx 2Day A.M., FedEx 2Day, and FedEx Express Saver. To qualify for FedEx One Rate pricing, FedEx envelopes must weigh 10 lbs. or less, and FedEx paks, boxes, and tubes must weigh 50 lbs. or less.»
- Там же (стр. ~146): «Rates and service quotations by our employees and agents are based upon information you provide, but final rates and service may vary based upon the shipment actually tendered and the application of these terms and conditions.» и (стр. ~148, строка 13692 текста): котировки платформ автоматизации «are estimates and will be based upon information provided by you».

Страница fedex.com One Rate https://www.fedex.com/en-us/shipping/one-rate.html (прочитана 17.10.2026):
> "You need to use packaging that's eligible for FedEx One Rate. Great news: You can pick from a variety of boxes, envelopes, and more."
> «Choose your free packaging to get started» (список только FedEx-упаковок: Envelope, Extra Small/Small/Medium/Large/Extra Large Box, Pak, Tube).
> "Yes, if the maximum cubic volume, weight, or thickness ... exceeds its packaging type limits, as determined by FedEx, a shipment will be rated as a FedEx One Rate box based on the package's overall cubic volume."
Утверждение «The only time you have to use FedEx packaging is when you use FedEx One Rate» (FedEx FAQ) пришло из пересказа поисковика; на странице https://www.fedex.com/en-us/shipping/faqs.html в вычитанном тексте этой фразы не нашёл — в доказательства не берём.

Итог по FedEx: правило у FedEx написано прямо и однозначно (цитаты Jewel настоящие, стр. 46 и 146). Это правило FedEx для прямых клиентов FedEx; Amazon в собственной справке (п. 1.1) утверждает, что для Buy Shipping разрешена своя коробка по объёму. Это и есть конфликт «правило FedEx vs обещание Amazon».

## Что использовать / чего избегать в претензии

Можно честно говорить:
- Справка Amazon G201276510 и пост News_Amazon от 30.04.2024 прямо разрешают «own packaging»/«bring your own box» для One Rate; наши коробки 528 и 640 куб. дюймов — в диапазоне «Medium Box».
- Два ответа KJ_Amazon (форум, 2025): «Sellers are not required to use FedEx-branded packaging».
- В публичных документах Amazon/Veeqo условия «только фирменная упаковка FedEx» нет; оно только у FedEx и в Amazon не воспроизведено.
- Jewel (17.10) процитировала правило FedEx, но не справку Amazon; её позиция противоречит справке Amazon, KJ_Amazon, а также письмам Vidhya S. (13.10) и Sandy (15.10) про rate-quote mismatch.
- Вопрос к Amazon: если фирменная упаковка обязательна, почему Amazon продаёт эту опцию по габаритам своей коробки и почему справка говорит «You can use your own packaging»?

Нельзя утверждать:
- «Veeqo/Amazon нигде не упоминали FedEx» — упоминание правил FedEx через «Third-Party Service Terms apply» и ссылку на Service Guide есть.
- «Мы видели, что показывал Veeqo на экране покупки» — не видели; SSCC покупает через API.
- Что справка G201276510 содержала этот текст именно в период 17.05–12.10.2026 (нужен архив/скрин).

Что стоит добавить: веб-архив справки G201276510 (web.archive.org) на даты 2026-05..2026-10; скрин страницы для приложения к претензии (сделан текст, скрин не снимался); при желании — котировка Veeqo по неотгруженному заказу для подтверждения, что в ответе нет поля упаковки.
