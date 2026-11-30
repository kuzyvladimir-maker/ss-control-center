# Чтение Seller Central через UI Automation

Чтение выполняется в отключённой интерактивной сессии Windows. Сборщик использует RDP для открытия своей вкладки в Chrome Default, кликов по подтверждённым строкам и закрытия вкладки. Перед каждым повторным подключением и каждой командой WinRM проверяется quser. Рабочее окно 08:00–22:00 Eastern.

Задача Windows \SSCC-SellerCentral-Reader запускается только по запросу, с InteractiveToken текущего аккаунта, без триггеров, с лимитом 2 минуты. Задача запускает закреплённый launch_reader.vbs через Windows Script Host. Он запускает штатный Windows PowerShell 5.1 скрытым, чтобы Chrome сохранял фокус. Обёртка проверяет SHA-256 обоих файлов и точную команду задачи перед каждым чтением. Каталог %LOCALAPPDATA%\SSCC-SellerCentral-Reader принадлежит этому аккаунту и имеет одну наследуемую запись Allow FullControl для его SID. Наследование от родительского каталога отключено. Временный запрос содержит ID, режим и срок действия. Результат удаляется при чтении. После обрыва связи просроченные файлы удаляются перед следующим запуском.

## Установка

Скопировать cs_uia_reader.py, sc_reader.ps1, launch_reader.vbs и этот установщик в /root/.openclaw/workspace/scripts/ с сохранением структуры uia/. Сохранить копию каждого заменяемого серверного файла с суффиксом .bak-20261129f. Из scripts/ выполнить python3 uia/install.py. Установщик проверит маршрут и отсутствие активной Windows-сессии, загрузит скрипт блоками и подтвердит SHA-256, ACL и конфигурацию задачи. Если связь оборвётся при загрузке, каталог останется для проверки и удаления. Установщик откажется поверх существующей задачи или каталога.

По умолчанию сборщик использует OCR. Для одного прогона задать CS_SCREEN_READER=uia только окружению процесса cs_screen_worker.py. Публикация подтверждена, когда api.json содержит state=fresh, совпадающий lastScanAt и равные coverage.expected и coverage.read. При сбое смотреть failure.json. Снимок не публикуется, если хотя бы одна строка неподтверждена, страница требует перехода или нужная строка требует прокрутки. Действующий допуск к RDP разрешает только клики по строкам.

## Удаление с Windows VPS

От имени того же Windows-аккаунта после проверки quser и при остановленной задаче выполнить:

~~~powershell
Unregister-ScheduledTask -TaskPath '\' -TaskName 'SSCC-SellerCentral-Reader' -Confirm:$false
Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'SSCC-SellerCentral-Reader') -Recurse
~~~

Формат чтения основан на кэшированном дереве UI Automation. [Документация Microsoft](https://learn.microsoft.com/en-us/dotnet/framework/ui-automation/caching-in-ui-automation-clients)

## Отправщик

Режимы reply-inbox и tab связывают открытый inbox с выбранной вкладкой Chrome. Reply и composer читают ту же ветку и проверяют состояние ответа. Composer возвращает описание, разрешённость и фокус поля, его значение, геометрию поля и Send. Поле определяется как Edit внутри `case-message-view-composer` → `editor` с классами `editor-textarea fake-kat-textarea`. Send привязан к `send-message-button` в том же composer. В режиме explore открывается сохранённая команда inbox из диалога Windows Run. Читалка проверяет активное окно Run, точное сохранённое значение поля и попадание в кнопку OK до открытия inbox. Ввод текста и буфер обмена этому режиму не нужны.

Если Write Message, поле или Send вне видимой области, читалка может вызвать только ScrollItemPattern.ScrollIntoView для выбранного контрола, после сверки вкладки, документа, покупателя, заказа и case key. Если этого недостаточно, колесо мыши прокручивает панель сообщений в точке, проверенной hit-test. После каждой попытки отправщик перечитывает ветку и проверяет её идентичность и попадание в контрол. UI Automation не вызывает Invoke, SetValue или SetFocus.

Ручные проверки из `/root/.openclaw/workspace/scripts`:

- `python3 cs_reply_uia.py explore --order ORDER --buyer BUYER` — прочитать структуру composer для открытого обращения из `cs_inbox_status`.
- `python3 cs_reply_uia.py dry-run --task-id ID` — взять точный текст из текущего списка одобренных SEND задач, вставить его, сверить SHA-256, очистить и подтвердить пустое поле. Задача остаётся в хабе.

Серверный .state/cs-reply-uia/mode по умолчанию считается off. Команда `python3 cs_reply_uia_runner.py --mode live --task-id ID` обрабатывает одну задачу только при режиме live в файле и действующем допуске Hub. Даже в off runner передаёт свой режим в хаб. После финальной проверки текста и Send runner запрашивает 30-секундный permit. Времена клика и подтверждения считаются от issuedAt по монотонным часам. Установка расписания для runner выполняется отдельно.
