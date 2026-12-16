# Результат реализации — 18.11.2026

**Код готов к независимому ревью и решению ПМ о локальном доступе.** Служба не оставлена работающей; данные `data/adjustments` не менялись.

## Артефакты

- `dashboard_data.py`: read-only CSV, Decimal→центы, дедупликация tx, разделение подтверждённых credits и авто-возвратов, семейства статусов, общий/исключительный охват кейса, ссылки по `credit_tx`/`matched_order`, свежесть, ошибки и фильтры.
- `server.py`: GET API, whitelist статики, loopback-only, Host allowlist, JSON-ошибки, заголовки безопасности, лимит запроса и пагинации.
- `static/index.html`, `app.js`, `app.css`: русский адаптивный UI, карточки, кейсы, транзакции, credits, источники, график; все внешние данные выводятся через `textContent`.
- `export_snapshot.py`: необязательный частный HTML-снимок без сетевых ресурсов.
- `RUN.md`: запуск, обновление, снимок.

## Проверки и выводы команд

`python3 -I -m unittest discover -s tests -v` → **28 tests, OK**, без skip. Повторный запуск `-q` после последних изменений → **28 tests, OK**.

`node --check static/app.js` и `python3 -m py_compile dashboard_data.py server.py export_snapshot.py` → exit 0.

Временный HTTP-сервер на случайном loopback-порту: `/`, `/static/app.js`, `/static/app.css`, `/api/summary`, `/api/cases`, `/api/transactions`, `/api/credits`, `/api/sources`, `/healthz` → все **200** с `Cache-Control: no-store` и CSP. POST → **405**; `Host: evil` → **403**; `/static/../x` и неизвестный API → **404**; неизвестный параметр и `limit=501` → **400**; URL длиннее 2 КБ → **414**. Временный процесс остановлен.

Живой срез: Salutem `accrued_tx_count=422`, `accrued_cents=281283`, `confirmed_credited_cents=119628`, `auto_refund_cents=6440`, `auto_refund_count=38`; AMZ Commerce `accrued_cents=14911`, `confirmed_credited_cents=0`, `auto_refund_cents=217`, `auto_refund_count=4`. У Salutem `case_sum_exceeds_total=true`, `scope.comparable=false`; AMZ источники помечаются устаревшими. Список credits без связи вынесен отдельно, queue не входит в итоговые суммы.

До и после запуска сервера и **20 дополнительных GET `/api/summary`** для всех 1246 файлов `data/adjustments` сравнивались SHA-256 и `mtime_ns`: `SOURCE_UNCHANGED True 1246`.

`python3 export_snapshot.py --output /tmp/penalty-dashboard-snapshot-test.html` → файл 439048 байт создан. Chromium headless выполнил рендер на 390 и 1280 px, возврат 0, снимки `/tmp/penalty-dashboard-390.png`, `/tmp/penalty-dashboard-1280.png`; ручная визуальная приемка ПМ/ревьюером ещё нужна.

## Ограничения для ревью

- `approvals.csv` отсутствует: `approved_cents=null`, а не придуманное 0. При совпадении только суммы контрактный тест требует нижнюю оценку `approved_not_credited_cents=0`; модель дополнительно возвращает `approved_not_credited_max_cents` и `approved_not_credited_uncertain=true`, а UI показывает диапазон. Совпадение не считается доказательством связи (`amount_match_only`).
- При фильтре по штрафам credits оставляются только при связи через `credit_tx`/`matched_order`; это **срез связанного**, не общий Payments. Непривязанные кредиты видны в общем срезе.
- Финальный визуальный осмотр, независимое ревью и настройка доступа владельцу не выполнялись этой реализацией; это шаги ПМ/отдельного ревьюера.

Дополнительная проверка: `python3 server.py --bind 0.0.0.0` завершился с ошибкой `Разрешён только --bind 127.0.0.1`; в `static/*` нет `http://` или `https://`.
