# Чтение Seller Central через UI Automation

Чтение выполняется в отключённой интерактивной сессии Windows. Сборщик использует RDP для открытия своей вкладки в Chrome Default, кликов по подтверждённым строкам и закрытия вкладки. Перед каждым повторным подключением и каждой командой WinRM проверяется quser. Рабочее окно 08:00–22:00 Eastern.

Задача Windows \SSCC-SellerCentral-Reader запускается только по запросу, с InteractiveToken текущего аккаунта, без триггеров, с лимитом 2 минуты. Единственный исполняемый файл задачи — штатный Windows PowerShell 5.1 с фиксированным sc_reader.ps1. Каталог %LOCALAPPDATA%\SSCC-SellerCentral-Reader принадлежит этому аккаунту и имеет одну наследуемую запись Allow FullControl для его SID. Наследование от родительского каталога отключено. Временный запрос содержит ID, режим и срок действия. Результат удаляется при чтении. После обрыва связи просроченные файлы удаляются перед следующим запуском.

## Установка

Скопировать cs_uia_reader.py, sc_reader.ps1 и этот установщик в /root/.openclaw/workspace/scripts/ с сохранением структуры uia/. Сохранить копию каждого заменяемого серверного файла с суффиксом .bak-20261129c. Из scripts/ выполнить python3 uia/install.py. Установщик проверит маршрут и отсутствие активной Windows-сессии, загрузит скрипт блоками и подтвердит SHA-256, ACL и конфигурацию задачи. Если связь оборвётся при загрузке, каталог останется для проверки и удаления. Установщик откажется поверх существующей задачи или каталога.

По умолчанию сборщик использует OCR. Для одного прогона задать CS_SCREEN_READER=uia только окружению процесса cs_screen_worker.py. Публикация подтверждена, когда api.json содержит state=fresh, совпадающий lastScanAt и равные coverage.expected и coverage.read. При сбое смотреть failure.json. Снимок не публикуется, если хотя бы одна строка неподтверждена, страница требует перехода или нужная строка требует прокрутки. Действующий допуск к RDP разрешает только клики по строкам.

## Удаление с Windows VPS

От имени того же Windows-аккаунта после проверки quser и при остановленной задаче выполнить:

~~~powershell
Unregister-ScheduledTask -TaskPath '\' -TaskName 'SSCC-SellerCentral-Reader' -Confirm:$false
Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'SSCC-SellerCentral-Reader') -Recurse
~~~

Формат чтения основан на кэшированном дереве UI Automation. [Документация Microsoft](https://learn.microsoft.com/en-us/dotnet/framework/ui-automation/caching-in-ui-automation-clients)
