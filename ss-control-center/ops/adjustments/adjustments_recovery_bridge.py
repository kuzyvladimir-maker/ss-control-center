#!/usr/bin/env python3
"""Мост сервер OpenClaw ↔ модуль возврата штрафов (salutemsolutions.info/adjustments).

Без модели, только stdlib. Живёт в /root/.openclaw/workspace/scripts/.
Реестры Джеки только ЧИТАЕТ — ни один CSV в data/adjustments/ не меняется.

Команды:
  push      раз в час: penalties/credits/queue.csv Salutem целиком → /api/adjustments/ledger-sync
            (модуль пересобирает кейсы, кредиты, ставит задания, пишет снимок для графиков)
  inbound   раз в час: письма Amazon «RE: [CASE …]» из amazon@salutem.solutions → /api/adjustments/inbound
  jobs      каждые 30 мин 08:15–20:45 ET: если прошлое задание модуля закрыто — забрать следующее в vps_queue
  report    вызывает исполнитель на VPS по итогам задания (см. текст задания)
  digest    18:00 ET: сводка дня в Telegram-топик 19167
  hourly    push + inbound

🔴 Один POST в Amazon, ноль повторов: если исполнитель не уверен, ушла ли форма, он
   отчитывается UNKNOWN_RESULT — задание дальше только проверяется чтением Case Lobby.
🔴 Seller Central — только VPS Salutem. AMZ Commerce на паузе: мост его не трогает.
"""
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

WS = Path(os.environ.get("ADJ_WS", "/root/.openclaw/workspace"))
CASES = WS / "data/adjustments/cases/salutem"
QUEUE_DIR = WS / "memory/vps_queue/tasks"
BODY_DIR = WS / "memory/vps_queue/bodies"
STATE = WS / ".state/adjustments_recovery_bridge"
BASE = os.environ.get("ADJ_BASE_URL", "https://salutemsolutions.info")
TOPIC = "-1003865266319:topic:19167"
MAILBOX = "amazon@salutem.solutions"
LOG = Path("/var/log/adjustments-recovery-bridge.log")


def log(msg):
    line = f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} {msg}"
    print(line)
    try:
        with LOG.open("a") as f:
            f.write(line + "\n")
    except OSError:
        pass


def token():
    tok = os.environ.get("JACKIE_API_TOKEN")
    if tok:
        return tok
    for line in open("/root/.openclaw/.env"):
        if line.startswith("JACKIE_API_TOKEN="):
            return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit("нет JACKIE_API_TOKEN")


def api(method, path, body=None, timeout=290):
    req = urllib.request.Request(
        BASE + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode())
        except Exception:
            return {"ok": False, "error": f"HTTP {e.code}"}
    except Exception as e:  # сеть, таймаут
        return {"ok": False, "error": str(e)[:300]}


def read_file(name):
    p = CASES / name
    if not p.exists():
        return {"text": None, "mtimeUtc": None}
    mtime = datetime.fromtimestamp(p.stat().st_mtime, timezone.utc).isoformat()
    return {"text": p.read_text(encoding="utf-8"), "mtimeUtc": mtime}


def cmd_push():
    body = {"store": "store1", "files": {k: read_file(f"{k}.csv") for k in ("penalties", "credits", "queue")}}
    res = api("POST", "/api/adjustments/ledger-sync", body)
    STATE.mkdir(parents=True, exist_ok=True)
    (STATE / "last_push.json").write_text(json.dumps({"at": datetime.now(timezone.utc).isoformat(), "result": res}, ensure_ascii=False, indent=1))
    if not res.get("ok"):
        log(f"push ОШИБКА: {res.get('error')}")
        return 1
    eng = res.get("engine") or {}
    log(f"push ok: penalties {res['ingest']['penalties']}, credits {res['ingest']['credits']}, cases {res['model']['cases']}, jobs +{eng.get('created', 0)}")
    return 0


# --- Почта -------------------------------------------------------------------

def gog(*args):
    r = subprocess.run(["gog", "-a", MAILBOX, *args], capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip()[:300])
    return r.stdout


def _text_of(msg):
    """Тело письма из JSON gog: берём первое текстовое поле, которое есть."""
    for key in ("body", "text", "plain", "snippet"):
        v = msg.get(key)
        if isinstance(v, str) and v.strip():
            return v
    payload = msg.get("payload") or {}
    return json.dumps(payload)[:20000]


def cmd_inbound():
    seen_file = STATE / "inbound_seen.txt"
    STATE.mkdir(parents=True, exist_ok=True)
    seen = set(seen_file.read_text().split()) if seen_file.exists() else set()
    try:
        listing = gog("gmail", "messages", "list", "newer_than:3d from:amazon subject:CASE", "--max", "40", "-p")
    except Exception as e:
        log(f"inbound: почта недоступна ({e}) — пропуск")
        return 1
    msgs = []
    for line in listing.splitlines():
        parts = line.split("\t")
        if not parts or parts[0] in ("", "ID") or parts[0] in seen:
            continue
        mid = parts[0]
        try:
            full = json.loads(gog("gmail", "get", mid, "-j"))
        except Exception as e:
            log(f"inbound: письмо {mid} не прочитано ({e})")
            continue
        m = full.get("message", full)
        headers = {h.get("name", "").lower(): h.get("value", "") for h in (m.get("headers") or m.get("payload", {}).get("headers") or []) if isinstance(h, dict)}
        msgs.append({
            "messageId": mid,
            "subject": m.get("subject") or headers.get("subject") or (parts[4] if len(parts) > 4 else ""),
            "body": _text_of(m),
            "receivedAt": m.get("date") or headers.get("date") or None,
        })
    if not msgs:
        return 0
    res = api("POST", "/api/adjustments/inbound", {"messages": msgs})
    if res.get("ok"):
        with seen_file.open("a") as f:
            for m in msgs:
                f.write(m["messageId"] + "\n")
        kinds = [f"{r.get('caseId')}:{r.get('kind')}" for r in res.get("results", []) if r.get("matched")]
        log(f"inbound ok: {len(msgs)} писем → {', '.join(kinds) or 'без номера кейса'}")
        return 0
    log(f"inbound ОШИБКА: {res.get('error')}")
    return 1


# --- Задания для VPS ------------------------------------------------------------

TYPE_RU = {
    "FILE_NEW": "Подать новый Email-кейс",
    "REFILE": "Переподать отказанные строки новым Email-кейсом",
    "FOLLOW_UP": "Напомнить в существующем кейсе (Reply)",
    "ASK_ORDER_LIST": "Запросить в кейсе список заказов к кредиту (Reply)",
    "REPLY": "Ответить в кейсе (Reply)",
    "HARVEST_AUDIT": "Снять Transaction Details (замер) — только чтение",
    "VERIFY_PAYMENTS": "Сверить Payments → Transaction View — только чтение",
}


def open_adj_tasks():
    out = []
    for p in QUEUE_DIR.glob("adj-*.md"):
        head = p.read_text(encoding="utf-8").split("---", 2)[1] if p.read_text(encoding="utf-8").startswith("---") else ""
        status = next((l.split(":", 1)[1].strip() for l in head.splitlines() if l.startswith("status:")), "")
        if status in ("ready", "running", "needs-spec"):
            out.append(p.name)
    return out


DEFAULT_STEPS = ("We reviewed each adjustment in Payments and Transaction Details, compared the label we purchased "
                 "through Buy Shipping with the carrier billing, and confirmed our packaging and declared weight.")


def steps_text(j):
    """Текст для обязательного поля «What steps have you taken already?» (форма My issue is not listed)."""
    if j.get("stepsTaken"):
        return j["stepsTaken"]
    prev = j.get("parentCaseId")
    tail = f" We raised these charges before in case {prev}; the decision did not explain the charge, so we are submitting a new request with a different basis." if prev else ""
    return DEFAULT_STEPS + tail


def task_text(j):
    jid = j["id"]
    orders = j.get("orderIds") or []
    write = j["type"] in ("FILE_NEW", "REFILE", "FOLLOW_UP", "ASK_ORDER_LIST", "REPLY")
    live = j.get("mode") == "LIVE"
    body_file = BODY_DIR / f"adj-{jid}.txt"
    steps_file = BODY_DIR / f"adj-{jid}.steps.txt"
    deadline = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(hours=24)
    report = f"python3 scripts/adjustments_recovery_bridge.py report {jid} --token {j['claimToken']}"
    lines = [
        "---",
        f"id: adj-{jid}",
        "kind: case-reply" if write else "kind: sc-snapshot",
        "status: ready",
        f'topic: "telegram:{TOPIC}"',
        "model: opus",
        f"priority: {2 if write else 4}",
        f'deadline: "{deadline.isoformat().replace("+00:00", "Z")}"',
        'not_before: ""',
        "agent: jackie",
        'requested_by: "модуль /adjustments (решатель возврата штрафов, план Владимира 16.12)"',
        f'why: "{(j.get("resultNote") or "").splitlines()[0][:160]}"',
        f'deliverable: "{"номер кейса в Case Lobby + скриншот" if j["type"] in ("FILE_NEW", "REFILE") else "отчёт и скриншот"}"',
        f"exec_mode: {'live' if live else 'stop-before-send'}" if write else "exec_mode: live",
        f"body_sha256: {j.get('bodySha256') or ''}",
        f"body_file: {body_file}" if j.get("body") else "",
        "attempts: 0",
        "---",
        "# Цель",
        f"{TYPE_RU.get(j['type'], j['type'])} в Seller Central Salutem по заданию модуля {jid}.",
        "",
        "# Контекст",
        "- Аккаунт Salutem Solutions, только VPS Salutem, Chrome профиль `Default`. Seller Central с сервера и iMac запрещён. AMZ Commerce на паузе.",
        f"- Заказы ({len(orders)}): {', '.join(orders) if orders else '—'}. Сумма: ${j.get('amountCents', 0) / 100:.2f}.",
    ]
    if j.get("caseId"):
        lines.append(f"- Кейс для ответа: {j['caseId']} (Case Log → этот кейс → Reply).")
    if j.get("parentCaseId"):
        lines.append(f"- Предыдущий кейс (отказ/закрыт): {j['parentCaseId']}. Новый кейс — отдельный Email-кейс, не Reply в старый.")
    if j.get("body"):
        lines.append(f"- Тема: {j.get('subject') or ''}")
        lines.append(f"- Текст лежит в `{body_file}` (sha256 {j.get('bodySha256')}). Вставлять ТОЛЬКО этот текст, без правок.")
    lines += ["", "# Шаги"]
    new_case = j["type"] in ("FILE_NEW", "REFILE") or (write and not j.get("caseId"))
    if new_case:
        lines += [
            "1. Preflight: VPS Salutem, вход в Seller Central Salutem подтверждён на странице (имя аккаунта), чужая RDP-сессия не выбивается.",
            "2. Precheck: Case Log → поиск по каждому заказу. Если по этим заказам уже есть кейс, созданный ПОСЛЕ " + (j.get("parentCaseId") or "—") + " и открытый, — не подавать, отчёт BLOCKED с номером найденного кейса.",
            "3. Help → Get Support → Selling on Amazon → Shipping / Buy Shipping → Carrier adjustment dispute; если такого пункта нет — «My issue is not listed». Канал: Email.",
            f"4. Описание — содержимое `{body_file}` целиком. Обязательное поле «What steps have you taken already?» — содержимое `{steps_file}` целиком. Поле темы, если оно есть, — тема из задания; если поля темы нет, пропустить.",
            "   Если буфер RDP не работает — набрать текст печатью (ss_hands type), затем сверить по скриншоту поля, что текст совпадает с файлом полностью (начало, суммы, номера заказов, конец). sha в отчёте тогда не указывать.",
            "5. Скриншоты заполненной формы ДО отправки, все три обязательны: (а) начало описания, (б) конец описания (суммы и подпись), (в) заполненное поле «What steps have you taken already?» и тема. Пути всех трёх — в --note отчёта.",
            "6. " + ("Нажать Continue. Если Amazon показал «Suggested description» — нажать «Use original text» и убедиться, что в поле снова НАШ текст (скриншот). На шаге «Troubleshoot issue» НЕ уходить в FBA «Weights and Dimensions» и «financial transaction details»: выбрать путь mfn_buy_shipping → Other → Contact associate → «Get help with Buy Shipping», указать номер первого заказа из задания (рабочий путь 17–18.12). Выбрать Email. Скриншот. Затем Send ОДИН раз." if live else "НЕ отправлять: режим stop-before-send. Отчёт STOPPED_BEFORE_SUBMIT со скриншотом формы."),
            "7. " + ("Case Log: найти новый кейс, записать номер, скриншот Case Log с номером." if live else "Закрыть форму без отправки."),
        ]
    elif write:
        lines += [
            "1. Preflight как обычно (VPS Salutem, аккаунт Salutem на странице).",
            f"2. Case Log → кейс {j.get('caseId')}. Если кейс закрыт и Reply недоступен — отчёт BLOCKED «кейс закрыт» (модуль переподаст сам).",
            f"3. Reply: вставить текст из `{body_file}` целиком (при неработающем буфере — печатью, со сверкой по скриншоту).",
            "4. Скриншоты перед отправкой: начало и конец текста ответа (пути — в --note).",
            "5. " + ("Send ОДИН раз, скриншот кейса с нашим ответом." if live else "НЕ отправлять (stop-before-send): отчёт STOPPED_BEFORE_SUBMIT со скриншотом."),
        ]
    else:
        lines += ["1. Preflight (VPS Salutem).", "2. Выполнить только чтение по описанию:", "", j.get("body") or "", "", "3. Скриншоты экранов, результат — в note отчёта."]
    lines += [
        "",
        "# Критерий готовности",
        "- Подача: номер нового кейса виден в Case Log и есть скриншот." if new_case else "- Скриншот результата и отчёт в модуль.",
        "",
        "# Запрещено",
        "- Отправлять форму второй раз. Если не ясно, ушла ли форма, — НЕ повторять, отчёт UNKNOWN_RESULT.",
        "- Менять текст. Писать покупателям. Платёж свыше $50 без вопроса Владимиру.",
        "- Seller Central — только VPS Salutem. В чужое окно не жать; диалоги Chrome «Allow remote debugging» не нажимать.",
        "- Если шаг не получается дважды подряд — BLOCKED с причиной, не долбить.",
        "",
        "# Как отчитаться",
        f"- Подано: `{report} --outcome DONE --case-id <номер> --evidence <путь к скриншоту Case Log> --sha <sha256 текста>`",
        f"- Остановка перед отправкой: `{report} --outcome STOPPED_BEFORE_SUBMIT --evidence <скриншот формы>`",
        f"- Не получилось: `{report} --outcome BLOCKED --note \"причина\"`; результат неизвестен: `--outcome UNKNOWN_RESULT`.",
        f"- Затем `python3 scripts/vps_queue.py done adj-{jid} \"итог\"` (или block). Одно сообщение в topic с меткой `[🤖]`.",
    ]
    return "\n".join(l for l in lines if l is not None) + "\n"


def cmd_jobs(limit=1):
    busy = open_adj_tasks()
    if busy:
        log(f"jobs: в очереди уже есть задания модуля ({', '.join(busy)}) — новое не беру")
        return 0
    res = api("POST", "/api/adjustments/jobs/claim", {"worker": "openclaw-adj-bridge", "limit": limit})
    if not res.get("ok"):
        log(f"jobs ОШИБКА: {res.get('error')}")
        return 1
    QUEUE_DIR.mkdir(parents=True, exist_ok=True)
    BODY_DIR.mkdir(parents=True, exist_ok=True)
    for j in res.get("jobs", []):
        if j.get("body"):
            bf = BODY_DIR / f"adj-{j['id']}.txt"
            bf.write_text(j["body"], encoding="utf-8")
            (BODY_DIR / f"adj-{j['id']}.steps.txt").write_text(steps_text(j), encoding="utf-8")
            if j.get("bodySha256") and hashlib.sha256(j["body"].encode()).hexdigest() != j["bodySha256"]:
                log(f"jobs: хеш текста {j['id']} не совпал — задание не ставлю")
                continue
        (QUEUE_DIR / f"adj-{j['id']}.md").write_text(task_text(j), encoding="utf-8")
        log(f"jobs: поставлено adj-{j['id']} {j['type']} {j.get('mode')} ${j.get('amountCents', 0) / 100:.2f}")
    return 0


def cmd_report(argv):
    import argparse

    ap = argparse.ArgumentParser(prog="report")
    ap.add_argument("job")
    ap.add_argument("--token", required=True)
    ap.add_argument("--outcome", required=True, choices=["DONE", "BLOCKED", "UNKNOWN_RESULT", "STOPPED_BEFORE_SUBMIT"])
    ap.add_argument("--case-id")
    ap.add_argument("--evidence")
    ap.add_argument("--note")
    ap.add_argument("--sha")
    a = ap.parse_args(argv)
    res = api("POST", f"/api/adjustments/jobs/{a.job}/report", {
        "claimToken": a.token, "outcome": a.outcome, "caseId": a.case_id, "evidenceRef": a.evidence,
        "note": a.note, "submittedBodySha256": a.sha,
    })
    print(json.dumps(res, ensure_ascii=False))
    log(f"report {a.job} {a.outcome}: {res}")
    return 0 if res.get("ok") else 1


def cmd_digest():
    res = api("GET", "/api/adjustments/digest", timeout=120)
    if not res.get("ok"):
        log(f"digest ОШИБКА: {res.get('error')}")
        return 1
    r = subprocess.run(["openclaw", "message", "send", "--channel", "telegram", "--target", TOPIC, "--message", res["text"]], capture_output=True, text=True, timeout=120)
    log(f"digest отправлен rc={r.returncode}")
    return r.returncode


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "hourly"
    if cmd == "push":
        return cmd_push()
    if cmd == "inbound":
        return cmd_inbound()
    if cmd == "hourly":
        rc = cmd_push()
        return cmd_inbound() or rc
    if cmd == "jobs":
        return cmd_jobs()
    if cmd == "cancel":
        res = api("POST", f"/api/adjustments/jobs/{sys.argv[2]}/cancel", {"reason": " ".join(sys.argv[3:]) or "отменено"})
        print(json.dumps(res, ensure_ascii=False))
        return 0 if res.get("ok") else 1
    if cmd == "report":
        return cmd_report(sys.argv[2:])
    if cmd == "digest":
        return cmd_digest()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
