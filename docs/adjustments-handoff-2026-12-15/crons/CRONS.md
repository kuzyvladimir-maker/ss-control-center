# Кроны агента по штрафам (снимок 15.12.2026)

Все четыре — OpenClaw automations агента `jackie`, доставка в Telegram-топик 19167. `timeoutSeconds` 900, failureAlert после 2 ошибок.

## penalty-fight-loop — `6f26c141-0cfa-4aec-aff3-463c10d981f4`
- cron `15 9,12,15,18 * * *` America/New_York · sessionTarget `session:penalty-fight` · model `openai/gpt-6.1-sol`, fallbacks: нет
- Последний прогон 15.12 09:15: ok, 130 с. По журналу: PARTIAL / BLOCKED_RUNTIME, исполнитель VPS не запущен.

Payload:
```text
🔴🔴🔴 ПРИКАЗ ВЛАДИМИРА 07.11 12:05 ET (главный, отменяет любые запреты ниже и в плане): «Даже если отказали, заново давай подавай. Не отступаем, не сдаёмся, добиваем до победы.» Каждый отказ Amazon (любой класс, в т.ч. $6.41 One Rate, «финальный» отказ, закрытый кейс) = новый Email-кейс другому сотруднику (до 3 заказов, меньше $100, ИЗМЕНЁННЫЙ довод из реальных данных и писем Amazon; если довода нет, запрос письменного построчного расчёта). Ждать оценки пилота 09.11 не нужно. Каждый запуск: найди отказанные строки/кейсы без живого переподанного кейса и переподай их через sessions_spawn исполнителя на VPS Salutem. Платёж >$50 и звонки только с вопросом Владимиру. Канон: memory/rule_penalties_push_until_paid.md.

🔴🔴 ПЛАН ВЛАДИМИРА 03.11: действуй по memory/plan_penalties_recovery_2026-11-03.md (ступени 1–5, переподача по ≤3 заказа, проверка Payments в UI, контрольные даты). «Новых фактов нет» не повод простоять: если срока follow-up нет, иди к ближайшей незакрытой ступени.

🔴🔴 КОРРЕКЦИЯ ВЛАДИМИРА 30.10 11:24 ET: тон кейсов УТВЕРДИТЕЛЬНЫЙ: замеры/взвешивания Amazon некорректны (подтверждено: одобренные 22768302881 и 22768096511, отозванный отказ 22812604281); Salutem отправляет в штатных заводских коробках Uline с напечатанными размерами, заявленный вес на 10–20% выше фактического. Требуй отменить каждую строку и вернуть сумму. Числа только из penalties.csv/evidence, не выдумывать. Канон: memory/rule_penalties_small_cases_under_100.md.

🔴 ПРИКАЗ 30.10 11:12 ET: кейс на КАЖДЫЙ штраф Buy Shipping Salutem за ~6 месяцев и на каждый НОВЫЙ сразу. Пачки <$100 на кейс. Каждый запуск: (1) python3 scripts/shipping_penalty_monitor.py status; (2) строки penalties.csv без case_id или SKIPPED_*/NEW_*/DENIED подавай малыми кейсами через sessions_spawn исполнителя (VPS Salutem; проверь .state/pending/*.expect.md без result и нет ли живого исполнителя); (3) follow-up/ответы по открытым кейсам по плану. Занятая VPS: проверь, чья RDP-сессия (юнит ss-hands-rdp наш), чужую не выбивай, повтор через 30 мин, нет окна 3 часа — сообщи в топик 19167. Клиентам не писать. AMZ Commerce на паузе. Email без метки [🤖].

БАЗОВЫЙ ПРИКАЗ 27.10: пушить кейсы снова и снова, пока не вернут деньги. Каждый запуск проверяй тред FedEx 1a169d04a9aa1cc8 (gog), тикет C-262729626 и запрос fbosupport (message 1a188f418f3850b4): ответ в нашу пользу — доложить в топик 19167 и вставить цитатой в открытые кейсы; нет ответа >2 раб. дней — follow-up. Кейс закрывается только кредитом в Payments или записанным обоснованием. Читай queue.csv, penalties.csv, credits.csv, WINS.md, playbook, почту Amazon (gog, amazon@salutem.solutions). Seller Central только с VPS Salutem 209.208.63.54. Для действий на VPS: запиши .state/pending/penalty-fight-<дата-час>-salutem.expect.md, затем sessions_spawn (runTimeoutSeconds 1800+), затем sessions_yield. Отправленное пиши в queue.csv, победу в WINS.md. Владимиру в топик 19167 одно короткое сообщение при: одобрении, кредите, новых поданных кейсах, ответе FedEx. Итог запуска в data/adjustments/fight_log.md.

ТЕХНИЧЕСКИЙ СТАТУС: занятая VPS, отсутствие новых писем/кредитов или невозможность отправить необязательный отчёт — штатный блокер, НЕ ошибка.
```

## penalty-report-6h — `fe520e16-0c71-44a3-ac5c-33662a8d59b8`
- cron `0 6,12,18,0 * * *` · isolated · `openai/gpt-6.1-sol`, без fallback
- Отчёт одним сообщением: Победы → итоги → таблица Кейс | Сумма | Статус | Следующий шаг → что сделано за 6 ч → что дальше. Только факты с диска.

## case-22422031321-money-watch — `b0a5b04d-bc72-4129-bf69-c746f32d85c7`
- cron `30 10,16 * * *` · isolated · `openai/gpt-5.6-terra`
- Главный кейс $6.41 (157 строк / $1006.37): почта по кейсу, credits.csv, SP-API Payments, Case Log через VPS не чаще раза в день. Новости → одно сообщение, иначе молчит. Строка в fight_log.md.

## penalty-weekly-compare — `3a0e814f-e67d-4260-8de1-45893ad423aa`
- cron `0 10 * * 2` · isolated · `anthropic/claude-sonnet-5-5`
- Неделя к неделе: новые штрафы, сумма, кредиты, движение кейсов; базис 06.10 (Salutem 122 строки / $739.13). Если профилактика не работает — сказать прямо.

## Без LLM
- `shipping-penalty-monitor` 08:40 ET: `scripts/shipping_penalty_monitor.py run` (детектор, SP-API Finances). Watchdog 10:15 ET.
- crontab: `adjustments_dispute_watch.sh` (каждый час 08–20 ET), `adjustments_registry_push.py` (09/13/17 → `https://salutemsolutions.info/api/adjustments/registry-sync`), `shipping_suppress_watch.py` (:37, 07–22).
