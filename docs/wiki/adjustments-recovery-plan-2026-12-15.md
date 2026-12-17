# Возврат штрафов Buy Shipping: модуль вместо ручного конвейера (15–16.12.2026)

Направление принято от Джеки 15.12.2026 (пакет `docs/adjustments-handoff-2026-12-15/`).
Владелец утвердил план 16.12.2026: «давайте приступайте, делайте, полностью
реализовывайте этот свой план». Ведёт Claude в T3 (проект SS Command Center).

## Что было не так

- С начала декабря подачи стояли: крон Джеки в изолированной сессии не мог запустить
  исполнителя на VPS. 250 из 269 поданных строк без движения дольше 14 дней.
- Кредиты приходят без номера заказа: из $2,205 в Payments к строкам было привязано $1,263.
- Класс One Rate шире, чем считали: тот же штраф приходит как $6.41, $6.63 и $7.11
  (пары «лейбл → счёт» 17.78→24.19, 17.52→24.15, 17.04→24.15). 272 строки, $1,765, 51%.
- Код модуля ставил `DO_NOT_FILE` пяти классам — против приказа 07.11.

## Как устроено теперь

```
сервер OpenClaw (реестр Джеки, только чтение)
  └─ ops/adjustments/adjustments_recovery_bridge.py hourly
       → POST /api/adjustments/ledger-sync  (CSV целиком)
            ingestLedger → rebuildModel → runEngine → снимок KPI
  └─ … inbound  → POST /api/adjustments/inbound   (письма «RE: [CASE …]»)
  └─ … jobs (каждые 30 мин 08:15–20:45 ET, по одному) → POST /api/adjustments/jobs/claim → memory/vps_queue/tasks/adj-*.md
       исполнитель VPS Salutem → … report → POST /api/adjustments/jobs/:id/report
  └─ … digest   → GET /api/adjustments/digest → Telegram 19167 (18:00 ET)
Vercel cron 14:00 UTC → /api/cron/adjustments-recovery (страховка: решатель без моста)
/adjustments → «Возврат штрафов» (GET /api/adjustments/recovery)
```

Код: `ss-control-center/src/lib/adjustments/recovery/`

| Файл | Что делает |
|---|---|
| `ledger.ts` | разбор CSV, деньги в центах по правилам Decimal |
| `summary.ts` | перенос `dashboard_data.build_summary` один к одному |
| `status.ts` | разбор строки статуса Джеки в состояние, кейс, даты |
| `model.ts` | кейсы из истории строк, распределение кредитов, оценка дат подачи |
| `grounds.ts` | классы и доводы с ротацией; последний довод — построчный расчёт |
| `engine.ts` | решатель: переподача, первая подача, напоминания, потолки дня |
| `sync.ts` | база: приём реестра, пересборка, задания, снимки |
| `jobs.ts` | очередь заданий, отчёт исполнителя, разбор писем Amazon |
| `dashboard.ts`, `digest.ts` | данные панели и текст сводки |

Таблицы (Turso, только добавление): `AdjustmentLedgerPenalty`, `AdjustmentLedgerCredit`,
`AdjustmentLedgerQueueRow`, `AdjustmentLedgerSource`, `AdjustmentCase`,
`AdjustmentCaseLine`, `AdjustmentCaseEvent`, `AdjustmentCreditAllocation`,
`AdjustmentJob`, `AdjustmentKpiSnapshot`.

## Правила, зашитые в код

- Приказ 07.11: каждая отказанная строка с номером заказа получает переподачу
  новым Email-кейсом со следующим доводом; ≤3 заказа и <$100. Проверяет тест.
- Приказ 30.10: первые подачи пачками <$100, до 15 строк One Rate.
- «Выиграно» — только кредит в Payments. Распределение: CREDIT_TX → письмо Amazon со
  списком заказов → метка кейса → заказ из очереди → сумма одобренного кейса (PROBABLE)
  → пакет одинаковых кредитов (PROBABLE). По PROBABLE-строкам не переподаём, а
  просим у Amazon список заказов.
- Потолки: 8 новых кейсов и 15 напоминаний в день.
- Один POST, ноль повторов: неизвестный результат → `UNKNOWN_RESULT`, только чтение.
- Подача засчитывается только с номером кейса из Case Lobby и скриншотом.
- Первые 3 подачи — stop-before-submit; форма уходит на проверку (`REVIEW`),
  `POST /api/adjustments/jobs/:id/approve` переводит в боевую отправку.
- Только Salutem (store1). AMZ Commerce на паузе.
- Форма Seller Support («My issue is not listed») требует поле «What steps have you taken
  already?» — текст в `AdjustmentJob.stepsTaken`, мост кладёт его в `bodies/adj-<id>.steps.txt`
  (найдено первым прогоном исполнителя 16.12). Потолки дня считаются по времени ET.
- Отмена задания (`POST /api/adjustments/jobs/:id/cancel`) освобождает его строки для решателя.

## Проверка

- `node --import tsx --test src/lib/adjustments/__tests__/recovery-*.test.ts` — 12/12.
  Тест сверки запускает Python-версию Джеки на снимке 15.12 и требует совпадения
  до цента (замена теста `test_live_salutem_known_values` с закреплёнными 422 строками).
- Ручной прогон: `node --env-file=.env --import tsx scripts/adjustments-recovery-sync.ts <папка с CSV>`.

## Цифры на 16.12.2026 (живой реестр)

Начислено $3,492.84 (560). Вернули в Payments $2,205.42 (63.1%). Подтверждённо
привязано $1,160.17, вероятно (пакеты) $897.40, без привязки $147.85.
Отказы к переподаче $474, не подано $486, одобрено без денег $207.
Решатель в первый день поставил 8 переподач и 15 напоминаний.

## Кто что ведёт

| Участок | До 22.12 | С 22.12 |
|---|---|---|
| Реестр SP-API | детектор Джеки | детектор Джеки (7 дней параллельно), затем модуль |
| Решения, тексты, сроки | модуль (задания) + кроны Джеки | модуль; нешаблонные ответы — T3 |
| Почта amazon@salutem.solutions | Джеки | физически у Джеки; мост пересылает в модуль |
| Работа на VPS Salutem | исполнитель Джеки по `vps_queue` | то же, по заданиям `adj-*` |
| Отчёт владельцу | report-6h | сводка 18:00 ET + панель /adjustments |

## Открыто

- Профилактика One Rate (решение владельца): учесть ожидаемую доплату в выборе тарифа
  или перейти на упаковку FedEx. Около $430 в месяц.
- Почта на сервере требует окружения gog Джеки; если `inbound` пишет «почта
  недоступна», Джеки добавляет пересылку из своего `adjustments_dispute_watch.sh`.
