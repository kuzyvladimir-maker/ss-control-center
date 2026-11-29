#!/usr/bin/env python3
"""Очередь задач VPS: файлы memory/vps_queue/tasks/*.md с frontmatter.
next        — печатает JSON первой готовой задачи, если стол свободен (нет running,
              нет свежих скринов, аренда экрана свободна); иначе {}
claim ID    — берёт аренду экрана SS (owner vpsq-<ID>, mode worker), затем status: running,
              attempts+1. Экран занят чужой арендой → rc 75, задача остаётся ready.
done ID MSG — status: done, итог в Result, освобождает аренду vpsq-<ID>
block ID MSG— status: blocked, причина, освобождает аренду vpsq-<ID>
owner ID    — печатает SS_SCREEN_OWNER для исполнителя (vpsq-<ID>)
lint        — проверка полноты ТЗ (обязательные разделы), неполные -> needs-spec

Порядок `next`: (priority, deadline, id); priority 0 = ответы покупателям (kind: cs-reply),
deadline — ISO-время или дата (без него — в конец), not_before в будущем — не запускать.
Поле kind необязательно; для kind: cs-reply lint дополнительно требует hub_task_id,
order_id, body_sha256 и body_file с совпадающим хешем. Свежие media/*.png не задерживают
cs-reply (арбитраж только по аренде экрана).
done/block и снятие умершей аренды сначала гасят СВОЙ RDP-транспорт (юнит запущен с
SS_SCREEN_OWNER=vpsq-<ID>), потом освобождают аренду: иначе следующий цикл упирается
в транспорт без владельца и вся полоса VPS стоит (затор 28–29.11.2026).

Исполнитель: `export SS_SCREEN_OWNER=$(python3 scripts/vps_queue.py owner ID)` перед любым
`scripts/ss_hands.sh up|shot|click|type|key|scroll`. Чужую аренду не трогаем никогда;
просроченную аренду другой задачи очереди (vpsq-*) снимаем только если та задача уже
не running (умерший исполнитель), иначе ждём.
"""
import sys, re, json, subprocess, glob, os, time, shlex, hashlib, datetime
WS = os.environ.get("VPS_QUEUE_WS", "/root/.openclaw/workspace")
D = os.environ.get("VPS_QUEUE_DIR", "/root/.openclaw/workspace/memory/vps_queue/tasks")
REQ = ["# Цель", "# Контекст", "# Шаги", "# Критерий готовности", "# Запрещено", "# Как отчитаться"]
LEASE = os.environ.get("VPS_QUEUE_LEASE_SCRIPT", "/root/.openclaw/workspace/scripts/ss_screen_lease.py")
HANDS = os.environ.get("VPS_QUEUE_HANDS", "/root/.openclaw/workspace/scripts/ss_hands.sh")
RDP_UNIT = "ss-hands-rdp.service"
CS_REPLY_FIELDS = ("hub_task_id", "order_id", "body_sha256", "body_file", "store_index")
LEASE_SECONDS = 3900  # executor timeout 3600 s + запас

def owner_of(i): return "vpsq-" + i

def lease(*args):
    return subprocess.run(["python3", LEASE, *args], capture_output=True, text=True, timeout=30)

def lease_status():
    r = lease("status")
    try: return json.loads(r.stdout or "null")
    except ValueError: return {"owner": "unreadable"}

def transport_owner():
    """None — RDP-транспорт не активен; иначе SS_SCREEN_OWNER из окружения юнита ('' если нет)."""
    try:
        r = subprocess.run(["systemctl", "show", "-p", "ActiveState", "-p", "Environment", RDP_UNIT],
                           capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    props = dict(l.partition("=")[::2] for l in r.stdout.splitlines())
    if props.get("ActiveState") != "active":
        return None
    try: env = shlex.split(props.get("Environment", ""))
    except ValueError: return ""
    for e in env:
        if e.startswith("SS_SCREEN_OWNER="):
            return e.split("=", 1)[1]
    return ""

def stop_own_transport(owner):
    """Погасить RDP-транспорт, только если его запустил именно owner. Возвращает итог строкой."""
    if transport_owner() != owner:
        return "no own transport"
    x = lease_status()
    if x and x.get("owner") not in (owner, None):
        return "own transport left up: lease held by " + str(x.get("owner"))
    # ss_hands.sh down требует действующую аренду этого же владельца; продление своей
    # (даже просроченной) аренды разрешено самим ss_screen_lease.py.
    if lease("check", "--owner", owner).returncode:
        lease("acquire", "--owner", owner, "--mode", "worker", "--seconds", "300")
    r = subprocess.run(["bash", HANDS, "down"], capture_output=True, text=True, timeout=120,
                       env={**os.environ, "SS_SCREEN_OWNER": owner})
    left = transport_owner() == owner
    return ("own transport stopped" if not left else
            "own transport still active after down rc=%s: %s" % (r.returncode, (r.stderr or r.stdout).strip()[:200]))

def reap_dead_queue_lease():
    """Снять только просроченную аренду vpsq-* задачи, которая уже не running."""
    x = lease_status()
    if not x or not str(x.get("owner", "")).startswith("vpsq-") or x.get("expiresAt", 0) > time.time():
        return
    tid = x["owner"][5:]
    r = glob.glob(f"{D}/{tid}.md")
    if r and load(r[0])[0].get("status") == "running":
        return
    stop_own_transport(x["owner"])
    lease("release", "--owner", x["owner"])

def load(p):
    t = open(p).read()
    m = re.match(r"---\n(.*?)\n---\n(.*)", t, re.S)
    fm = {}
    for l in m.group(1).splitlines():
        k, _, v = l.partition(":")
        fm[k.strip()] = v.split("#")[0].strip().strip('"')
    return fm, m.group(2), t

def setfield(p, k, v):
    t = open(p).read()
    if re.search(rf"^{k}:", t, re.M):
        t = re.sub(rf"^{k}:.*$", f"{k}: {v}", t, count=1, flags=re.M)
    else:
        t = t.replace("\n---\n", f"\n{k}: {v}\n---\n", 1)
    open(p, "w").write(t)

def path(i):
    if os.path.exists(f"{D}/{i}.md"): return f"{D}/{i}.md"
    r = glob.glob(f"{D}/{i}*.md")
    if not r: sys.exit(f"нет задачи {i}")
    return r[0]

def desk_busy():
    now = time.time()
    for f in glob.glob(os.environ.get("VPS_QUEUE_DESK_GLOB", "/root/.openclaw/workspace/media/*.png")):
        if now - os.path.getmtime(f) < 300: return True
    return False

def when(v, default):
    """ISO-время или дата → epoch; пусто/непонятно → default."""
    v = (v or "").strip()
    if not v: return default
    try:
        d = datetime.datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return default
    if d.tzinfo is None: d = d.replace(tzinfo=datetime.timezone.utc)
    return d.timestamp()

def prio(fm):
    try: return int(fm.get("priority", 9))
    except ValueError: return 9

def lint_cs_reply(fm):
    miss = [k for k in CS_REPLY_FIELDS if not fm.get(k)]
    if miss: return ["нет полей: " + ", ".join(miss)]
    out = []
    if fm.get("id") != "cs-" + fm["hub_task_id"]: out.append("id должен быть cs-<hub_task_id>")
    if fm["store_index"] != "1": out.append("store_index должен быть 1")
    if not re.fullmatch(r"\d{3}-\d{7}-\d{7}", fm["order_id"]): out.append("order_id не в формате Amazon")
    if not re.fullmatch(r"[0-9a-f]{64}", fm["body_sha256"]): out.append("body_sha256 не hex SHA-256")
    bf = fm["body_file"] if os.path.isabs(fm["body_file"]) else os.path.join(WS, fm["body_file"])
    try:
        if hashlib.sha256(open(bf, "rb").read()).hexdigest() != fm["body_sha256"]:
            out.append("хеш body_file не совпадает с body_sha256")
    except OSError:
        out.append("body_file не читается")
    return out

def lint_one(p):
    fm, body, _ = load(p)
    miss = [r for r in REQ if r not in body]
    steps = body.split("# Шаги")[-1].split("# Критерий")[0] if "# Шаги" in body else ""
    if not re.search(r"^\s*\d+\.\s+\S", steps, re.M): miss.append("пустые шаги")
    if fm.get("kind") == "cs-reply": miss += lint_cs_reply(fm)
    return miss

cmd = sys.argv[1] if len(sys.argv) > 1 else "next"
if cmd == "owner":
    print(owner_of(load(path(sys.argv[2]))[0]["id"]))
elif cmd == "lint":
    for p in sorted(glob.glob(f"{D}/*.md")):
        fm, _, _ = load(p)
        if fm.get("status") in ("done",): continue
        m = lint_one(p)
        if m and fm.get("status") == "ready":
            setfield(p, "status", "needs-spec")
        print(os.path.basename(p), fm.get("status"), "НЕПОЛНОЕ: " + ", ".join(m) if m else "ok")
elif cmd == "next":
    tasks = []
    for p in glob.glob(f"{D}/*.md"):
        fm, _, _ = load(p)
        tasks.append((p, fm))
    reap_dead_queue_lease()
    if any(f.get("status") == "running" for _, f in tasks) or lease_status(): print("{}"); sys.exit()
    now = time.time()
    ready = sorted([x for x in tasks if x[1].get("status") == "ready" and when(x[1].get("not_before"), 0) <= now
                    and not lint_one(x[0])],
                   key=lambda x: (prio(x[1]), when(x[1].get("deadline"), float("inf")), x[1].get("id", "")))
    if not ready: print("{}"); sys.exit()
    p, fm = ready[0]
    # Свежие скрины — эвристика для кронов без аренды; ответ покупателю ждёт только аренду.
    if fm.get("kind") != "cs-reply" and desk_busy(): print("{}"); sys.exit()
    print(json.dumps({"id": fm["id"], "kind": fm.get("kind", ""), "model": fm.get("model", "opus"),
                      "topic": fm.get("topic"), "file": p}, ensure_ascii=False))
elif cmd == "claim":
    p = path(sys.argv[2]); fm, _, _ = load(p)
    reap_dead_queue_lease()
    r = lease("acquire", "--owner", owner_of(fm["id"]), "--mode", "worker", "--seconds", str(LEASE_SECONDS))
    if r.returncode:
        print(json.dumps({"claimed": False, "reason": (r.stderr or r.stdout).strip()}, ensure_ascii=False)); sys.exit(75)
    setfield(p, "status", "running"); setfield(p, "attempts", int(fm.get("attempts", 0)) + 1)
    print(json.dumps({"claimed": True, "SS_SCREEN_OWNER": owner_of(fm["id"])}))
elif cmd in ("done", "block"):
    p = path(sys.argv[2]); fm, _, _ = load(p)
    setfield(p, "status", "done" if cmd == "done" else "blocked")
    open(p, "a").write(f"\n# Result\n{time.strftime('%d.%m %H:%M')} {sys.argv[3] if len(sys.argv)>3 else ''}\n")
    # Сначала свой транспорт, потом аренда — иначе остаётся RDP без владельца (затор 29.11).
    print("transport:", stop_own_transport(owner_of(fm["id"])))
    x = lease_status()
    if x and x.get("owner") == owner_of(fm["id"]):
        lease("release", "--owner", owner_of(fm["id"]))
