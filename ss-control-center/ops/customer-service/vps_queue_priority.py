"""Give eligible, owner-approved Hub replies the next turn on the shared screen."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time

import ss_screen_lease as lease


MARKER = Path('/run/sscc-customer-hub-send.pending')
STATE = Path('/run/sscc-vps-queue-priority.json')
SENDER = 'cs-reply-sender.service'
# A wake invalidates the short lookup cache. The normal sender also has its own timer.
CACHE_SECONDS = 2
STARTUP_GRACE = 3


def sender_mode():
    # Both the sender and the collector can use the same priority gate.
    from cs_reply_uia import mode_switch
    return mode_switch()


def first_eligible():
    """Read the real queue without checking in as an executor or claiming a task."""
    import cs_reply_uia_runner as runner

    eligible = []
    for task in runner.list_tasks():
        try:
            runner.sender.validate_task(task)
            path = runner.sender.STATE / (task['id'] + '.json')
            journal = json.loads(path.read_text()) if path.exists() else {}
            if (not isinstance(journal, dict) or journal.get('claimToken') or journal.get('sendIntent')
                    or journal.get('draftPossible') or journal.get('completed') in ('DONE', 'UNKNOWN')
                    or runner.in_retry_delay(task, state=journal)):
                continue
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        eligible.append(task)
    if not eligible:
        return None
    task = min(eligible, key=runner.deadline_key)
    # A fresh owner decision on the same case gets its own turn.
    identity = json.dumps([task['id'], task.get('approvedAt'), task['bodySha256']])
    return hashlib.sha256(identity.encode()).hexdigest()


def sender_state():
    result = subprocess.run(['systemctl', 'show', '-p', 'ActiveState', '-p', 'ExecMainStartTimestampMonotonic',
                             '-p', 'InactiveEnterTimestampMonotonic', SENDER],
                            capture_output=True, text=True, timeout=5)
    fields = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    return (fields.get('ActiveState') in ('active', 'activating', 'reloading'),
            fields.get('ExecMainStartTimestampMonotonic', '0'), fields.get('InactiveEnterTimestampMonotonic', '0'))


def start_sender():
    return subprocess.run(['systemctl', 'start', '--no-block', SENDER], timeout=5,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def marker_revision():
    try:
        stat = MARKER.stat()
        return [stat.st_ino, stat.st_mtime_ns]
    except FileNotFoundError:
        return None


def sender_claim_in_progress():
    """A Hub claim disappears from the list before the sender obtains the screen.

    The runner holds an exclusive per-task journal lock across the claim RPC
    and the entire attempt. Its report marks the end of screen work.
    """
    from cs_reply_uia import STATE as journals, TASK_ID

    task_ids = {p.stem for pattern in ('*.json', '*.lock') for p in journals.glob(pattern)}
    for tid in task_ids:
        if tid == 'runner' or not TASK_ID.fullmatch(tid):
            continue
        receipt = journals / (tid + '.json')
        try:
            data = json.loads(receipt.read_text()) if receipt.exists() else {}
            if not isinstance(data, dict) or data.get('report'):
                continue
            if data.get('claimToken'):
                return True
            with (journals / (tid + '.lock')).open('rb') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError:
                    # The claim RPC can already have succeeded while the local
                    # journal still contains an older attempt or no JSON yet.
                    if not (data.get('sendIntent') or data.get('draftPossible')
                            or data.get('completed') in ('DONE', 'UNKNOWN')):
                        return True
        except (FileNotFoundError, ValueError):
            continue
    return False


def decide(state, now, marker, service=None):
    active, invocation, last_exit = service if service is not None else sender_state()
    revision = [active, invocation, last_exit]
    if active and sender_claim_in_progress():
        return True
    if (state.get('marker') != marker or state.get('service') != revision
            or not 0 <= now - state.get('checked', -CACHE_SECONDS) < CACHE_SECONDS):
        try:
            state['key'] = first_eligible()
        except Exception:
            # A lookup outage must not lock the file queue. A freshly touched wake
            # can still give the actual sender one chance to read the Hub itself.
            state['key'] = ('wake-' + str(marker[1]) if marker
                            and 0 <= time.time_ns() - marker[1] < 5_000_000_000 else None)
        state.update(checked=now, marker=marker, service=revision)
    key = state.get('key')
    if not key:
        return False
    if state.get('offered') == key:
        # A persistent row may be refused by the live claim. Once the offered
        # service activation exits, let the waiting file/collector take its
        # turn even if its one-minute fallback always coincides with a retry.
        if state.get('exitBeforeOffer') != last_exit:
            return False
        return active or 0 <= now - state.get('offeredAt', -1) < 1
    if active:
        # The first service we see may be confirming someone else. A second
        # activation that started with the same case already waiting is a turn.
        if state.get('observedKey') == key and invocation != state.get('observedInvocation') and invocation != '0':
            state.update(offered=key, offeredAt=now, exitBeforeOffer=last_exit)
        state.update(observedKey=key, observedInvocation=invocation)
        return True
    started = start_sender()
    if started:
        state.update(offered=key, offeredAt=now, exitBeforeOffer=last_exit)
    return started


def check_before_lease(state):
    marker, service = marker_revision(), sender_state()
    if decide(state, time.monotonic(), marker, service):
        return True
    # ExecStartPre consumes the marker. Both appearance and disappearance
    # matter, even when an empty Hub observation is only milliseconds old.
    latest, current = marker_revision(), sender_state()
    if ((latest, current) != (marker, service)
            and decide(state, time.monotonic(), latest, current)):
        return True
    if current[0]:
        if sender_claim_in_progress():
            return True
        # A minute tick with an empty Hub should finish quickly. Lend a fresh
        # invocation its startup seconds here, then re-evaluate in this same
        # caller. A mail-confirmation wait or a persistent refused job cannot
        # indefinitely postpone a normal task.
        start = int(current[1]) / 1_000_000
        pre_start = start <= int(current[2]) / 1_000_000
        grace = STARTUP_GRACE if pre_start else STARTUP_GRACE - (time.monotonic() - start)
        if 0 < grace <= STARTUP_GRACE:
            time.sleep(grace)
            if decide(state, time.monotonic(), marker_revision(), sender_state()):
                return True
    # Catch a wake/activation that raced the second read or the grace period.
    final = marker_revision(), sender_state()
    if final != (latest, current) and (final[0] is not None or final[1][0]):
        return True
    return final[1][0] and sender_claim_in_progress()


def yield_to_customer_replies():
    """Call just before a ready, lower-priority job tries to acquire the screen.

    A busy screen is handled by the caller's ordinary exclusive lease. An
    empty file queue never calls this helper. Parallel requesters share a short
    observation and a single wake, including across processes and restarts.
    """
    if sender_mode() != 'live':
        return False
    with lease.locked():
        held = lease.read()
        if held is not None:
            # A scheduled screen scan can arrive while a reply is already open.
            # Defer the scan without recording a failed Amazon read.
            return (held.get('mode') == 'worker' and
                    str(held.get('owner', '')).startswith('cs-reply-uia-') and
                    held.get('expiresAt', 0) > time.time())
    try:
        fd = os.open(STATE, os.O_RDWR | os.O_CREAT, 0o600)
        with os.fdopen(fd, 'r+', encoding='utf-8') as file:
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            try:
                state = json.load(file)
            except ValueError:
                state = {}
            if not isinstance(state, dict):
                state = {}
            try:
                wait = check_before_lease(state)
            except (OSError, subprocess.SubprocessError):
                wait = False
            file.seek(0)
            json.dump(state, file)
            file.truncate()
            return wait
    except OSError:
        return False
