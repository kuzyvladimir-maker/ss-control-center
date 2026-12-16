# Adjustments — журнал побед (Amazon возвращает штрафы)

Правило: каждую победу записываю сразу, с механизмом. Закрытие строки — только по кредиту в Payments (SP-API financialEventId).

| Дата | Аккаунт | Кейс | Сумма | Механизм | Доказательство |
|---|---|---|---|---|---|
| 29.09.2026 | Salutem | 22167316661 | $848.82 | живой чат: «подайте measurement dispute в FedEx по audited scan data», пачка с цифрами и трекингами, противоречие с отказом по соседнему кейсу; FedEx исправил 6 из 6 (ось аномальна) | queue.csv |
| 06.10.2026 | Salutem | 22413026541 | $32.95 | email-кейс; заказ 113-4569927-0296232 (Amazon Business, адрес выдал Amazon). Строка $25.50 Address Correction + вес 10→13 lb при тех же габаритах. FedEx rerate полностью, вернули всё | cases/salutem/evidence/case_22413026541_amazon_credited_20261006_1335.txt, financialEventId jn7w13u-HDm7q7RupneTr-lqCVCY-YDFe9yYSS16B5A |

## Выводы
- Победа 06.10 — НОВЫЙ класс: Address Correction на адресе, который выдал сам Amazon (Business-заказ). Вес растёт на 30% при тех же габаритах, но кейс выиграл даже с этой частью. Прежний тезис «вес +10–50% = 0 побед» теперь не абсолютный.
- Искать: другие строки с Address Correction / Amazon-supplied address, особенно Amazon Business заказы. Подавать с формулой кейса 22413026541.
| 02.11.2026 (кредит, MiscAdjustment 17:51 UTC) | Salutem | 22853142011 | $38.46 | новый email-кейс на 6 заказов по $6.41, одобрен 30.10; кредит подтверждён в financialEvents | credits.csv tx OO3h56BlUC8d4Xl2ctkFKFIK_6cS488Vn3Z0per0t78 |
| 02.11.2026 (кредит, MiscAdjustment 17:51 UTC) | Salutem | 22833436891 | $51.28 | goodwill-кредит; сверено по сумме | credits.csv tx ejQ35yCKsbAzNFQZIggzboYnoLeTUZ_JaDkUw2HWYoM |
- 2026-11-10: кейс 22910969751 ОДОБРЕН, $25.64 (4x $6.41), кредит ждём до 11.11 (gmail 1a1c455f09b22dcf). Пруф: письмо Amazon 02:22 ET.
- 2026-11-10 10:30 ET: КРЕДИТ получен 4x $6.41 = $25.64 (MiscAdjustment, 09.11 17:52Z) = кейс 22910969751. Сверено по сумме и числу строк.
- 2026-11-10: кейс 22709963511 — goodwill $58.11 одобрен (заказ 112-7997953-3692264), кредит через 7-14 дней; спор по import tax $676.79 (18 tx) на эскалации. Пруф: gmail 1a1c70ff60536a25.

## Сверка 14.11.2026 12:2x ET (по credits.csv, SP-API, Salutem)
Зачислено на баланс (MiscAdjustment) всего **$1,196.28**; из них в этом журнале раньше не было:
| Дата | Аккаунт | Кейс | Сумма | Механизм | Доказательство |
|---|---|---|---|---|---|
| 02.11.2026 | Salutem | 22674711821 (import taxes) | $58.11 | кредит по ранее поданному кейсу; сверено по сумме | credits.csv, 2026-11-02 58.11 |
| 09.11.2026 | Salutem | 22910969751 | $25.64 | 4x $6.41 (уже записано строкой выше) | credits.csv |
| 13.11.2026 | Salutem | 23124651751 и др. (19 FedEx One Rate) | $121.79 | общий кредит по письмам Amazon 12.11; сверено по сумме | credits.csv tx 5udulHerhNkZEoRK |
| 13.11.2026 | Salutem | 23189730751 | $19.23 | 3x $6.41, письмо Amazon 12.11; сверено по сумме | credits.csv tx cJupHujyIGwPgqrIZosrQibDpoexNynEFmZY1Z5tZm4 |
Итого по годам: 29.09 $848.82 + 06.10 $32.95 + 02.11 $58.11+$51.28+$38.46 + 09.11 $25.64 + 13.11 $121.79+$19.23 = $1,196.28.
Не победы (авто-возвраты перевозчика): 31 строка, $49.11. Одобрено, но НЕ зачислено: $70.51 (22768302881), $111.37 (22768096511), goodwill $58.11 (22709963511), $32.85 (возврат этикетки 112-4463011-3061819).

## 24.11.2026 — новый пакет кредитов, связь с кейсом требует подтверждения

- Payments SP-API зафиксировал 136 `MiscAdjustment` по $6.41, всего **$871.76** (12:25:10–12:26:19 UTC). Все строки записаны в `cases/salutem/credits.csv` как `AMBIGUOUS`: у Payments нет order ID.
- Сумма кратна спорному классу $6.41. В реестре кейса 22422031321 открыто 130 строк этого класса на $833.30; поэтому пакет является сильным, но не полным доказательством его частичного/смешанного погашения. Не присваивал кредит отдельным штрафам до письменного решения или Case Log.


## 2026-11-26 — $66.87 received, attribution pending

Live Payments API: MiscAdjustment $66.87, posted 17:19:01Z; transaction `lrBHtiwpkvcEgGLtHyoR0-uXsCTYYXTUtVzm_2cEkh4`. Read back in credits.csv as AMBIGUOUS (no order). Matches the amount of case 23508621021, but not yet verified as that case’s refund. No case closed; UI reconciliation blocked by another worker’s screen lease.

## 2026-11-27 — $66.87 verified, case 23508621021

- Amazon case 23508621021 (reply 23.11 16:44 ET): dispute valid, one-time credit $66.87 for order 114-8570287-3594616 (FedEx 383412302640), Account Balance Adjustment, covers all shipments on the case.
- Payments Transaction View (VPS UI, 27.11): 11/26/2026 Released, Other, Shipping Charge Adjustment, $66.87, no order ID. SP-API tx `lrBHtiwpkvcEgGLtHyoR0-uXsCTYYXTUtVzm_2cEkh4` now matched in credits.csv; penalties.csv row CREDITED. Evidence: `cases/salutem/evidence/pf_20261127_*`.
- Not a win yet: case 23021643501 ($19.23, approved 24.11) — credit exists only inside the unattributable 6.41 batch.


## 2026-11-29 — атрибуция $12.82 внутри ранее учтённых $121.79

- Кейс23124362911, ответ18.11: заказы114-1103213-9005021 и113-9437167-7241061 одобрены по$6.41; Amazon прямо указал включение в общий кредит$121.79.
- Payments UI29.11:11/13 Released Other Shipping Charge Adjustment$121.79; credits.csv tx`5udulHerhNkZEoRK-elNlPZJxsxlzOX0a8pBBNT6w0Y`. Обе строки penalties.csv CREDITED, запись кредита помечена PARTIAL_CONFIRMED.
- Это уточнение распределения старого кредита, **не новые деньги**; $12.82 повторно к общей сумме не прибавлять. Пруфы:`evidence/pf20261129_1515_reconcile23124362911.png`,`evidence/pf20261129_1515_payments121.79-verified.png`. $871.76 остаётся AMBIGUOUS.


## 2026-11-30 — полная атрибуция ранее учтённых $121.79

- Письмо Amazon Karthik R. от12.11 (gmail1a1d062dc8bb0589, кейс22911326721) прямо перечисляет19 заказов, включённых в общий кредит$121.79; отдельно исключает13 остающихся в споре заказов.
- Payments VPS UI30.11:11/13 Released Other Shipping Charge Adjustment$121.79; credits.csv tx`5udulHerhNkZEoRK-elNlPZJxsxlzOX0a8pBBNT6w0Y`. Все19 сопоставлены с письменным списком;17 ранее непомеченных строк/$108.97 теперь CREDITED, прежние2/$12.82 сохранены.
- Это уточнение старого кредита, **новые деньги $0.00**. В частности, заказы из23021643501 и23144139271 уже входили в этот кредит; отдельные$19.23 повторно не считаются. $871.76/$70.51 остаются неатрибутированными.
- Доказательства: `cases/salutem/evidence/pf20261130_1515_payments12179-verified.png`, `pf20261130_1515_old-1a1d062dc8bb0589.txt`, `media/pf20261130-1515/attribution12179.json`.
