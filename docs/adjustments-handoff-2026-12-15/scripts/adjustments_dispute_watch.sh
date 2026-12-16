#!/bin/bash
# Сторож конвейера диспутов по shipping adjustments.
# Раз в час (8-20 ET) сам проверяет почтовые ящики на ОТВЕТЫ Amazon по поданным кейсам
# и будит Джеки только когда пришло что-то новое. Раз в сутки — напоминание про measure-sync.
set -u
WS=/root/.openclaw/workspace
SEEN="$WS/data/adjustments/dispute_seen_mail.txt"
LOG=/var/log/adjustments-dispute-watch.log
TARGET="-1003865266319:topic:19167"
mkdir -p "$(dirname "$SEEN")"; touch "$SEEN"

NEW=""
for acct in amazon@salutem.solutions amz.commerce@salutem.solutions; do
  while IFS=$'\t' read -r id thread date from subject rest; do
    [ -z "${id:-}" ] && continue
    [ "$id" = "ID" ] && continue
    case "$subject" in
      RE:*CASE*|*"RE:[CASE"*) ;;
      *) continue ;;
    esac
    grep -qx "$id" "$SEEN" && continue
    echo "$id" >> "$SEEN"
    NEW="${NEW}\n- ${acct} · ${date} · ${subject}"
  done < <(gog -a "$acct" gmail messages list 'newer_than:3d from:amazon' --max 30 -p 2>/dev/null)
done

if [ -n "$NEW" ]; then
  MSG=$(printf 'Сторож Adjustments: пришёл ОТВЕТ Amazon по поданному кейсу.%b\n\nПрочитай письмо через gog, разбери решение, обнови статус строк в модуле и доложи Владимиру коротко: отказ или возврат, на какую сумму, что делать дальше.' "$NEW")
  /usr/bin/env openclaw message send --channel telegram --target "$TARGET" --message "$MSG" >> "$LOG" 2>&1 \
    || echo "$(date -Is) отправка не удалась" >> "$LOG"
fi

# Пассивное ежедневное напоминание убрано 05.10.2026: коммуникацию ведёт крон amazon-adjustments-communicator.
