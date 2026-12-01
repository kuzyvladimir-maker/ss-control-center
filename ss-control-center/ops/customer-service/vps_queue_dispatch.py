#!/usr/bin/env python3
"""Диспетчер файловой очереди VPS для событий systemd и command-cron (без модели).

Почему command-cron: запланированный agentTurn получает только self-scoped `automations`
(status/list/get/remove/runs/next_check, без add) — это задокументированная граница
OpenClaw, не баг. Решение «какую задачу запускать» здесь детерминированное, модель
не получает права создавать задания.

Шаги: lint → next → claim (аренда экрана) → одноразовый isolated agentTurn-исполнитель
через `openclaw cron add` → проверка `openclaw cron get`. Если создание отклонено,
`vps_queue.py block` освобождает аренду. Для принятого задания аренду освобождает исполнитель.
Нечего делать / экран занят → печатает NO_REPLY, rc 0.

kind: cs-reply (ответ покупателю, одобренный владельцем в хабе) получает отдельный короткий
промпт: только шаги scripts/cs_reply_exec.py по порядку, таймаут 1200 с.
Любой исполнитель заканчивает `ss_hands.sh down`, затем `vps_queue.py done|block`
(done|block и сам гасит свой транспорт — это страховка от затора 29.11.2026).

Тестовый режим: VPS_QUEUE_DIR, SS_SCREEN_LEASE_DIR, VPS_QUEUE_DESK_GLOB передаются
исполнителю в тексте задания; VPS_DISPATCH_DELIVERY=none отключает доставку в topic.
"""
import datetime, fcntl, json, os, subprocess, sys
from pathlib import Path

WS = "/root/.openclaw/workspace"
Q = [sys.executable, f"{WS}/scripts/vps_queue.py"]
DISPATCH_LOCK = "/tmp/vps-queue-dispatch.lock"
QUEUE_DIR = Path("/root/.openclaw/workspace/memory/vps_queue/tasks")
PENDING = Path("/run/sscc-vps-queue-dispatch.pending")
MODELS = {"opus": "anthropic/claude-opus-5-5", "sonnet": "anthropic/claude-sonnet-5-5",
          "haiku": "anthropic/claude-haiku-5-5"}
# Исполнителю нужны только shell, файлы и просмотр скриншотов; без automations/sessions/message.
EXEC_TOOLS = "exec,process,read,write,edit,apply_patch,ls,view_image"
ENV_KEYS = ("VPS_QUEUE_DIR", "SS_SCREEN_LEASE_DIR", "VPS_QUEUE_DESK_GLOB")


def q(*a):
    return subprocess.run([*Q, *a], capture_output=True, text=True, timeout=60, cwd=WS)


def oc(*a):
    return subprocess.run(["openclaw", "cron", *a], capture_output=True, text=True, timeout=90, cwd=WS)


def block(tid, why):
    q("block", tid, f"диспетчер: {why}")
    print(f"vps-queue-dispatch: {tid} blocked: {why}", file=sys.stderr)
    sys.exit(1)


def queue_paths():
    tasks = Path(os.environ.get("VPS_QUEUE_DIR", QUEUE_DIR))
    owner = Path(os.environ.get("SS_SCREEN_LEASE_DIR", "/run/ss-screen")) / "owner.json"
    pending = PENDING if tasks == QUEUE_DIR else tasks.parent / ".dispatch.pending"
    return tasks, owner, pending


def queue_revision(tasks, owner):
    # Directory mtime alone cannot see an in-place edit to an existing file.
    revision = []
    for path in [*sorted(tasks.glob("*.md")), owner]:
        try:
            stat = path.stat()
            revision.append((path, stat.st_ino, stat.st_size, stat.st_mtime_ns))
        except FileNotFoundError:
            pass
    return revision


def main():
    tasks, owner, pending = queue_paths()
    with open(DISPATCH_LOCK, "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if not pending.exists():
                print("NO_REPLY"); return
            # A level-triggered wake must not loop while the cron owns the lock.
            fcntl.flock(lock, fcntl.LOCK_EX)
        for _ in range(4):
            pending.unlink(missing_ok=True)
            before = queue_revision(tasks, owner)
            if tasks == QUEUE_DIR:
                from cs_reply_uia_runner import wake_after_screen_release
                wake_after_screen_release()
            dispatch_one()
            if not pending.exists() and queue_revision(tasks, owner) == before:
                break
            # A concurrent task change or a screen release requires a fresh
            # choice. The file watcher records later events even after this
            # final check, independently of how long the current service runs.
        else:
            # Under continuous producer writes, hand the recorded wake back to
            # systemd instead of holding the dispatch lock indefinitely.
            pending.touch()
    print("NO_REPLY")


def dispatch_one():
    # A producer can write a task in place. Checking an unfinished file must
    # not rewrite it to needs-spec while the producer is filling in the steps.
    r = q("lint", "--check")
    if r.returncode:
        print(r.stdout + r.stderr, file=sys.stderr); sys.exit(1)
    r = q("next")
    last = (r.stdout.strip().splitlines() or ["{}"])[-1]
    task = json.loads(last) if r.returncode == 0 else None
    if task is None:
        print(r.stdout + r.stderr, file=sys.stderr); sys.exit(1)
    if not task:
        return
    tid, f = task["id"], task["file"]
    c = q("claim", tid, f)
    if c.returncode == 75:
        return
    if c.returncode:
        print(c.stdout + c.stderr, file=sys.stderr); sys.exit(1)

    env = " ".join(f"{k}={os.environ[k]}" for k in ENV_KEYS if os.environ.get(k))
    envx = f"export {env} && " if env else ""
    down = f"`{envx}SS_SCREEN_OWNER=$(python3 scripts/vps_queue.py owner {tid}) bash scripts/ss_hands.sh down`"
    msg = (
        f"Ты исполнитель очереди VPS. Сначала `cd {WS}` {('и `export ' + env + '`') if env else ''}. "
        f"Прочитай целиком файл {f} и выполни задачу строго по его разделам Шаги, Запрещено, "
        f"Критерий готовности. Ничего не додумывай: чего не хватает в ТЗ — "
        f"`{envx}python3 scripts/vps_queue.py block {tid} \"чего не хватило\"` и отчёт. "
        f"Аренда экрана уже взята при claim: перед ЛЮБЫМ вызовом scripts/ss_hands.sh выполни "
        f"`{envx}export SS_SCREEN_OWNER=$(python3 scripts/vps_queue.py owner {tid})`, затем "
        f"`bash scripts/ss_hands.sh up` (маршрут только tailnet, preflight сам сверяет хост; "
        f"публичный IP не использовать). Чужую аренду не снимать и не перехватывать. Код 75 от "
        f"ss_hands.sh = нет аренды/не тот хост — не обходить, а vps_queue.py block {tid} с текстом "
        f"ошибки. Перед работой с экраном :92 прочитай memory/rule_vps_busy_retry.md. Из этого "
        f"запуска детей и заданий не создавать. Финальный ответ — отчёт по разделу «Как "
        f"отчитаться» (его доставит планировщик). В конце обязательно сначала {down} (гасит "
        f"твой RDP-транспорт), затем "
        f"`{envx}python3 scripts/vps_queue.py done|block {tid} \"итог\"` — это освобождает аренду "
        f"экрана; вызвать даже при ошибке."
    )
    timeout = "3600"
    if task.get("kind") == "cs-reply":
        hub = tid[3:] if tid.startswith("cs-") else tid
        ex = f"{envx}python3 scripts/cs_reply_exec.py {hub}"
        msg = (
            f"Ты исполнитель очереди VPS для ответа покупателю Amazon (kind cs-reply). Сначала `cd {WS}`"
            f"{(' и `export ' + env + '`') if env else ''}. Прочитай целиком файл {f}. Текст ответа "
            f"утверждён владельцем в хабе; ты его не читаешь вслух, не меняешь и не решаешь, что писать. "
            f"Выполняй ТОЛЬКО шаги помощника строго по порядку: `{ex} preflight`, `{ex} focus`, "
            f"`{ex} locate`, `{ex} precheck --thread-reviewed`, `{ex} fill`, `{ex} send`, `{ex} verify`. "
            f"После каждого шага прочитай его JSON и посмотри скриншоты из поля shots (view_image). "
            f"Если стандартные координаты не подходят к экрану, передай свои флагами шага "
            f"(`{ex} <шаг> --help`); `{ex} shot` и `{ex} scroll N` — только посмотреть/прокрутить. "
            f"Флаг --thread-reviewed ставь, только если на скриншоте ветки последним идёт сообщение "
            f"покупателя, а не наш ответ. Никогда не вызывай scripts/ss_hands.sh click/type/key сам, "
            f"ничего не нажимай в Seller Central мимо помощника, не обходи его отказы, не создавай "
            f"заданий и детей. Ненулевой код или state blocked/failed у любого шага — сразу переходи к "
            f"отчёту. Помощник сам запрещает второй Send и повтор после неясного результата. В конце "
            f"ВСЕГДА `{ex} report` — он отчитывается в хаб, гасит RDP и закрывает задачу очереди; если "
            f"report упал, выполни {down} и `{envx}python3 scripts/vps_queue.py block {tid} \"report "
            f"failed\"`. Финальный ответ — одна строка по разделу «Как отчитаться»."
        )
        timeout = "1200"
    # The CLI resolves this relative to the gateway submission, after startup.
    # The worker can take its already-acquired screen as soon as it is scheduled.
    at = "3s"
    model = task.get("model") or "opus"
    args = ["add", "--name", f"vpsq-exec-{tid}", "--at", at, "--session", "isolated",
            "--delete-after-run", "--message", msg, "--model", MODELS.get(model, model),
            "--timeout-seconds", timeout, "--tools", EXEC_TOOLS, "--agent", "jackie", "--json"]
    topic = task.get("topic") or ""
    parts = topic.split(":")  # telegram:<chat>:topic:<thread>
    if os.environ.get("VPS_DISPATCH_DELIVERY") == "none" or len(parts) < 2:
        args += ["--no-deliver"]
    else:
        args += ["--announce", "--channel", parts[0], "--to", parts[1]]
        if len(parts) >= 4:
            args += ["--thread-id", parts[3]]
    a = oc(*args)
    if a.returncode:
        block(tid, f"не удалось создать запуск: {(a.stderr or a.stdout).strip()[:300]}")
    try:
        out = json.loads(a.stdout)
        jid = out.get("id") or (out.get("job") or {}).get("id")
    except ValueError:
        jid = None
    if not jid:
        block(tid, f"cron add без id: {a.stdout.strip()[:300]}")
    g = oc("get", jid, "--json")
    if g.returncode or jid not in g.stdout:
        # A quick one-shot can already be deleted when we ask for it. A
        # successful add with a job ID is authoritative: its executor still
        # owns the lease. Releasing it here could overlap two screen tasks.
        print(f"vps-queue-dispatch: accepted job {jid}, readback unavailable", file=sys.stderr)
    with open(f"{WS}/.state/vps-queue-dispatch.log", "a") as lf:
        lf.write(f"{datetime.datetime.now().isoformat(timespec='seconds')} dispatched {tid} -> {jid} at {at}\n")


if __name__ == "__main__":
    main()
