# SS Command Center — Инвентаризация MCP-коннекторов и проект правила (2026-12-07)

> **Статус:** Read-only аудит выполнен `2026-12-07 03:05 ET` по передаче от Still Frozen General & Tech HQ (`bcad49e5-87ee-4511-acb0-20e683bbf056`).
> **Изменения в конфигах:** не вносились (`~/.claude.json` и `~/.claude/settings.json` не тронуты — ждут «ок» владельца).

---

## 1. Инвентаризация MCP-коннекторов контура SS Command Center (iMac)

| Коннектор | Область конфига | Транспорт | Цель / команда | Авторизация | Живой статус (07.12) | Рекомендация |
|---|---|---|---|---|---|---|
| `openclaw` | `~/.claude.json` → `projects[/Users/vladimirkuznetsov/SS Command Center]` | `http` | `https://extensive-conduct-terrain-leonard.trycloudflare.com/mcp` | `Authorization` header | 🔴 **Мёртв (`NXDOMAIN`)** | Удалить из `~/.claude.json`; при необходимости перевести на постоянный HTTPS (`https://mcp.salutem.solutions/...`) |
| `jackie` | `~/.claude.json` → `projects[/Users/vladimirkuznetsov/SS Command Center]` | `http` | `https://list-wing-catherine-dental.trycloudflare.com/mcp` | `Authorization` header | 🔴 **Мёртв (`NXDOMAIN`)** | Удалить из `~/.claude.json`; при необходимости перевести на постоянный HTTPS (`https://mcp.salutem.solutions/...`) или SSH |
| `ssh-openclaw` | `~/.claude.json` → `mcpServers` (глобально) | `stdio` | `ssh -o StrictHostKeyChecking=no root@104.219.53.204` | SSH-ключ | 🟡 Активен (root shell, без allowlist, `StrictHostKeyChecking=no`) | Оставить, но заменить `StrictHostKeyChecking=no` на `accept-new` / проверенный `known_hosts` и добавить в `allowedMcpServers` |
| `.mcp.json` в репо | `/Users/vladimirkuznetsov/SS Command Center` | — | Отсутствует | — | ✅ Нет неконтролируемых project-level `.mcp.json` | Поддерживать отсутствие случайных `.mcp.json` |
| `allowedMcpServers` / `deniedMcpServers` | `~/.claude/settings.json`, `.claude/settings*.json` | policy | Не заданы | — | 🟠 Политика отсутствует | Задать явный allowlist после согласования состава |

> **Постоянная альтернатива на `server` уже существует:** `/etc/nginx/sites-enabled/mcp.salutem.solutions` уже обслуживает постоянный TLS-домен `https://mcp.salutem.solutions` (порты `10086`, `5080`, `8798`, `8791`, `5090`, `8794`, `8077`). Использовать эфемерные `trycloudflare.com` для MCP-коннекторов больше нет смысла.

---

## 2. Проект правила для новых удалённых HTTP MCP в SS Command Center (на утверждение)

1. **Никаких эфемерных URL (`trycloudflare.com`, `ngrok-free.app`):** удалённый HTTP MCP подключается только по постоянному TLS-домену (например, `https://mcp.salutem.solutions/...`) либо через SSH/Tailscale.
2. **Сначала read-only пилот:** любой новый удалённый HTTP MCP вводится строго с read-only скоупами / инструментами и фиксируется в реестре (владелец, какие данные читает, лимиты, аудит-лог вызовов).
3. **Явный allowlist:** каждый разрешённый сервер вносится в `allowedMcpServers` (`~/.claude/settings.json` и/или `.claude/settings.json`), а неиспользуемые/устаревшие записи удаляются вместе с их `Authorization`-заголовками.
4. **Мутирующие инструменты:** любые операции записи/удаления/денежных действий через удалённый MCP требуют явного подтверждения или отдельного согласованного контракта (fail-closed, без silent retry).

---

## 3. Предлагаемые действия на утренний слот (после «ок» Владимира)

1. Удалить оба мёртвых коннектора (`openclaw` и `jackie` на `trycloudflare.com`) и их старые `Authorization`-заголовки из `~/.claude.json`.
2. Если агентам Claude Code в CC нужен HTTP MCP Джеки — подключить его на постоянном `https://mcp.salutem.solutions/...` (с минимальными read-only правами).
3. Прописать `allowedMcpServers` в `~/.claude/settings.json` (включая `ssh-openclaw` с `StrictHostKeyChecking=accept-new`).
