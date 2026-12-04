# Customer Hub — очередь по почте (решение владельца 29.11.2026)

> Заменяет правило 18.11 «очередь устанавливает только свежий экранный снимок
> Seller Central». Диагноз, из-за которого это сделано:
> [customer-hub-diagnosis-2026-11-29](customer-hub-diagnosis-2026-11-29.md).

## Правило

**Почта — сигнал.** Письмо покупателя открывает обращение и запускает срок
Amazon: 24 часа. Закрывает обращение одно из четырёх:

1. письмо-подтверждение Amazon «Your e-mail to …» о нашем ответе (ответ,
   набранный руками в Seller Central, так попадает в хаб);
2. подтверждённая отправка агентом на VPS;
3. ручное закрытие со скриншотом (`cs_manual_close`);
4. список «ответ не нужен» на сервере (`memory/cs_mail_ignore.txt`).

**Экран Seller Central — только перепроверка.** Снимок помечает обращение
(`listed` / `not_listed` / `unknown`), но никогда не обязателен и ничего не
закрывает: непрочитанный или неверно прочитанный экран не должен прятать
ждущего покупателя.

Проверка 29.11: почтовая очередь и экран владельца показали одних и тех же
пятерых покупателей, время обращений совпало до минуты.

## Что где

| Файл | Роль |
|---|---|
| `src/lib/customer-hub/case-queue.ts` | Правило: `mailVerdict`, `screenVerdict`, `assertCaseOpen` (блокирует карточку только при положительном «уже отвечено») |
| `src/lib/customer-hub/inbox-watch.ts` | Открытые обращения со сроком (`openThreads`, `inboxStatus`), закрытие по почте (`syncMailClosures`), досборка карточек (`reconcileInbox`) |
| `src/lib/customer-hub/answered.ts` | Подтверждение Amazon снова закрывает обращение (с 18.11 по 29.11 это мог только VPS) |
| `src/lib/customer-hub/cs-cards.ts` | Карточка публикуется, пока обращение открыто; привязка к конкретному снимку экрана убрана |
| `ops/customer-service/digest.py` | Напоминание в топик 42 четыре раза в день: печатает `digestRu` из хаба |

Потребители одного и того же вида `openThreads()`: экран хаба
(`/api/customer-hub/messages?status=active`, `/stats`), инструменты Джеки
(`cs_inbox_status`, `cs_open_threads`, `list_customer_messages`), напоминание.

## Сроки и подсветка

- Срок = время письма покупателя + 24 часа. Уровни: `overdue`, `due_soon`
  (меньше 6 часов), `no_card`, `send_stuck`, `card_stale`.
- Тревожных карточек нет (решение владельца 06.11): подсветка идёт в
  напоминании и на экране хаба.
- Обращения старше 7 дней без ответа в почте не преследуются, а показываются
  отдельной строкой «проверить в Seller Central».

## Досборка карточек

Крон `customer-hub-reconcile` (каждые 15 минут) собирает карточку, если
синхронизация не смогла. Настройка `cs_autobuild_since_v1` (ISO-время)
ограничивает досборку письмами новее этой отметки: так придержаны пять
обращений 25–28.11, на которых владелец хочет прогнать готовый алгоритм.

## Источник почтовой истории

`cs_mail_publish.py` на OpenClaw раз в минуту шлёт историю в
`/api/customer-hub/mail-inbox` (Setting `cs_mail_inbox_v1`). Если она старше
часа, хаб опирается на собственный приём писем (`customer-hub-sync`, каждые
10 минут) и помечает источник `hub_ingest`. «Не проверено» выводится, только
когда молчат оба.

## Точные свидетельства (после независимой проверки 29.11)

Код проверила другая модель. Она нашла редкие гонки, в которых ждущий
покупатель мог исчезнуть из очереди. Правила после исправления:

- **«Отвечено» — только по тому же письму.** Обращение закрывается, когда
  почтовая история содержит именно это письмо покупателя (по номеру письма
  Gmail) и ответ продавца после него. Оба времени берутся с одних часов
  (время поступления в Gmail). Раньше сравнивались разные часы, и ответ,
  отправленный в 10:00, мог закрыть повторное письмо от 10:03.
- **Закрывается одно письмо, а не весь заказ.** Повторное письмо покупателя
  остаётся открытым, пока на него нет своего ответа.
- **Ветка Gmail с чужим заказом не считается.** Если номера заказов в письме
  хаба и в почтовой ветке расходятся, совпадение по ветке отбрасывается.
- **«В почте есть, хаб не принял» ищется по номеру письма** и попадает в
  очередь со сроком: старая запись того же заказа ничего не доказывает.
- **Список «ответ не нужен» действует до отметки времени.** Строка в
  `memory/cs_mail_ignore.txt`: `<ветка> <время ISO> # комментарий`. Письмо
  покупателя новее отметки снова ждёт ответа.
- **Срок считается от самого старого неотвеченного письма**, карточка и
  ответ относятся к самому новому. Карточка, собранная до повторного письма,
  снимается; «старше 7 дней» считается от последнего письма покупателя.
- **Устаревший источник не обнуляет список.** Известные ждущие остаются в
  напоминании с пометкой «НЕ ПРОВЕРЕНО».
- **Сбой чтения ящика не считается успешным приёмом писем.**

Для отправки:

- Каждый захват задачи получает жетон; отчёт без жетона текущего захвата
  отклоняется (`cs_task_claim` → `claimToken`, `cs_task_complete` →
  `claim_token`).
- Перед захватом хаб заново проверяет, что обращение открыто; если на него
  уже ответили вручную, задача отменяется.
- Доказательство отправки содержит время нажатия Send (`sentAt`) и
  подтверждение, что ответ стоит после письма покупателя
  (`followsBuyerMessage`). Временем ответа считается нажатие, а не проверка.
- Ответ, подтверждённый почтой, снимает и «зависшие» попытки отправки, чтобы
  они не блокировали следующий ответ по заказу.
- «Утвердить» принимается только с номером сообщения владельца в Telegram
  (`owner_message_id`).

## Отправка: выключатель и что видит владелец

- Настройка `cs_send_transport_v1`. Отправка включена, только если в ней стоит
  ровно `screen_clipboard_v1` (имя исполнителя на VPS). Нет строки или другое
  значение — выключено. Это же и аварийный стоп: менять можно без выкладки.
- Пока выключено: «Утвердить» записывает решение и отвечает владельцу
  «отправьте вручную; хаб закроет обращение по письму-подтверждению Amazon».
- Когда включено: задачу забирает мост очереди VPS (`cs_tasks_list` →
  `cs_task_claim`), исполнитель отчитывается через `cs_task_complete`.
  - `DONE` — только с доказательством: аккаунт, заказ, хеш точного текста,
    повторное чтение ветки после перезагрузки (`clipboard_read` или
    `screen_read`).
  - `NOT_ATTEMPTED` — исполнитель отступил, ничего не напечатав (экран занят,
    не то окно, ветка не найдена): задача возвращается в очередь, после
    шести отступлений блокируется.
  - `UNKNOWN` — Send нажат, но подтверждения нет: повторов не бывает,
    проверяет человек.
- Утверждение старше 24 часов не исполняется — нужно утвердить заново.

## Без Джеки: уведомление и решение в командном центре

Решение владельца 29.11: агент из цепочки выведен, всё работает жёстко
заданным кодом командного центра.

- **Уведомление.** Когда карточка готова, командный центр сам пишет в топик
  Customer Hub короткую заметку: покупатель, заказ, срок, ссылка на
  обращение. Код: `src/lib/customer-hub/owner-notify.ts`
  (`notifyPendingCards`), вызывается кронами приёма писем и сверки. После
  отправки карточка помечается опубликованной.
- **Напоминание** четыре раза в день (9, 13, 17, 21 ET) шлёт крон
  `/api/cron/customer-hub-digest` (раз в час проверяет час по Восточному
  времени). `?probe=1` показывает, может ли бот писать в топик.
- **Решение** принимается на экране хаба, блок «Your decision is needed»
  (`DecisionCard.tsx`): что написал покупатель, факты, предложенное решение,
  текст ответа (можно править), кнопки Approve / Rework this reply / Wrong
  decision. После утверждения — «Copy reply».
- **Кто может решать.** `POST /api/customer-hub/cards/[id]/action` принимает
  только сессию администратора из браузера. Запрос с API-токеном (Джеки,
  скрипты) отклоняется: утверждение — это клик владельца, проверенный
  сервером, а не пересказ агента.
- Инструменты Джеки `cs_cards_pending`, `cs_card_published`,
  `cs_card_action` больше ничего не делают и отвечают, что решения
  принимаются в командном центре.
- Чат и топик задаются переменными `TELEGRAM_CS_CHAT_ID` /
  `TELEGRAM_CS_THREAD_ID`; по умолчанию группа проекта, топик 42.
- **Передатчик.** Токен бота командного центра (`TELEGRAM_BOT_TOKEN`)
  29.11 оказался недействительным и локально, и в продакшене, поэтому сам
  хаб писать в Telegram не может. Пока так, заметки публикует скрипт на
  сервере `scripts/cs_owner_notify.py` (зеркало
  `ops/customer-service/owner-notify.py`, cron раз в 2 минуты, без модели):
  берёт готовые тексты из `GET /api/customer-hub/owner-notes`, публикует их
  как есть командой `openclaw message send` и подтверждает доставку
  `POST`-ом. Когда у хаба появится рабочий токен, он будет писать сам, а
  передатчик перестанет что-либо находить.

## Экран обращения: карточка решения (переделана 29.11)

Первый вариант блока решения владелец отверг с первого взгляда: «всё
сплошняком, одним текстом… я даже не читал». Блок выложили, не посмотрев на
него в браузере. Теперь карточка решения и есть экран обращения
(`DecisionCard.tsx`, `DecisionCardFacts.tsx`, `DecisionCardReply.tsx`),
старая `MessageDetail` открывается под свёрнутым «Full case record».

Порядок экрана:

1. **Шапка**: покупатель, товар, номер заказа, сумма, тип (Frozen / Dry),
   срок ответа крупно («Overdue by 78 h»).
2. **Три блока фактов — как три скриншота, которые владелец давал GPT**:
   - *Buyer wrote*: суть по-русски, оригинал по кнопке, когда пришло, что
     было раньше в этой ветке;
   - *Order*: даты покупки, Ship by, Deliver by, состав, сумма, тип;
   - *Delivery*: итог одной строкой (доставлено / в пути), два вердикта —
     передано ли перевозчику вовремя и уложилась ли доставка в обещание, —
     сервис, трекинг и лента ключевых сканов.
3. **Решение одной строкой** в выделенном блоке, под ним доводы («Why») и
   то, чего в ответе намеренно нет («Not in the reply»). Предупреждения
   (например, заморозка ушла неускоренным сервисом) — отдельной плашкой.
4. **Ответ покупателю**: русский перевод и английский текст рядом;
   английский можно править.
5. **Кнопки** Approve reply / Rework this reply / Wrong decision.
6. Всё техническое (источники, отметки времени, номер правила) — под
   свёрнутым «Details and sources».

Данные: `GET /api/customer-hub/cards` отдаёт структурированное `summary`
(`src/lib/customer-hub/card-summary.ts`, собирается из записи обращения и
снимка фактов, без разбора текста) и флаг `factsMatchCard`.

Проверка вида: статический стенд вне репозитория (CSS проекта + разметка
компонента с реальными данными пяти обращений) и снимки безголовым Chrome
с локального файла на 1440 и 390 px. Правило на будущее: экран не
показывается владельцу, пока на него не посмотрели на реальных данных.

## Экран хаба (вкладка Messages)

- **Waiting for a reply** (`OpenCasesPanel.tsx`) — главный блок. Строка на
  покупателя: когда написал, живой счётчик срока (просрочка красным, меньше
  6 часов жёлтым), состояние карточки со ссылкой в Telegram, состояние
  отправки, отметки почты и экрана. Клик по строке открывает обращение
  (`?message=<id>`). Обновление кнопкой и раз в 2 минуты.
- Обращения старше 7 дней свёрнуты в группу «check in Seller Central».
  Письма, которые почта видит, а хаб не принял, показаны предупреждением со
  сроком и входят в общий счёт.
- Плитки сверху: Awaiting reply, Overdue, Due in under 6 h; клик фильтрует
  список. У A-to-Z, chargeback и отзывов честно написано «No data source».
- Снимок Seller Central — одна строка «cross-check» под списком.
- Строки почтовой истории тоже открывают обращение.
- В карточке обращения убраны «Process next» (ничего не делала) и «Send to
  buyer» (шла через SP-API, что запрещено, и всегда отвечала отказом).
  Вместо них «Copy reply» и строка, что будет дальше: пока автоотправка
  выключена — отправить текст в Seller Central, хаб закроет обращение по
  письму Amazon.
- Проверка компонентов: `ops/customer-service/*_ui_test.cjs` (сборка esbuild
  в отдельную папку с React и react-test-renderer).

## Правила ответов в движке (решения владельца 29.11)

Свод из 149 реальных кейсов и ответы владельца внесены в движок решений.
Человекочитаемый источник правил — `docs/cs-decision-matrix.md` (журнал
изменений в начале файла). Откуда правила:
[черновик свода](customer-hub-playbook-draft-2026-11-29.md) и
[дополнение по чистой выгрузке](customer-hub-playbook-addendum-2026-11-29.md).

- **Задержка перевозчика** — доставка позже обещанной даты купленного
  сервиса (`service-promise.ts`, `assessDelivery`). Покупателя направляем в
  A-to-Z, только если посылка передана перевозчику вовремя.
- **«Отгружено вовремя»** — вычисляемый факт: первый скан перевозчика не
  позже Ship by. Если это неверно или неизвестно, фраза в ответе запрещена.
- **Медленный сервис, купленный нами.** Замороженный товар, доставленный в
  обещанный срок, но дольше, чем держит упаковка, — наша ответственность:
  решает владелец, в A-to-Z не отправляем.
- **Видимое повреждение в пути** — A-to-Z при любой сумме. Повреждение внутри
  целого кулера, отказ Amazon в A-to-Z или угроза возвратом платежа — решает
  владелец.
- **Жалоба на порчу при доставке в срок** — сначала факты и просьба о фото;
  замену движок не предлагает.
- **Упаковка** — «по нашим испытаниям» держит 48 часов, с декабря по февраль
  72; слово «лаборатория» запрещено (`packaging-claims.ts`). Месяцы сезона —
  допущение, владелец их не называл.
- **Одна упаковка 2 lb вместо двух по 1 lb** — обычная практика, без возврата
  и замены.
- **Вежливость** — одно извинение за неудобства; признание вины запрещено.
- **Отзыв** — нейтральная просьба, только когда покупатель явно доволен и
  после доставки.
- **Чего нет в данных**, движок называет «неизвестно» в карточке и не
  угадывает: что именно положили в посылку, был ли дополнительный лёд, фото
  доставки.

### Проверка движка другой моделью

После внесения правил код проверила другая модель и подтвердила 19 ошибок;
все исправлены третьим проходом (таблица по каждой — `docs/cs-decision-matrix.md`,
§14). Главное, что изменилось:

- **Порядок правил.** Наша ошибка (не тот товар, не хватает), повреждение
  внутри целой упаковки и угрозы проверяются раньше задержки перевозчика;
  смешанная жалоба уходит владельцу. Раньше «прислали не то» при опоздавшей
  доставке ушло бы в A-to-Z.
- **«Не получил»** ведёт в A-to-Z, только если доставка уложилась в
  обещанный срок; поздняя доставка сначала проходит разбор ответственности.
- **Заявления в тексте проверяются по фактам:** «отгружено вовремя»,
  «доставлено в срок», даты и часы в пути сверяются со сканами; нет скана —
  нет заявления. Часы в пути без обоих времён остаются неизвестными.
- **Отмена после покупки этикетки, но до передачи перевозчику** —
  посылку ещё можно остановить: удержание и решение владельца.
- **Готовые фразы** для жалобы на порчу и про упаковку закреплены в коде;
  произвольная формулировка про испытания или часы не проходит.
- Черновик, не прошедший проверку, даёт одну исправляющую попытку; если и
  она не прошла, карточка приходит без текста, со списком нарушенных правил.

Известные ограничения: у сканов UPS и USPS нет часового пояса, поэтому
граничный день считается «не доказано»; точный текст самого владельца
проверяется только общими запретами, без сверки с фактами заказа.

### Сборка карточек: одна обработка на обращение, режим модели

Первый выпуск пяти придержанных обращений 29.11 показал две проблемы.

- **Наложение запусков.** Ручная сборка совпала с плановой, одно обращение
  обрабатывалось трижды, и готовая карточка была заменена пустой. Теперь
  `processCase` атомарно «занимает» обращение (этап `COLLECTING`); второй
  запуск получает `BUSY`. Если обработка умерла, захват сам снимается через
  10 минут (`PROCESS_LOCK_MIN`).
- **Тайм-аут модели.** Разбор шёл на Opus в режиме максимального усилия и
  после роста правил перестал укладываться в 300 секунд рабочего сервера:
  обе попытки падали, карточка приходила без текста. Теперь режим «высокий»
  и запасная линия ChatGPT, если линия Claude не ответила
  (`ANALYZER_EFFORT`, `ANALYZER_LANES` в `message-analyzer.ts`).

## Связи

- ⊂ [Customer Hub](customer-hub.md)
- ← [Диагностика 29.11](customer-hub-diagnosis-2026-11-29.md)
- ↔ [Запросы отмены](customer-hub-cancel-requests.md)
- Отменяет поведение из [customer-service-screen-authority-2026-11-18](customer-service-screen-authority-2026-11-18.md)

## Auto-send: the owner's switch, his choice per reply, the send permit (2026-11-29, evening)

Owner request after the first approved card: "почему автоотправка выключена? … где-то галочка должна стоять … либо автоматически отправить, либо сам отправлю". Until then the switch was a hidden Setting and every approval produced a queued send that nothing took.

**The switch.** Setting `cs_send_transport_v1` = `uia_v1` means ON; anything else is OFF. The retired value `screen_clipboard_v1` (screenshots and clicks at coordinates) enables nothing. The owner flips it himself: a toggle in the queue header and in the bar of every case (`AutoSendSwitch.tsx`, `GET/POST /api/customer-hub/auto-send`, changed only from the signed-in admin's browser session — `owner-session.ts`). Each change is logged with who made it (`cs_send_transport_log_v1`, last 30). OFF is also the emergency stop, see the permit.

**The sender's check-in.** `cs_tasks_list` with `kind: "SEND"` and `executor_mode` (`live` | `dry-run` | `off`) records `cs_send_executor_seen_v1`. The screen calls the sender "on duty" only if it checked in during the last 20 minutes in mode `live`. The switch can therefore be ON while nothing sends yet, and the screen says so in plain words instead of promising a send.

**Who sends an approved reply** is the owner's choice on each card:

| Button | Task status | What happens |
|---|---|---|
| Approve and send (only while the switch is on) | `QUEUED`, `payload.sendMode = "auto"`, `approvedBy` = `owner via hub:…` | the VPS sender takes it |
| Approve, I'll send it myself | `MANUAL` | never listed to or claimable by an executor; the owner pastes it |

On an approved card he can change his mind: "Send it automatically" (`MANUAL` → `QUEUED`, a fresh approval of the same text), "I'll send it myself" (`QUEUED` → `MANUAL`), "Try auto-send again" after an attempt that provably sent nothing. A task an executor holds (`CLAIMED`) or one with an unknown result is not touched. `POST /api/customer-hub/cards/[id]/action` takes `sendMode` with `approve` and the new action `send_mode`.

**The send permit** (`cs_send_permit`, `issueSendPermit` in `cs-tasks.ts`) is the last gate before the Send click. The sender asks for it with the approved text already in the reply field and read back. The hub answers once per claim and only while: the switch is on, the approval is younger than 24 h, the claim younger than 30 min, the order and the SHA-256 of the text are the approved ones, the approved card is still the latest card of the message, and the case is still open and current (below). The permit lives 30 s — that is also how long a Send already permitted can outlive the owner switching auto-send off. A refusal means: clear the field, report `FAILED` (nothing clicked).

**Proof of a send** (`verifySentEvidence`): only `method: "uia_read"` completes a send task. The report must carry the permit issued for this very claim, a Send click inside the permit's life, the seller's message standing after the buyer's, a re-read after reload and no "Processing Response". A screen or clipboard reading no longer completes a task; the execution journal keeps its own, weaker `verifyScreenObservation`, which records an observation and closes nothing. After a permit the sender cannot report `NOT_ATTEMPTED`.

**Phases the hub accepts as "nothing was sent"** (`nothingSent`): `preflight | focus | locate | precheck` (nothing typed) and `compose | fill | presend | permit` (typed, cleared, never clicked), always without `sendClickedAt`.

## A reply written before the buyer's latest message is never approved or sent

Found on the first live case, 2026-11-29: Jason wrote a second time at 18:10 ET ("I am requesting a refund…"), the hub ingested it at 18:20, and at 18:27 the owner approved the reply to the FIRST message — the case screen showed the old card with no hint. The queue itself was right (coverage is judged on the newest message), the screen and the send path were not.

Rule (`newerBuyerMessages`, `assertReplyCurrent` in `case-queue.ts`): if an unanswered buyer message of the same order arrived after the message a card was written for, then

- the card API returns `newerMessage` and `actionable: false`; the screen shows a red banner with "Open the new message" and no decision or send buttons;
- `enqueueSendTask` refuses the approval;
- `claimTask` cancels the queued send; `issueSendPermit` refuses (the follow-up may land after the claim); "Send it automatically" refuses.

Rows read off the Seller Central screen (`source: "screenshot"`) are a cross-check and never count as a buyer message here. When the card for the new message is built, `createCard` retires the earlier card and its queued or manual send, as before.

## Case screen, second pass: one working screen

Owner on the first redesign: "всё разрозненно… может быть, покомпактнее". The three fact columns of unequal height left a hole in the middle and pushed the decision and the reply below the fold; the card was about 2 100 px tall for one case.

Now (`DecisionCard.tsx`, `DecisionCardFacts.tsx`): one compact band (buyer, order, total, type, deadline chip); under it two columns — left "Buyer wrote" and the proposed decision with its reasons, right one rail "Order and delivery" (status, the two verdicts, the three dates, service, tracking, one line per scan); then the reply, Russian next to English; then the decision bar with the auto-send switch. About 1 400 px for the same case. On a phone the order is: buyer → order and delivery → decision → reply → buttons.

While a case is open the overview tiles of the hub page step aside (`page.tsx`), so the case starts right under the tabs. The queue table has one "Status" column instead of "Card" and "Send state": whose move it is, in words ("Your decision needed", "Approved · you send it", "Queued for auto-send", "Sending now", "Auto-send failed", "Send result unknown"). A queued reply counts as "stuck" only while the switch is on.

Checked on real data before release: all five cases at 1440 px and 390 px, every state of the bar (switch off, switch on with and without the sender on duty, queued, sending, manual, failed, unknown, outdated). The preview harness lives in the session scratchpad and is not part of the repository.

## Independent review of the auto-send rules (Codex, 2026-11-29) — what it found and what changed

The review ran before anything could send (switch off, no sender installed). It judged the code against six guarantees and found each breakable. Fixed the same evening; the tests are `auto-send-2026-11-29.test.ts` (23 cases).

| Finding | Fix |
|---|---|
| An API token (synthetic admin) could create an invite, redeem it and get a browser session that passes "owner only" checks | Invites, users and roles are managed by a signed-in human admin only: `requireHumanAdmin` (`auth-server.ts`) on `admin/invites`, `admin/invites/[id]`, `admin/users/[id]`, `admin/roles` (POST), `admin/roles/[key]` |
| Approve could queue a text other than the one on the owner's screen (the client sent no text when it matched the draft; a token edit of `editedResponse` could land in between) | The approval always carries `text` — the reply as shown — and `sendMode`; the server approves exactly that text (`shownText` → `expectedBody`), or fails. `cs_card_set_reply` (token) now refuses |
| A legacy `QUEUED` task, or an approval without an explicit choice, became automatic once the switch was on | A send is automatic only with `payload.sendMode = "auto"` AND `approvedBy` starting `owner via hub:` (`isAutoSend`). Everything else is the owner's to send, whatever its status; the default of an approval is `manual` |
| A permit outlived a switch-off by 120 s; the switch was read before the permit write | Permit life 30 s; the switch is read again after the write and the permit withdrawn if it went off. The remaining window is stated on the screen and here, not hidden |
| `NOT_ATTEMPTED` could requeue a task while a permit for it was out (stale read) | Every conditional write names the row's `updatedAt` as read (approve, renew, mode change, claim, permit, every completion). A report that lost the race is refused and must be made again |
| A label containing `#` gave a claim two readings of its token → a second permit | The label must match `[A-Za-z0-9._-]{1,40}`; the token is what follows the LAST `#` (`claimTokenOf`) everywhere |
| The verifier accepted clicks up to a minute outside the permit's life and observations from the future | Times in a report are on the hub's clock (permit `issuedAt` + what the sender measured since). Bounds are the permit's own, with 2 s of rounding |
| The sender's report alone could record a send | Unchanged in kind — the sender is our own script — but no longer the last word: `unconfirmedSends` (inbox-watch.ts) lists every reported send that a fresh mail history still shows unanswered 45 min later; shown in the queue and the digest. After a permit, a "failed, not clicked" report no longer counts as "nothing sent" |
| A follow-up could be in mail before its hub row existed; equal timestamps; an orderless follow-up in the same Gmail thread | `assertReplyCurrent` also asks the mail history (`newerBuyerMessageInMail`); `newerBuyerMessages` covers orderless rows of the same thread; one arrival order with a tie-break (`arrivalKey`) is used wherever "the newest" is decided. A follow-up landing after the check is caught at the screen: the task carries `payload.answers` (the buyer's words the reply answers) for the sender to compare with the last buyer message of the live thread |
| A rebuilt card, a rework or a text change left the old send claimable | Claim and permit check that the task's card is still the latest card of the message and `APPROVED`, and that the case's reply text is the task's (`assertTaskCurrent`). A new card version retires the previous approval and its queued or manual send (`createCard`). Card decisions are conditional writes; a failed approval puts the card back |
| Approve answered "ok" for a task that was claimed, unknown or cancelled | Re-approval renews only `QUEUED` / `MANUAL` / `CANCELLED` / nothing-sent tasks and binds them to the card just approved; the other states are refused with the reason |
| A dead claim kept a case "covered" for good and blocked the mail closure | `releaseAbandonedClaims` in the reconcile cron: 45 min without a report → `FAILED` (nothing sent) when no permit was issued, `UNKNOWN` when one was. A queued reply whose approval ran out says so and offers "Approve again and send" |
| The screen offered "Copy reply" on a queued automatic send (double send); a manual card did not refresh | No "Copy" while the sender may take the reply — "I'll send it myself" takes it back first. An approved card refreshes every 30 s and on window focus |

Left as is, knowingly: the execution journal endpoint still lists send tasks including manual ones (ids and status only, no executor reads it); a Send already permitted can go out up to 30 s after the switch is turned off.

## The owner's word on a card binds the hub; "we sent the wrong thing" → two options (2026-11-29, late evening)

**What happened.** On Jason's second card the owner pressed Rework and said: apologise, offer two options — return for a full refund, or keep the order with 30 % back; make it a rule for cases where we sent the wrong thing. The hub saved the comment, rebuilt the card — and the model wrote the same "send photos" draft, noting under "not in the reply": «возврат товара и 30 % — еду не возвращаем, ошибка не подтверждена». The engine's guard rails (food is not asked back; over $50 the owner decides; the plan's permitted actions) exist for cases where the owner has NOT decided. Here he had, and the hub overruled him.

**Now.**

- `two-options.ts` holds the ruling: `wantsTwoOptions(comment)` recognises the instruction in his own words (and the percent he names, capped at 30), `buildOffer` writes the reply in both languages with computed amounts, the keep-and-partial-refund option first. `processCase` takes this path before the model: the rebuild is instant and says exactly what he asked.
- Every card on a wrong-item or missing-item claim carries **ready variants** (`payload.variants`): the card's own decision ("Ask for photos first") and the offer, one click apart on the screen — no rework round, no waiting. For a frozen order there is a third, "Keep + 30 %, no return".
- A reply that names money is approved only with the tick "I authorize this offer…"; the buttons stay disabled without it. The server's send policy checks the same (`ownerRefundAuthorized`).
- The picked variant is recorded on the card and in the owner-learning log as a choice of decision, not as an edit of wording.
- The matrix rows for our own error and the standing rules of the analyzer now state the ruling; a replacement is the owner's separate decision. `docs/cs-decision-matrix.md` §15.
- A product title cut off mid-word (the hub's display shorthand "1× … (ASIN)") never goes into a letter: `letterTitle` uses the full listing title or none.

**Frozen orders — open.** The standing rule "never ask a buyer to send frozen food back" conflicts with a return option. The ruling was given on a frozen order, so the text keeps the return as he said, the card shows a warning inside the decision block, and the no-return variant is ready. Waiting for the owner's word.

## Cards could not be approved two hours after they were written

`assertGeneratedDecisionEvidence` allowed an approval only within two hours of the facts being collected, whatever the parcel's state. On 29.11 four of the five waiting cards were built at 17:10 ET and became unapprovable at 19:10 — the owner would have got "Recollect facts before approving this generated reply" with nothing to press. Found while working on the ruling above, before he hit it.

- A delivered parcel's tracking is final: its facts stand for 24 hours (`evidenceMaxAgeMs`). A parcel still moving keeps two hours.
- When the facts are complete but too old, the approval collects them again on the spot (`refreshCardEvidence`): the same facts (`factsFingerprint` ignores only the stamps of collecting) → the card stands on the new stamp and is approved; different facts → the card is rebuilt at once and the screen says so and follows the rebuild; a collection that came back poorer than the one the card rests on is treated as a source that did not answer — nothing is changed, the owner is asked to try again in a minute.

## Case screen, third pass: cards on half-tones, unfolding in place

Owner: «всё опять сплошняком… полутонами подсвечивать эти карточки, раскрывать их… как ты сделал, только чуть-чуть доработать».

- The queue is a list of **case cards**, each on the tone of whose move it is (amber — your decision, green — queued or sending, red — failed or unknown, neutral — approved, you send). A click unfolds the case **in place of its card**; the others stay around it. A case that is not in the visible list (answered, filtered out, older than seven days) unfolds above the list. The cross-check chips appear only when they say something unusual.
- Inside a case every part is its own block on a tinted ground: buyer wrote · order and delivery · decision (green, with the switch between ready decisions and the decision's own caveat) · the case's warnings (amber) · why / not in the reply · the reply · the decision bar.
- A rebuild (rework, wrong decision, facts moved on) is followed by the screen itself: a status strip, the previous version dimmed, the new card swapped in when it is ready — no "refresh in a minute".

## Independent review of the two-option rule (Codex on the second account, 2026-11-29) — fixed the same evening

Run right after the rule went live, before the first card was rebuilt with it.

| Finding | Fix |
|---|---|
| A money offer could be approved without the owner's tick: for orders of $50 or less, and for the "keep + 30 %" wording at any amount (`offersRefund` did not know "we can refund 30 %") | Any reply that offers money — a picked variant, the owner-instructed offer, or text matching `MONEY_OFFER_RE` / `offersRefund` — is approved only with `refundAuthorized`, whatever the total (`cardAction`). The screen asks for the tick in the same cases |
| The tick survived an edit: authorize 30 %, change the text to 100 % | Editing the reply clears the tick; an edited reply is authorized "exactly as it is written above", without the variant's amounts |
| Two approvals racing through the evidence refresh: the second took an already `APPROVED` card as its starting state | After a refresh the card must still be in a state one can approve from |
| A variant's text stayed on the case as `editedResponse` when the approval then failed; an audit write failing after the task was created undid the card | A failed approval restores the reply text; the audit note runs after the approval and cannot undo it |
| `wantsTwoOptions` fired on "Do NOT offer a partial refund…", missed "partial refund up to 20 % or a full refund", read the percent from anywhere in the comment and from the digits of "100 %"; Cyrillic endings were matched with `\w` | Both alternatives must be named and nothing may rule money out; the percent is the one next to the refund words, capped at 30, a smaller one kept; Russian word endings are spelled as `[а-яё]*` |
| "A different delivery date", "half the order was thawed" got the money variants; "I ordered vanilla, the box contained chocolate" did not | `ourErrorClaimed` has its own patterns about the goods, with the denials |
| The offer was built for an order not delivered yet, and next to rules that answer the complaint themselves (pack size, cancellation) | `offerFits`: delivered, and not one of those patterns — for the variants and for the owner-instructed path |
| "Offer two options" followed by "only ask for photos" brought the offer back (comments were concatenated) | Only the latest comment decides |
| The rebuilt card could carry the previous card's fact lines after a new scan; the model's fact check stayed on the message | Previous lines only while `factsFingerprint` is unchanged, else the rule's own fact lines of the fresh collection; `factCheckJson` cleared |
| 30 % of $0.05 printed as $0.02 (40 %); zero, negative and huge totals | Whole cents rounded down; totals outside $1–$100 000 are "unknown" and no dollar figure is printed |
| A title cut at a comma, or one with markup or sentence punctuation, could enter the letter | `letterTitle`: the full order-line title of a one-item order, or none |
| `factsFingerprint` compared the printed fact lines, which carry "checked at" → every refresh looked changed; `at` (label purchase time) was stripped as if it were a stamp | Structured evidence + the factual part of the decision + cancellation + which facts are present; only `collectedAt`, `checkedAt`, `tried`, `today` are stamps |
| A lost label record with all items still "present" counted as a change and triggered a rebuild; the refresh wrote by id only | Fewer facts than before = the source did not answer (`factCount`); both rows are written only as they were read |
| The rebuild poll never ended; a slow earlier answer could bring an old card back | Seven-minute limit with a message; only the newest request writes to the screen |
| A linked case did not open until the queue answered; it could jump between the list and the top and lose edits | Where the case is drawn is decided once per opening (`placementRef`); a link opens at once above the list |

Not done: variants on a card the model failed to draft (no reply to switch from); a cancellation notice or a refund that appears within the 24 hours a delivered order's facts stand — the approval re-checks buyer messages (hub and mail) but not those two.

## First live sends and the sender on duty (2026-11-29, 20:20–20:50 ET)

The owner approved five replies with "Approve and send", opened Seller Central and found none of them sent: the screen said "Approved — queued for auto-send", which he read as "sent", and nothing was running on the server side — the sender existed but had no schedule. His words: «в командном центре нарисовано, что всё [approved] и отправлено, а там по факту не отправлено. Это косяк.»

The original deployment on November 29 used the schedule below. The November 30 changes supersede its dispatch and night settings.

| What | How it stands now |
|---|---|
| The five replies | Sent one by one under supervision; Send pressed at 20:20 (Jason), 20:28 (Cassandra), 20:34 (Janis), 20:37 (Doris), 20:41 (Daniel) ET. Amazon's "Your e-mail to…" confirmation came 12–40 seconds after each click and closed each case |
| Wording | A queued reply reads "Approved — NOT sent yet" everywhere; after the click "Sent — waiting for Amazon's confirmation email". "Queued" is never shown without NOT SENT |
| The sender is on duty | `cs-reply-sender.timer` on OpenClawHelper: every 3 minutes 08:05–21:53 ET, clear of the read-only screen check at :00 and :30 that owns the same screen. One reply per run. Unit files: `ops/customer-service/cs-reply-sender.{service,timer}`; log `/var/log/cs-reply-sender.log` |
| Kill switches | The owner's Auto-send switch in the hub (nothing is listed, claimed or permitted while it is off) and the mode file on the server, `/root/.openclaw/workspace/.state/cs-reply-uia/mode` (`off` · `dry-run` · `live`). Not `scripts/.state/…` — a file there is ignored and the runner refuses with `mode_switch_mismatch` |
| A busy screen costs nothing | `screen_free()` in the runner is asked before the claim: a lease on file or an active RDP unit → `screen_busy`, no claim, no "not attempted" counted (the hub blocks a task after six of those) |
| The case closes within about a minute | After a Send the runner waits 45 s and runs the mail check itself (`confirm_by_mail`, same lock as the every-minute cron) instead of leaving the case for the ten-minute schedule |
| Night | The sender works 08:00–22:00 Eastern (`SEND_LIVE_HOURS_ET`, `sendNightPause`). A reply approved at night reads "goes out after 8 AM ET" on the card, the queue and the switch — not "sender off duty", not "stuck" |

What the live runs showed about Seller Central:

- **An answered thread leaves the "Response needed" list at once.** Reopening the buyer's row after the reload therefore cannot prove the send; the row being gone is itself the sign (`leftResponseNeeded` in the task result).
- **The reader does not know the layout of a thread after Send** (`UIA refused: message_layout`), and an empty "Response needed" list reads as `empty_unproven`. So the exact text is not read back from the screen and every send so far was reported `UNKNOWN`; Amazon's confirmation email is what closes the case. `UNKNOWN` is never retried. Open: teach the reader the post-send layout so a send can be recorded `DONE`.
- **Opening the inbox by typing the address is fragile** (the account check read the wrong zoom). The Run dialog route, verified through UI Automation, is used first; typing is the fallback.
- One send takes 3–5.5 minutes end to end, of which the click comes at about 1 min 40 s.

## One case per screen (2026-11-29, late evening)

Owner: «надо… чтобы одно сообщение было на одном экране, а потом… кнопку Next»; later: the folded cards under the open one were not found «нативно»; he wants the product photo next to the order, and less text.

- An open case has the screen to itself. Above it — one row: "← All cases", a chip per waiting case (a dot = his move, a tick = already approved), the Auto-send switch. The KPI tiles and the lists below step aside until the case is closed.
- The action bar ends with "Next: {buyer} →" (the next case that needs his decision) or "Nothing else to decide — all cases".
- The order block opens with the listing's main photo, title, order total and Frozen/Dry (`productImage` from `AmazonListingHealthItem`, then `AmazonListingSnapshot`; no photo → a neutral tile).
- Folded by default: carrier scans (open while the parcel is still moving), "Why this decision", details and sources.
- The list is two groups: cases that wait for his decision, and "Approved, on its way" — those leave the list when Amazon confirms the reply.

## The hub opens on a dashboard: Dashboard · Cases · History (2026-11-29, night)

Owner: the five answered cases «так и остались висеть… должны в архив падать»; pages are «километр вниз» — lists belong in a block with its own scroll; the losses figure at the very bottom is «одна из ценных» and must be on top; the hub should open on a dashboard (totals, complaint types, the products complained about most, money lost and money saved, charts — «работа над ошибками»), then the cases that wait, then the history with a choice of dates.

| Section | What it is |
|---|---|
| **Dashboard** (opens first) | Money on top — lost (refunds, partial refunds, replacements) and saved (refund declined, passed to Amazon) for 7 / 30 / 90 days against the period before; messages per day; buyer messages, orders with a complaint, median time to reply, share answered within 24 h, waiting now; complaint types, products with complaints, repeats with one product, Frozen / Dry, delivery complaints by shipping service. Every figure opens the History filtered to what it counts; "Waiting now" opens Cases |
| **Cases** | The queue and the one-case screen (previous section). Under the list only the one-line Seller Central cross-check |
| **History** | Every buyer message on record, newest first: dates (7 / 30 / 90 days or a range), search by buyer, order, ASIN or product, complaint type, state. The list lives in a window of fixed height with its own scroll. A closed case arrives here by itself. Below, folded and loaded only when opened: the raw Amazon mail of 30 days and the send journal |
| A-to-Z claims · Chargebacks · Feedback | The old archives, after a divider, in a quieter voice |

Rules the figures follow (`hub-dashboard.ts`, `complaint-types.ts`, `hub-history.ts`):

- A buyer message is an incoming Amazon row that came by mail; rows typed in from a screenshot and our own replies are not counted. Days are Eastern calendar days.
- Volume counts messages; everything under "work on mistakes" counts **orders** — three messages about one thawed box are one mistake.
- Money is an **estimate from the hub's own decisions**, not a payment ledger, and the screen says "estimate": a refund = the order total, a partial refund = 30 % of it, a replacement = cost of goods (Setting `cogs_percent`, 40 % by default) plus a label (`replacement_label_cost`, $12). A-to-z claims and chargebacks are named as missing when there is no record of them.
- A figure without a source is left out; a zero is only ever a counted zero.
- Who answered: a reply is recorded as the agent's only when the sender got past the Send click (its last phase is `verify` — `send` is written before the click and proves nothing) and Amazon's mail confirms it between two minutes before and five minutes after that click (`agentClickedThis`). Anything else is "sent in Seller Central", by whom unknown.

Page mechanics: the section lives in the address (`?tab=cases|history|atoz|chargebacks|feedback`, no tab = dashboard; the old `?tab=messages` and any `?message=<id>` open Cases), so links and Back work (`case-navigation.ts`: `useHubTab`, `openHubTab`). Each section brings only its own header controls: the dashboard its period, the three archives the old period and account pickers.

## Independent review of the dashboard figures (Codex, 2026-11-29, night)

Run right after the dashboard went live. Verdict: volume, complaint types and products hold; **the two money figures and the reply speed did not** — the block was relabelled on production within minutes and the calculation handed back for rework.

| Finding | What it meant |
|---|---|
| "Lost" counted offers and never-sent drafts as money paid | A two-option letter the buyer has not answered was already $35 "lost"; a draft closed as "no reply needed" counted in full |
| "Saved" was the order value of any case answered without a payout | A question with `whoShouldPay=buyer` became a "declined refund" worth the whole order |
| The same decision repeated on a follow-up moved money between periods; partial offer followed by a full refund counted as both | $130 on a $100 order |
| A claim lost in a period without buyer mail was hidden by the "nothing to count" state | A real loss invisible |
| One reply that answers two messages of an order counted as two replies | An order that waited 25 h read as "50 % within 24 h" |
| The new routes checked only the session, not the Customer Hub module permission | Any signed-in user could page through buyer names and orders |
| "Sent by the agent" was decided by time alone | An attempt that died before the click could take credit for a manual reply |

Rules after the rework: the money block shows three things, all from replies actually sent — **promised** (the latest sent decision per order, dated by its first day), **offered, waiting for the buyer's choice** (a range, never part of promised) and **declined or passed to Amazon** (order count and order value, where money was at stake — never called a saving). Only A-to-z claims and chargebacks are "lost". Reply speed is counted per reply. Details: [dashboard and history note](customer-hub-dashboard-history-2026-11-29.md).

Lesson for next time: a screen that shows money goes to the independent reviewer **before** the owner is pointed at it. The visual check was done; the figures were not, and they were the part that was wrong.

## A card for a fresh message: 30 minutes was a scheduling accident (2026-11-29, night)

A buyer answered our reply at 21:05 ET; the mail sync stored the message at 21:10 without building its card (the case was never claimed — `caseStage` stayed empty); the reconcile at 21:20 skipped it because it was "synced less than ten minutes ago" (9 min 10 s); the card came at 21:36. The sync runs at :00/:10/…, the reconcile at :05/:20/:35/:50, so a ten-minute hold made every message synced at :10 or :40 wait a full extra cycle. `FRESH_SYNC_MIN` is now 3: `processCase` claims a case atomically, so a reconcile that overlaps the sync's own run does no harm. Open: why the sync's own `processCase` call did not start for that message (needs the function log).

## Изменение ответа по комментарию владельца (30 ноября 2026)

На экране обращения **Request changes** открывает одно поле для правок решения и текста. Можно печатать, вставить текст или использовать диктовку клавиатуры на русском или английском. **Create revised draft** сохраняет комментарий вместе с английским текстом, который владелец видел, в том числе после выбора варианта или ручной правки. По умолчанию комментарий относится к этому обращению. Галочка **Also save this feedback now as a rule for similar cases** сохраняет сам комментарий для будущих разборов. Если в обращении было разовое исключение, весь подготовленный ответ остаётся в этом обращении.

При пересборке автор получает переписку, текущие факты, предыдущий текст и комментарий. Для этого заказа владелец может заменить стандартные 30% другой суммой в процентах. В примере «вместо 30% дадим ему 50%, потому что половина заказа не соответствовала заказанному» на сумме $115.69 предложение составит $57.85. Сумма округляется до цента и вставляется в обе языковые версии. Разовая правка оставляет начальное предложение для других заказов на уровне 30%.

**Revised reply** показывает новую версию. Под заголовком можно раскрыть комментарий к предыдущей. Запрос правок снимает старую версию с утверждения. Для отправки владелец проверяет новый английский текст, отмечает согласие на денежное предложение, если оно есть, и нажимает **Approve and send**. Выплата в Seller Central — отдельное действие.

Если Claude не отвечает, автор использует уже предусмотренную запасную подписку Codex с настройками её рабочего сервера. В журнале указывается линия, фактически вернувшая текст. При отсутствии проверенного ответа карточка показывает причину и сохраняет комментарий.


## Круглосуточная отправка и приоритет ответов, 30 ноября 2026

Решение владельца: «Там не должно быть никакого окна, там вообще круглосуточно должно быть всё открыто». Готовые ответы покупателям получают первый свободный экран. Среди них раньше идёт ближайший срок Amazon. Одна уже начатая операция заканчивается под своей арендой.

После **Approve and send** хаб сохраняет точный текст владельца и будит отправщика. Если экран занят, отправщик регистрирует ожидание. При освобождении экрана общий диспетчер передаёт сигнал обратно отправщику даже при пустой файловой очереди. Минутная проверка подбирает пропущенный сигнал в любое время суток. Ручная отправка, отключённая автоотправка и истёкшее согласование обрабатываются по действующим правилам допуска.

Amazon показывает две формы ввода ответа. Отправщик проверяет единственное поле этого заказа, точный текст после вставки и свежий допуск перед Send. Вариант с полем непосредственно в контейнере проверен на экране Salutem. При расхождении дерева и текста страницы отправщик перечитывает ветку. Если Chrome добавил переносы слов или после прокрутки другой элемент всё ещё перекрывает кнопку Send, отправщик меняет масштаб своей вкладки. Он повторно проверяет ветку, текст и попадание в кнопку. При выходе заданный масштаб восстанавливается. После шести остановок до ввода карточка предлагает владельцу **Try auto-send again**.

После нажатия Send отдельный сервис `cs-reply-mail-confirm.service` через 45 секунд проверяет почту под тем же замком, что и плановая проверка. Его запускает `cs-reply-mail-confirm.path`. В это время отправщик уже может взять следующий ответ. Если точный текст после нажатия Send подтвердить по экрану не удалось, состояние заказа уточняется по переписке или письму Amazon. Повторное нажатие заблокировано.

О появлении задачи в общей файловой очереди и освобождении экрана сообщает `vps-queue-dispatch.path`. Правила общей очереди приведены в [ранбуке исполнителя](customer-hub-vps-reply-executor-2026-11-29.md).

При переподключении удалённого рабочего стола Chrome иногда отрисовывает рамку раньше страницы. Сборщик повторно снимает экран в течение восьми секунд и сравнивает каждый кадр с исходным. К выбору следующего обращения он переходит только после совпадения.

## Доработка ответа по комментарию владельца · 04.12.2026

**Request changes** сохраняет комментарий и текст, который владелец видел на карточке. Хаб использует этот текст и предыдущие правки текущего обращения, составляет письмо покупателю на английском и показывает русский перевод. Факты о комплектации и упаковке, которые владелец прямо сообщил про этот заказ, можно объяснить покупателю. Следующая правка начинается с выбранной версии ответа.

В предложении оставить заказ со скидкой либо вернуть товар для полного возврата хаб рассчитывает суммы по стоимости заказа. Процент из конкретной правки применяется к этому обращению. Требование фотографий или иного доказательства и скидка на будущую покупку не превращаются в безусловный частичный возврат. При сбое проверки на карточке доступны сохранённый комментарий и предыдущий текст. Задание на отправку появляется после одобрения показанного ответа владельцем.

У импортированного обращения может быть карточка с пустым статусом обработки сообщения. Такую карточку тоже можно доработать сразу. Активный сбор по тому же сообщению по-прежнему исключает второй одновременный запуск.

### Доставка в предложении до покупки

Если покупатель спрашивает о плате за доставку предложения Amazon, карточка берёт ASIN из заголовка уведомления, название и фото из каталога. Стоимость на экране покупателя указывается с его слов. Тариф и признак Prime для магазина берутся из Amazon Product Pricing, когда ответ однозначно определяет его предложение на том же маркетплейсе. Amazon описывает условия доставки в [правилах Prime](https://www.amazon.com/gp/help/customer/display.html?nodeId=G2B9L3YR7LR8J4XP).

Для такого вопроса достаточно текста и проверенной истории переписки. Жалоба на уже списанную плату проходит обычную проверку заказа. Черновик и его доработки учитывают правила владельца и остаются на одобрении. Если Amazon не привязал заказ, кнопка **Approve for manual sending** оставляет ответ для отправки в переписке Seller Central. Автоотправщик сверяет получателя по номеру заказа.
