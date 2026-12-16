#!/bin/bash
# Один чанк добора группы `rest` через консоль Chrome на VPS Salutem (RDP-руки).
# usage: adjustments_run_chunk.sh [N]     N — сколько заказов в чанке (по умолчанию 40)
set -u
cd /root/.openclaw/workspace
H=scripts/ss_hands.sh
N="${1:-40}"
CONSOLE_X=1070; CONSOLE_Y=655

py_emit=$(python3 scripts/adjustments_emit_harvester.py "$N" /tmp/harvest.js) || exit 1
echo "$py_emit"
case "$py_emit" in *"chunk=0"*) echo "nothing pending"; exit 0;; esac

clear_input() { bash $H key ctrl+a >/dev/null; bash $H key Delete >/dev/null; }

bash $H click $CONSOLE_X $CONSOLE_Y >/dev/null; sleep 1
clear_input
DISPLAY=:92 xclip -selection clipboard -i /tmp/harvest.js
bash $H key ctrl+v >/dev/null; sleep 2
bash $H key Return >/dev/null
echo "harvester started"

for i in $(seq 1 40); do
  sleep 15
  clear_input
  bash $H type 'copy(JSON.stringify({p:window.__P,e:window.__ERR.length}))' >/dev/null; sleep 1
  bash $H key Return >/dev/null; sleep 3
  P=$(DISPLAY=:92 xclip -selection clipboard -o 2>/dev/null)
  echo "poll $i: $P"
  case "$P" in *DONE*) break;; esac
done

clear_input
bash $H type 'copy(JSON.stringify(window.__RES))' >/dev/null; sleep 1
bash $H key Return >/dev/null; sleep 6
DISPLAY=:92 xclip -selection clipboard -o > /tmp/chunk.json
python3 scripts/adjustments_merge_chunk.py /tmp/chunk.json
