#!/usr/bin/env python3
"""Hub -> VPS queue bridge for owner-approved buyer replies (command cron, no model).

One run:
1. Reconcile: every cs-reply queue task that ended (done / blocked / needs-spec) without a
   hub completion recorded by cs_reply_exec.py report is reported to the hub as UNKNOWN
   (terminal; the owner checks the thread by hand). It is never re-queued.
2. Poll `cs_tasks_list {store_index: 1, kind: SEND}` (QUEUED tasks; [] while the hub send
   switch is off). Validate the hub hash of the exact approved body, claim ONE task
   (`cs_task_claim`, atomic QUEUED -> CLAIMED) and write data/cs-reply/<id>/body.txt and
   memory/vps_queue/tasks/cs-<id>.md atomically (tmp + rename).
   A task the hub returned to QUEUED after NOT_ATTEMPTED (nothing typed, Send never clicked)
   is claimed again and its queue file reset to ready (at most 3 attempts).

--fixture FILE reads the task list from a JSON file instead of the hub, never contacts the hub
and forces exec_mode dry-run (supervised dry runs). --dry-run prints the plan without claiming
or writing. The bearer token comes from .secrets/cs_scan.env and is never printed.
Exec mode of new tasks: CS_REPLY_EXEC_MODE (dry-run | stop-before-send | live),
default stop-before-send.
"""
import argparse
import datetime as dt
import fcntl
import json
import os
import re
import sys
import time
from pathlib import Path

import cs_reply_exec as ex

LOG = ex.ROOT / '.state/cs-reply-bridge.log'
TOPIC = os.environ.get('CS_REPLY_TOPIC', 'telegram:-1003924739153:topic:42')
MAX_ATTEMPTS = 3
ENDED = ('done', 'blocked', 'needs-spec')


def log(msg):
    line = f'{dt.datetime.now().isoformat(timespec="seconds")} {msg}'
    print(line, file=sys.stderr)
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(LOG, 'a') as f:
            f.write(line + '\n')
    except OSError:
        pass


def safe(value, limit=120):
    """Frontmatter-safe single line: the queue parser splits on '#' and reads to end of line."""
    return re.sub(r'[\r\n#"]+', ' ', str(value or '')).strip()[:limit]


def validate(task):
    problems = []
    tid = str(task.get('id', ''))
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', tid):
        return ['unsafe or missing id']
    if not ex.ORDER_RE.fullmatch(str(task.get('amazonOrderId', ''))):
        problems.append('amazonOrderId malformed')
    payload = task.get('payload') or {}
    body = payload.get('body')
    if not isinstance(body, str) or not body.strip():
        problems.append('payload.body empty')
    elif ex.sha256(body) != str(task.get('bodySha256', '')).lower():
        problems.append('bodySha256 does not match payload.body')
    return problems


def unsupported(task):
    """Valid task the executor cannot perform: claimed and failed so the owner sees it."""
    payload = task.get('payload') or {}
    if payload.get('attachments'):
        return 'attachments are not supported by the VPS reply executor'
    if not safe(payload.get('buyerName')):
        return 'buyer name missing; the thread identity cannot be checked'
    return None


def write_atomic(path, data, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name('.' + path.name + '.tmp')
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, 'wb') as f:
        f.write(data if isinstance(data, bytes) else data.encode('utf-8'))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def task_file_text(task, exec_mode, source, claimed_at):
    tid = task['id']
    payload = task['payload']
    order, buyer = task['amazonOrderId'], safe(payload.get('buyerName'))
    fm = [
        ('id', f'cs-{tid}'), ('kind', 'cs-reply'), ('status', 'ready'), ('priority', '0'),
        ('deadline', f'"{safe(task.get("deadline"))}"'), ('model', 'opus'), ('agent', 'jackie'),
        ('topic', f'"{TOPIC}"'), ('requested_by', '"hub:owner-approval"'),
        ('why', f'"Approved buyer reply, order {order}; SLA 24h"'),
        ('deliverable', '"cs_task_complete posted to hub + one Telegram line"'),
        ('hub_task_id', tid), ('hub_source', source), ('store_index', '1'),
        ('account', '"Salutem Solutions / United States"'), ('order_id', order),
        ('buyer_name', f'"{buyer}"'), ('body_sha256', ex.sha256(payload['body'])),
        ('body_file', f'data/cs-reply/{tid}/body.txt'), ('exec_mode', exec_mode),
        ('approved_by', f'"{safe(task.get("approvedBy"))}"'), ('approved_at', f'"{safe(task.get("approvedAt"))}"'),
        ('approval_ref', f'"card:{safe(task.get("cardId"))}"'), ('claimed_at', f'"{claimed_at}"'), ('attempts', '0'),
    ]
    head = '\n'.join(f'{k}: {v}' for k, v in fm)
    h = f'scripts/cs_reply_exec.py {tid}'
    return f"""---
{head}
---
# Цель
В ветке заказа {order} (покупатель {buyer}) в Seller Central Salutem Solutions отправлен ровно один ответ с текстом из body_file (sha256 = body_sha256), и хаб получил cs_task_complete.

# Контекст
- Только VPS Salutem через scripts/ss_hands.sh (tailnet). Только профиль Chrome Default (аватар «A», голубая рамка); розовая рамка = TikTok, не тот профиль.
- Текст утверждён владельцем в хабе; менять его нельзя ни на символ. Режим исполнения exec_mode={exec_mode} задан мостом; send работает только в режиме live.
- Помощник: python3 {h} <шаг>; журнал попыток .state/cs-reply/{tid}.json, повторную отправку он запрещает сам.

# Шаги
1. `python3 {h} preflight` — аренда, сессия владельца не активна, RDP поднят.
2. `python3 {h} focus` — окно профиля Default на входящих, личность «Salutem Solutions | United States».
3. `python3 {h} locate` — поиск по номеру заказа, ветка открыта, номер заказа и имя покупателя совпали.
4. Посмотреть скриншот ветки; если последним идёт сообщение покупателя — `python3 {h} precheck --thread-reviewed`. Если помощник ответил alreadySent — сразу шаг 7.
5. `python3 {h} fill` — вставка из буфера и сверка обратным копированием по sha256.
6. `python3 {h} send` — один клик Send (только в режиме live).
7. `python3 {h} verify` — после перезагрузки текст виден в ветке, Processing Response нет.
8. `python3 {h} report` — отчёт в хаб, RDP погашен, задача очереди закрыта. Выполнять ВСЕГДА, в том числе после отказа любого шага.

# Критерий готовности
- report вернул outcome DONE и ответ хаба sent_verified (или честный FAILED/UNKNOWN/NOT_ATTEMPTED с фазой); скриншоты в data/cs-reply/{tid}/.

# Запрещено
- Любые кнопки кроме поля ответа и Send: Refund Order, Resolve Case, Report Message, шаблоны, вложения, другие ветки и заказы.
- Второй клик Send, повтор после неясного результата, правка текста, ввод паролей, профиль Profile 1, диалоги «Allow remote debugging».
- Прямые вызовы ss_hands.sh click/type/key мимо помощника.

# Как отчитаться
Одна строка в topic: `[🤖] cs-reply {order} {buyer}: SENT_VERIFIED | UNKNOWN | BLOCKED — <фаза/причина>, скрин <path>`.
"""


def queue_status(path):
    try:
        return ex.parse_task(path)
    except (OSError, ex.Blocked):
        return {}


def set_ready(path, attempt):
    text = path.read_text()
    text = re.sub(r'^status:.*$', 'status: ready', text, count=1, flags=re.M)
    text += f'\n# Requeue\n{time.strftime("%d.%m %H:%M")} hub returned NOT_ATTEMPTED; attempt {attempt}\n'
    write_atomic(path, text, 0o644)


def requeue_eligible(tid, path):
    fm = queue_status(path)
    if fm.get('status') not in ('blocked', 'done') or ex.ever_clicked(tid):
        return False
    st = ex.load_state(tid)
    intended = (st.get('reported') or st.get('report') or {}).get('outcome')
    if intended != 'NOT_ATTEMPTED' or st.get('typed'):
        return False
    try:
        return int(fm.get('attempts', 0)) < MAX_ATTEMPTS
    except ValueError:
        return False


def archive_state(tid):
    cur = ex.state_file(tid)
    if cur.exists():
        n = len(ex.archived_states(tid)) + 1
        os.replace(cur, ex.STATE_DIR / f'{tid}.attempt-{n}.json')


def reconcile(post=True):
    for path in sorted(ex.QUEUE.glob('cs-*.md')):
        fm = queue_status(path)
        if fm.get('kind') != 'cs-reply' or fm.get('status') not in ENDED or not fm.get('hub_task_id'):
            continue
        tid = fm['hub_task_id']
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', tid):
            continue
        st = ex.load_state(tid)
        if st.get('reported') or st.get('reconciled'):
            continue
        if fm.get('hub_source') == 'fixture':
            st['reconciled'] = {'at': ex.now_iso(), 'posted': False, 'reason': 'fixture'}
            ex.save_state(st)
            continue
        text = path.read_text()
        results = re.findall(r'# Result\n(.*?)(?=\n# |\Z)', text, re.S)
        result = {'phase': ex.last_phase(st) if st.get('done') or st.get('blockedPhase') else 'preflight',
                  'queueStatus': fm.get('status'), 'queueResult': (results[-1].strip() if results else '')[:500],
                  'helperState': st.get('state'), 'sendClickedAt': st.get('sendClickedAt')}
        if not post:
            log(f'would reconcile {tid} as UNKNOWN')
            continue
        try:
            response = ex.complete(tid, 'UNKNOWN', result,
                                   'queue task ended without a hub completion; owner must check the thread')
            st['reconciled'] = {'at': ex.now_iso(), 'outcome': 'UNKNOWN', 'response': response}
            log(f'reconciled {tid} as UNKNOWN')
        except Exception as e:
            err = str(e)[:300] if isinstance(e, ex.HubError) else type(e).__name__
            if 'already recorded' in err or 'expected CLAIMED' in err:
                # The hub holds a completion already (e.g. the report POST timed out after success).
                st['reconciled'] = {'at': ex.now_iso(), 'outcome': None, 'hubSays': err}
                log(f'reconcile {tid}: hub already has a completion ({err})')
            else:
                log(f'reconcile {tid} failed: {err}')
                continue
        ex.save_state(st)


def claim(tid):
    res = ex.mcp_call('cs_task_claim', {'task_id': tid, 'vps': ex.VPS})
    if isinstance(res, dict) and res.get('status') not in (None, 'CLAIMED'):
        raise ex.HubError(f'claim returned status {res.get("status")}')
    token = res.get('claimToken') if isinstance(res, dict) else None
    if not token:
        raise ex.HubError('claim returned no claimToken')
    # Kept beside the attempt state (0600), never in the queue task file.
    ex.save_claim_token(tid, token)
    return res


def run(args):
    fixture = args.fixture
    exec_mode = 'dry-run' if fixture else os.environ.get('CS_REPLY_EXEC_MODE', 'stop-before-send')
    if exec_mode not in ex.MODES:
        log(f'invalid CS_REPLY_EXEC_MODE {exec_mode!r}; using dry-run')
        exec_mode = 'dry-run'
    reconcile(post=not args.dry_run and not fixture)
    tasks = json.loads(Path(fixture).read_text()) if fixture else ex.mcp_call(
        'cs_tasks_list', {'store_index': 1, 'kind': 'SEND'})
    if not isinstance(tasks, list):
        log(f'cs_tasks_list returned {type(tasks).__name__}, expected list')
        return 1
    tasks.sort(key=lambda t: (str(t.get('deadline') or '9999'), str(t.get('id'))))
    for task in tasks:
        problems = validate(task)
        if problems:
            log(f'skip {task.get("id")!r}: ' + '; '.join(problems))
            continue
        tid = task['id']
        path = ex.QUEUE / f'cs-{tid}.md'
        requeue = path.exists()
        if requeue and not requeue_eligible(tid, path):
            continue
        if args.dry_run:
            log(f'would claim {tid} ({"requeue" if requeue else "new"})')
            return 0
        claimed_at = ex.now_iso()
        if not fixture:
            try:
                claim(tid)
            except Exception as e:
                log(f'claim {tid} failed: ' + (str(e)[:200] if isinstance(e, ex.HubError) else type(e).__name__))
                continue
        why = unsupported(task)
        if why and not fixture:
            ex.complete(tid, 'FAILED', {'phase': 'preflight'}, why)
            log(f'{tid} claimed and FAILED: {why}')
            return 0
        try:
            if requeue:
                attempts = int(queue_status(path).get('attempts', 0)) + 1
                archive_state(tid)
                set_ready(path, attempts)
            else:
                write_atomic(ex.EVIDENCE / tid / 'body.txt', task['payload']['body'].encode('utf-8'))
                write_atomic(path, task_file_text(task, exec_mode, 'fixture' if fixture else 'hub', claimed_at), 0o644)
        except Exception as e:
            log(f'{tid}: queue file write failed ({type(e).__name__})')
            if not fixture:
                ex.complete(tid, 'NOT_ATTEMPTED', {'phase': 'preflight'}, 'bridge could not write the queue task')
            return 1
        log(f'queued cs-{tid} order {task["amazonOrderId"]} mode {exec_mode}' + (' (requeue)' if requeue else ''))
        return 0
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description='hub SEND tasks -> VPS queue (cs-reply)')
    p.add_argument('--fixture', help='JSON file with a cs_tasks_list-shaped array; hub is not contacted')
    p.add_argument('--dry-run', action='store_true', help='print what would happen; no claim, no writes')
    args = p.parse_args(argv)
    os.umask(0o077)
    lock = open('/tmp/cs-reply-bridge.lock', 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print('cs-reply-bridge: previous run still active')
        return 0
    try:
        return run(args)
    except ex.HubError as e:
        log(f'hub error: {str(e)[:300]}')
        return 1
    finally:
        print('NO_REPLY')  # command-cron convention (see vps_queue_dispatch.py): nothing to announce


if __name__ == '__main__':
    raise SystemExit(main())
