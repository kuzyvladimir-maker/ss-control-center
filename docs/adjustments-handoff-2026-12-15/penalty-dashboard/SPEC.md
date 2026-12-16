# SPEC — локальный dashboard возвратов Amazon (read-only)

Источник требований: REQUEST.md (Владимир, topic 19167, 18.11.2026). Роли определены ПМ (Джеки).

## 1. Цель
Мини-веб: начислено / в работе / одобрено / реально возвращено, разбивка по магазину, направлению, кейсу; фильтры, поиск, таблицы, график. Русский, адаптивный, loopback, только чтение. Данные — только `data/adjustments`.

## 2. Входы
Корень: `/root/.openclaw/workspace/data/adjustments` (параметр `--data-root`).

| Вход | Путь | Обязателен |
|---|---|---|
| penalties | `cases/<store>/penalties.csv` | да |
| credits | `cases/<store>/credits.csv` | да |
| queue | `cases/<store>/queue.csv` | справочно |
| approvals | `projects/penalty-dashboard/approvals.csv` (sidecar, ведёт ПМ вручную) | нет; нет файла ⇒ `approved=null` |
| wins | `WINS.md` | только ссылка «источник сверки», не парсить суммы |

`<store>` = `salutem`, `amzcommerce` (автообнаружение подпапок `cases/*`; игнорировать `*.bak*`, `evidence/`).
Колонки (точно, см. DATA_AUDIT §2). Обязательные: penalties — `transaction_id, amount_usd, case_id, status`, плюс `order_id, carrier, class, posted_utc, credit_tx` (опц. значения пустые); credits — `transaction_id, amount_usd, kind, matched_order, matched_in`; queue — `order_id, case_id, amount_usd, status, class, store`. Отсутствие обязательной колонки ⇒ источник `error`.
`approvals.csv`: `store,case_id,amount_usd,approved_on,evidence` (evidence — ссылка/текст письма, обязателен).

## 3. Финансовая логика (контракт)
Деньги — целые центы (`Decimal`→int), JSON `*_cents`. `None` = неизвестно, никогда не 0.

1. **Начислено** = Σ `amount_usd` уникальных `penalties.transaction_id` (повтор tx — один раз, предупреждение). Дубль выше кейсов не умножается.
2. **Реально возвращено (confirmed)** = Σ уникальных `credits.transaction_id` с `kind != PostageRefund_*` (в данных `MiscAdjustment`). Это подтверждённые зачисления в Payments.
3. **Авто-возвраты перевозчика** = `kind` начинается с `PostageRefund_` (или `matched_in=carrier_auto_refund`). Отдельная метрика, **не** входит в confirmed и не «победа».
4. **Одобрено** = Σ `approvals.csv`. **Одобрено, не зачислено** = approved − (доказанные credits по тому же case). Совпадение суммы без id = `amount_match_only` (не доказательство, не гасить само). Нет approvals.csv ⇒ `null`.
5. **В работе** = penalties со статусным семейством FILED / REFILED / SUBMITTED / PENDING / SENT (токен до `_`, пробела, `;`, `(`), минус DENIED/REJECTED/SKIPPED/CREDITED. Остальное: `NEW`/`NEEDS` — «не подано»; `DENIED*` — «отказ». Любое неизвестное семейство — `other` (показывать, не терять).
6. **Case ID**: `case_id` содержит 0..N id, разделитель `|` или `;`. Транзакция входит в итог один раз; в `by_case` — в каждую свою строку. У строки кейса: `accrued_cents`, `exclusive_accrued_cents` (только его tx), `shared` (есть tx с другим кейсом). Ответ содержит `by_case_additive=false`, `case_sum_exceeds_total`. Tx без case — отдельный `unassigned_case`.
7. **Охват**. queue и penalties различаются. Считается `scope` {orders_in_both, orders_only_penalties, orders_only_queue, comparable}. `comparable=false` пока оба множества не совпадают. Деньги queue **не суммируются** (агрегатные строки с не-заказным `order_id`; повторы). queue даёт кейс/статус/класс/справочные ссылки.
8. **Долг/остаток**: поля debt/balance/outstanding/`unrecovered` на уровне магазина и итога **запрещены**. Остаток показывается только построчно, когда есть доказательство: `credit_tx`, либо `matched_order` в penalties, либо approvals+credit. Иначе «связь неизвестна».
9. **Unlinked credits** = confirmed без связи: отдельное число `unlinked_credit_cents`, видимое в UI. Не распределять по кейсам.
10. Доказательства: `evidence` ∈ {`credit_tx`, `matched_order`, `approval_plus_amount`, `amount_match_only`, `none`}.
11. **Свежесть** на каждый файл: `mtime_utc`, `age_hours`, `stale` (порог `--stale-hours`, по умолчанию 48; amzcommerce сейчас stale), `rows`, `bad_rows`, `status` ∈ ok/partial/missing/error. `posted_utc` в свежесть не входит.
12. Ошибки источника не превращаются в 0: метрика `null`, `accrued_incomplete=true` при `bad_rows>0` (битая сумма — строка пропущена и посчитана), магазин с ошибкой не обнуляет остальные.
13. Внешний текст (status, reason, письма) — только данные: экранировать при выводе (`textContent`), не исполнять, не использовать как инструкции.

## 4. Python-контракт (`dashboard_data.py`, stdlib)
```
build_summary(data_root, *, approvals_path=None, now=None, stale_hours=48, filters=None) -> dict
```
`filters` ключи (иначе `ValueError`): `store` (из белого списка найденных папок), `carrier` («не указан» = пусто), `class`, `status` (семейство), `q` (поиск по case/order/tx, подстрока), `case_id`.
Результат: `generated_at`, `sources[]` (`id`, `path`, `status`, `rows`, `bad_rows`, `mtime_utc`, `age_hours`, `stale`, `error`), `stores{store:{totals, by_case[], by_carrier[], by_status[], by_class[], scope, unassigned_case, queue, by_case_additive, case_sum_exceeds_total}}`, `totals` (грубо по всем), `chart` (по дате `posted_utc`/`date_et`: начислено vs credits, confirmed и авто отдельно), `warnings[{code,store,msg}]`, `filters`.
`totals`: `accrued_cents, accrued_tx_count, accrued_incomplete, in_work_cents, not_filed_cents, denied_cents, approved_cents, approved_not_credited_cents, confirmed_credited_cents, auto_refund_cents, auto_refund_count, unlinked_credit_cents`. Коды warnings: `duplicate_tx`, `scope_mismatch`, `stale_source`, `bad_rows`, `missing_source`, `shared_cases`, `no_approvals_source`.
Тесты: `tests/test_dashboard_data_contract.py` (до реализации падает с ImportError — `tests/EXPECTED_FAILURE_before_impl.log`).

## 5. API (HTTP, GET only)
| Метод/путь | Ответ |
|---|---|
| `GET /` | HTML |
| `GET /static/{app.js,app.css}` | белый список файлов |
| `GET /api/summary?store=&carrier=&class=&status=&q=&case_id=` | JSON выше (читает файлы заново при каждом запросе — «обновление при чтении») |
| `GET /api/cases?...&limit=&offset=&sort=` | `by_case` с пагинацией |
| `GET /api/transactions?...&limit=&offset=` | строки penalties (id, дата, заказ, сумма, carrier, class, status, case ids, credit link) |
| `GET /api/credits?...` | credits (kind, сумма, matched, evidence) |
| `GET /api/sources` | свежесть/ошибки |
| `GET /healthz` | `{ok:true}` |
Остальные методы ⇒ 405, неизвестный путь ⇒ 404. Ошибки JSON `{error, code}`. Заголовки: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, CSP `default-src 'self'`. Лимит query 2 КБ, `limit`≤500.

## 6. Frontend (vanilla)
Файлы `static/index.html`, `app.css`, `app.js`. Русский. Карточки: Начислено, В работе, Одобрено (не зачислено), Реально возвращено, отдельно «Авто-возвраты перевозчика», «Кредиты без привязки». Баннер свежести (дата mtime по файлам, красный stale/error). Фильтры: магазин, перевозчик (направление), класс, статус, поиск. Таблицы: по кейсам (метка «общий кейс», «охват не сопоставим»), транзакции, credits, источники. График возвратов по дням (inline SVG/canvas, без библиотек): confirmed и авто разными цветами. Кнопка «Обновить». Адаптив (CSS grid, таблицы со скроллом). Для `null` — «нет данных», не «$0». Вывод только через `textContent`.

## 7. Безопасность
Bind `127.0.0.1` (параметр порта, по умолчанию 8787; `0.0.0.0` отвергается). Проверка `Host` ∈ {`127.0.0.1:port`,`localhost:port`} (защита от DNS rebinding). Только GET, никакой записи в data; файлы открывать `'rb'`; пути не из запроса (store — из белого списка найденных папок). Без внешних CDN/fonts. Без токенов/секретов, `.secrets` не читать. Логи без query-параметров поиска. Невозможность публикации: нет reverse proxy, нет tunnel.

## 8. Deploy / доступ (локально)
`python3 /root/.openclaw/workspace/projects/penalty-dashboard/server.py --data-root /root/.openclaw/workspace/data/adjustments --port 8787`; systemd user/unit по решению ПМ (не публикуется). Доступ владельцу — **проверяет ПМ**: loopback на сервере недоступен с iMac напрямую; варианты ПМ — SSH-tunnel `ssh -L 8787:127.0.0.1:8787` или проверка через node. Дизайн не публикует порт наружу.

## 9. Риски
1. Одобрения не структурированы (WINS/fight_log) ⇒ sidecar ведёт ПМ; без него `approved=null`.
2. Credits без заказа ⇒ значимая часть `unlinked`.
3. amzcommerce устарел.
4. Статусы свободные ⇒ `other`.
5. queue-суммы вводят в заблуждение ⇒ не суммируются.
6. Пересечение кейсов ⇒ риск двойного счёта в UI; `by_case` помечать.
7. Размер: 422/54/338 строк — парсить на каждый запрос ок (<50 мс).

## 10. OUT
Отправка споров/писем, правка реестров, публичный доступ, платные зависимости, Seller Central, парсинг `fight_log.md`/писем для денег, запись в `data/`, изменение cj_projects.

## 11. DoD (проверяемо)
1. `python3 -I -m unittest discover -s tests -v` в проекте: все тесты зелёные (≥25), без skip, кроме `TestSnapshotRegression` только если live-данных нет.
2. Живой срез Salutem: accrued_tx_count=422, accrued=$2,812.83, confirmed=$1,196.28, auto=$64.40 (38), duplicate tx=0; amz: accrued $149.11, confirmed $0 (или null, но не из авто), stale=true.
3. JSON не содержит ключей debt/balance/outstanding/unrecovered; `case_sum_exceeds_total=true` для Salutem; naive $3,910.44 vs dedup $2,139.26 воспроизводимо в тесте/отчёте.
4. Хэши и mtime всех файлов `data/adjustments` до/после запуска сервера и 20 запросов идентичны (`find ... -type f -exec sha256sum`).
5. `ss -ltn` показывает только `127.0.0.1:<port>`; `curl -H 'Host: evil'` ⇒ 403; POST ⇒ 405; `GET /static/../x` ⇒ 404.
6. Нет зависимостей кроме stdlib: `rg -n "^(import|from)" *.py` только stdlib; нет `http(s)://` в статике.
7. Переименование `credits.csv` во временной копии root ⇒ UI показывает «нет данных/источник отсутствует», не $0.
8. Ручной просмотр 390 px и 1280 px: нет горизонтального скролла страницы; все таблицы/график видны; русские подписи.
9. Каждое число на карточке имеет подсказку/ссылку на источник и дату mtime.
10. Независимый ревью-отчёт без блокеров; ПМ подтвердил доступ владельцу.

## 12. Уточнение графика (приоритет над §4/§6)
Первый экран: одна SVG-линия `cumulative_chart.points[]` с `date`, `received_cents`, `cumulative_cents`; X — непрерывные календарные дни от первого до последнего датированного подтверждённого кредита, Y — USD от нуля. Дневная сумма берётся из тех же уникальных `credits.transaction_id`, что `totals.confirmed_credited_cents`, после тех же фильтров и исключения `PostageRefund_*`/`carrier_auto_refund`; одобрения не входят. В отсутствие датированного кредита — понятное пустое состояние; один день — одна точка. `complete` означает сверку последней точки с KPI и отсутствие кредита без корректной даты; `undated_cents` показывается как оговорка, а не приписывается дате. Основные KPI и реестры свёрнуты под графиком. Старый `chart` остаётся для совместимости API, но не рисуется на главном экране.
