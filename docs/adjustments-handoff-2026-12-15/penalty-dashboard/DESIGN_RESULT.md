# DESIGN_RESULT

Готово: `SPEC.md`, `DATA_AUDIT.md`, `PLAN.md`, `audit_tools/audit.py`, `tests/test_dashboard_data_contract.py`, `tests/EXPECTED_FAILURE_before_impl.log`. Продуктового кода нет.

Ключевые цифры Salutem (18.11): начислено $2,812.83 (422 уникальных tx, дублей нет); подтверждено MiscAdjustment $1,196.28 (16); авто-возвраты $64.40 (38); одобрено не зачислено по WINS 14.11 $272.84 (не проверено). Наивная сумма по кейсам $3,910.44 против уникальных $2,139.26. queue.csv ($45,794.46 «сумма») непригоден для денег. AMZ Commerce устарел (октябрь), подтверждённых кредитов нет, авто $2.17.
Запрет: penalties − credits = $1,616.55 не долг (разный охват).
Проверка: `cd /root/.openclaw/workspace/projects/penalty-dashboard && python3 -I -m unittest discover -s tests -v` (сейчас падает ImportError — ожидаемо); `python3 -I audit_tools/audit.py`.
Решения ПМ: нужен ли sidecar approvals.csv (рекомендую да), способ доступа владельцу (SSH-туннель), порт 8787.
