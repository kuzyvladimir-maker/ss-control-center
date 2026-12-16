# PLAN — 18.11.2026

| Шаг | Кто | Артефакт | Проверка |
|---|---|---|---|
| 1. Аудит и SPEC | проектировщик (готово) | SPEC.md, DATA_AUDIT.md, tests/ | тесты падают ImportError |
| 2. Реализация `dashboard_data.py` до зелёных контрактных тестов | Codex Sol | dashboard_data.py | `python3 -I -m unittest discover -s tests -v` |
| 3. `server.py` + static, API по SPEC §5 | Codex Sol | server.py, static/* | curl-проверки DoD 5 |
| 4. Независимый ревью (не автор) по SPEC §11 и тестам, sha-проверка data | ревьюер | REVIEW.md | DoD 1–9 |
| 5. Запуск loopback, доступ владельцу | ПМ (Джеки) | RUN.md, ссылка/туннель | DoD 10 |
| 6. Sidecar approvals.csv (из WINS: $70.51, $111.37, $58.11, $32.85 — вручную сверить) | ПМ | approvals.csv | evidence заполнен |

Порядок: 2 → 3 → 4 → 5; шаг 6 параллельно. Исправления ревью — тем же кодером, повторный ревью. Не менять контрактные тесты без записи причины ПМ. Команда проверки сумм: `python3 -I audit_tools/audit.py`.
