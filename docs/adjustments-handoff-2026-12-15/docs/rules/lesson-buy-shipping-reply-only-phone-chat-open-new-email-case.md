---
name: lesson-buy-shipping-reply-only-phone-chat-open-new-email-case
description: Buy Shipping — если в закрытом кейсе кнопка Reply даёт только Phone/Chat, открыть новый кейс через Buy Shipping → Email с CSV заказов; пример 22832773421 → 22853142011
metadata:
  type: feedback
updated: 2026-10-29
---

[[memory/index]] | [[wiki/index]]

# Buy Shipping: закрытый кейс без Email Reply

Если в закрытом кейсе Buy Shipping кнопка Reply предлагает только Phone и Chat, а Email Reply недоступен, эти каналы не использовать. Вместо этого:
1. Открыть новый кейс через Buy Shipping → Email.
2. Приложить CSV заказов.
3. Записать новый ID в `queue.csv` и `penalties.csv`.

Пример: по отказанному кейсу 22832773421 («contact FedEx») 28.10.2026 подан новый кейс 22853142011 на 6 заказов, $38.46.

**Why:** в спорах по штрафам запрещены chat и phone. Без этого пути агент застревает на отказе и теряет возможность продолжать спор. Связанные правила: [[buy_shipping_open_cases_escalation_rule]], [[lesson-queue-csv-row-format]], [[rule_penalties_push_until_paid]].

**How to apply:** при отказе или закрытии кейса сначала проверить, какие каналы Reply доступны. Если только Phone и Chat, сразу открыть новый Email-кейс. Не забыть связать новый ID со старым в обеих таблицах, формат строк как в [[2026-10-17-lesson-queue-csv-row-format]].
