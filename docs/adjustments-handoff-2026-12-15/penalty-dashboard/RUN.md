# Локальный запуск

Из каталога проекта:

```bash
python3 -I -m unittest discover -s tests -v
python3 server.py --data-root /root/.openclaw/workspace/data/adjustments --port 8797
```

Открыть на **том же сервере** `http://127.0.0.1:8797/`. Сервер слушает только `127.0.0.1`, не запускается как служба автоматически. Для доступа с iMac ПМ может настроить приватный SSH-туннель; наружный порт не публиковать.

## Обновление

Кнопка **«Обновить данные»** или перезагрузка страницы перечитывает CSV. Все API-запросы тоже читают источники заново. Источники в `data/adjustments` остаются только для чтения. Порог устаревания: `--stale-hours 48`; собственный файл одобрений ПМ можно указать `--approvals-path /path/to/approvals.csv`. Если его нет, одобрение отображается как неизвестное.

Для локальной проверки:

```bash
curl -sS -H 'Host: 127.0.0.1:8797' http://127.0.0.1:8797/healthz
curl -sS -H 'Host: 127.0.0.1:8797' http://127.0.0.1:8797/api/summary
```

## Частный HTML-снимок

```bash
python3 export_snapshot.py --data-root /root/.openclaw/workspace/data/adjustments --output /tmp/penalty-dashboard-snapshot.html
```

Снимок — один файл с встроенными CSS, JS и экранированным JSON. Он не обновляется, фильтры в нём отключены, время среза указано в заголовке. Файл содержит финансовые данные: передавать только владельцу приватным способом. Живой dashboard — основной интерфейс.


## Рабочий доступ (18.11.2026)

Развёрнуты systemd `penalty-dashboard.service` и `penalty-dashboard-imac.service`, включён автозапуск. На iMac открыть http://127.0.0.1:8797/ либо ярлык «Штрафы Amazon» на рабочем столе. Reverse SSH слушает только loopback iMac через Tailscale; публичного порта нет. Порт 8787 занят другой службой, она не изменена. Проверены HTTP страницы и summary с iMac, обе службы active, 48 тестов OK. UI проверен независимым reviewer в Chromium 390/1280; финальное управление браузером iMac недоступно (operator.admin), curl-доступ подтверждён. Обновление данных — кнопкой или перезагрузкой.

## Доступ с MacBook (18.11.2026)

Добавлен penalty-dashboard-macbook.service: reverse SSH через Tailscale к amazon@100.84.29.47, loopback 8797. Автозапуск и Restart=always. Одинаковый адрес на iMac и MacBook: http://127.0.0.1:8797/. На обоих — ярлык «Штрафы Amazon» на рабочем столе.
