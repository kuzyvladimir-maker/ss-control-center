#!/usr/bin/env python3
"""Claim and execute at most one approved Hub SEND task. Default mode is off."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
from pathlib import Path
import signal
import subprocess
import sys
import time
from uuid import uuid4

import cs_reply_uia as sender
import cs_screen_worker as worker

HUB = 'https://salutemsolutions.info/api/mcp'
VPS = 'salutem-vps'
DEFAULT_STATE = sender.STATE
DEFAULT_WAKE_MARKER = Path('/run/sscc-customer-hub-send.pending')
WAKE_MARKER = DEFAULT_WAKE_MARKER
SCREEN_WAIT_NAME = 'sscc-customer-hub-screen-wait.pending'
MAIL_CHECK_NAME = 'sscc-customer-hub-mail-check.pending'
LIST_PAGE_LIMIT = 20
# Safe backoff after consecutive NEVER-TYPED (`NOT_ATTEMPTED`) attempts so a
# broken earlier task cannot monopolize the sender or starve later replies.
NOT_ATTEMPTED_DELAYS_S = (120, 300, 600, 900)


def hub(name, **arguments):
    import requests

    credentials = worker.env_file(worker.ROOT / '.secrets/cs_scan.env')
    token = credentials.get('JACKIE_API_TOKEN') or credentials['SSCC_API_TOKEN']
    request_id = uuid4().hex
    response = requests.post(
        HUB, headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json, text/event-stream'},
        json={'jsonrpc': '2.0', 'id': request_id, 'method': 'tools/call',
              'params': {'name': name, 'arguments': arguments}}, timeout=15)
    if 'text/event-stream' in response.headers.get('content-type', ''):
        lines = [line[5:].strip() for line in response.text.splitlines() if line.startswith('data:')]
        raw = json.loads(lines[-1])
    else:
        raw = response.json()
    sender.require(response.ok and raw.get('id') == request_id and not raw.get('error'), name + '_refused')
    result = raw['result']
    sender.require(not result.get('isError'), name + '_refused')
    return json.loads(''.join(part['text'] for part in result['content'] if part['type'] == 'text'))


def list_tasks(executor_mode=None):
    arguments = dict(store_index=1, kind='SEND')
    if executor_mode is not None:
        arguments['executor_mode'] = executor_mode
    tasks = hub('cs_tasks_list', **arguments)
    if executor_mode == 'off':
        return []
    sender.require(isinstance(tasks, list), 'invalid_hub_task_list')
    return tasks


def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def retry_delay_seconds(count):
    index = min(max(int(count) - 1, 0), len(NOT_ATTEMPTED_DELAYS_S) - 1)
    return NOT_ATTEMPTED_DELAYS_S[index]


def _parse_json_object(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except ValueError:
            return {}
    return {}


def _read_local_state(task_id):
    if not sender.STATE.is_dir():
        return {}
    path = sender.STATE / (task_id + '.json')
    if not path.exists():
        return {}
    try:
        parsed = json.loads(path.read_text())
        return parsed if isinstance(parsed, dict) else {}
    except (OSError, ValueError):
        return {}


def retry_ready_at(task, *, state=None):
    ready_times = []
    hub_result = _parse_json_object(task.get('resultJson'))
    # A technical retry is scheduled by the Hub on the original approval. Its
    # first attempt is due immediately, including for a verified cleared draft.
    local = _read_local_state(task['id']) if state is None else state
    scheduled = hub_result.get('retryAt')
    if scheduled is None and local.get('notAttemptedApprovedAt') == task.get('approvedAt'):
        scheduled = local.get('retryAt')
    if isinstance(scheduled, str):
        try:
            return sender.timestamp(scheduled)
        except ValueError:
            pass  # Old or incomplete metadata must not stall unrelated approvals.
    hub_count = hub_result.get('notAttempted')
    hub_at = hub_result.get('at')
    if type(hub_count) is int and hub_count >= 1 and isinstance(hub_at, str):
        try:
            ready_times.append(sender.timestamp(hub_at) + dt.timedelta(seconds=retry_delay_seconds(hub_count)))
        except (AttributeError, TypeError, ValueError):
            pass

    # A fresh owner approval (or send_mode='auto' switch) updates approvedAt.
    if local.get('notAttemptedApprovedAt') == task.get('approvedAt'):
        local_count = local.get('notAttemptedCount')
        local_at = local.get('notAttemptedAt')
        if type(local_count) is int and local_count >= 1 and isinstance(local_at, str):
            try:
                ready_times.append(sender.timestamp(local_at) + dt.timedelta(seconds=retry_delay_seconds(local_count)))
            except (AttributeError, TypeError, ValueError):
                pass
    return max(ready_times) if ready_times else None


def in_retry_delay(task, *, state=None, now=None):
    if not isinstance(task, dict) or not isinstance(task.get('id'), str):
        return False
    ready_at = retry_ready_at(task, state=state)
    if ready_at is None:
        return False
    current = now_utc() if now is None else now
    return current < ready_at


def deadline_key(task):
    try:
        due = sender.timestamp(task['deadline'])
    except (KeyError, AttributeError, TypeError, ValueError):
        due = dt.datetime.max.replace(tzinfo=dt.timezone.utc)
    return (1 if in_retry_delay(task) else 0, due)


def newer_approval_replaces_claim(task, state):
    """Only a later Hub decision can supersede a local claim that provably stopped before Send."""
    if (not task or task.get('status') != 'QUEUED' or not state.get('claimToken')
            or not str(task.get('approvedBy', '')).startswith('owner via hub:')
            or task['payload'].get('sendMode') != 'auto'
            or state.get('sendIntent') or state.get('permitRequested') or state.get('draftPossible')
            or state.get('completed') in ('DONE', 'UNKNOWN')):
        return False
    try:
        if sender.timestamp(task['approvedAt']) <= sender.timestamp(state['claimedApprovedAt']):
            return False
    except (KeyError, AttributeError, TypeError, ValueError):
        return False
    report = state.get('report', {})
    if not isinstance(report, dict):
        return False
    result = report.get('result', {})
    if not isinstance(result, dict) or any(result.get(key) for key in (
        'sendClickedAt', 'sentVerification', 'leftResponseNeeded', 'draftLeft', 'permitRequested',
    )):
        return False
    if state.get('phase') == 'cleared':
        # The field was proven empty and the tab closed, with no permit asked for:
        # nothing can have been sent, whether the text had landed (readbackMatched)
        # or never did (18.12.2026, a hung VPS clipboard). The Hub accepts the same
        # report; without this a lost acknowledgement left the owner's fresh
        # "Try auto-send again" unclaimed for good.
        timings = result.get('timings') if isinstance(result.get('timings'), dict) else {}
        landed = result.get('readbackMatched') is True
        return (state.get('draftPossible') is False and report.get('outcome') == 'FAILED'
                and result.get('phase') == 'fill' and result.get('fieldEmpty') is True
                and result.get('tabClosed') is True and result.get('cleanupErrors') == []
                and (landed or ('readbackMatched' not in result and 'paste_verified' not in timings)))
    before_paste = ('preflight', 'focus', 'locate', 'precheck', 'thread_verified',
                    'write_visible', 'write_clicked', 'composer_open')
    return (state.get('phase') in before_paste and not state.get('pasteEverArmed')
            and report.get('outcome') in (None, 'NOT_ATTEMPTED'))


def is_eligible_live_candidate(task, *, state=None, now=None):
    state = _read_local_state(task['id']) if state is None else state
    if ((state.get('claimToken') and not newer_approval_replaces_claim(task, state))
            or state.get('sendIntent') or state.get('draftPossible')
            or state.get('completed') in ('DONE', 'UNKNOWN')):
        return False
    return not in_retry_delay(task, state=state, now=now)


def wake_marker_path():
    if WAKE_MARKER == DEFAULT_WAKE_MARKER and sender.STATE != DEFAULT_STATE:
        return sender.STATE / DEFAULT_WAKE_MARKER.name
    return WAKE_MARKER


def rearm_wake_marker(marker=None):
    target = wake_marker_path() if marker is None else Path(marker)
    if not target.parent.is_dir():
        return False
    tmp = target.with_name(f'.{target.name}.{uuid4().hex}.tmp')
    try:
        tmp.write_bytes(b'1\n')
        tmp.replace(target)
        return True
    except OSError:
        tmp.unlink(missing_ok=True)
        return False


def approval_signature(task):
    # A refresh between list and claim must never authorize a stale payload.
    return hashlib.sha256(json.dumps(task['payload'], ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def permit(**arguments):
    return hub('cs_send_permit', **arguments)


def report_claim(path, state, task_id):
    report = state['report']
    arguments = {key: value for key, value in report.items() if value is not None}
    returned = hub('cs_task_complete', task_id=task_id, claim_token=state['claimToken'], **arguments)
    sender.require(isinstance(returned, dict) and returned.get('ok') is True, 'completion_unconfirmed')
    # Keep the permanent send marker after deleting the token from local state.
    state.pop('claimToken')
    state.pop('report')
    prior_count = state.pop('priorNotAttemptedCount', 0)
    approved_at = state.pop('claimedApprovedAt', None)
    state['completed'] = report['outcome']
    retry_at = returned.get('retryAt') if returned.get('stage') == 'requeued' else None
    if isinstance(retry_at, str):
        state['retryAt'] = retry_at
        state['notAttemptedApprovedAt'] = approved_at
    elif report['outcome'] == 'NOT_ATTEMPTED':
        hub_count = returned.get('notAttempted')
        state['notAttemptedCount'] = hub_count if type(hub_count) is int and hub_count >= 1 else prior_count + 1
        state['notAttemptedAt'] = now_utc().isoformat()
        state['notAttemptedApprovedAt'] = approved_at
    else:
        state.pop('notAttemptedCount', None)
        state.pop('notAttemptedAt', None)
        state.pop('notAttemptedApprovedAt', None)
    sender.save(path, state)
    if isinstance(retry_at, str) and returned.get('retryNow') is True:
        rearm_wake_marker()
    return report['outcome']


def recover(path, state, task_id):
    if not state.get('claimToken'):
        return None
    if 'report' not in state:
        outcome, result = sender.failure_result(state)
        state['report'] = dict(outcome=outcome, result=result, error='interrupted_attempt')
        sender.save(path, state)
    return report_claim(path, state, task_id)


def screen_free():
    """True when nobody holds the Salutem screen: no lease on file and the RDP unit is down.

    A stale lease of another owner also counts as busy: acquiring over it is refused.
    Asked BEFORE a task is claimed, so a busy screen costs the task nothing.
    """
    with sender.lease.locked():
        held = sender.lease.read()
    return held is None and worker.transport_owner() is None


def wake_after_screen_release():
    wake = wake_marker_path()
    waiting = wake.with_name(SCREEN_WAIT_NAME)
    # Multiple observers may see the release. Move the one pending request to
    # the normal systemd wake without creating work on unrelated releases.
    try:
        if not waiting.is_file() or not screen_free():
            return False
        waiting.replace(wake)
    except (OSError, ValueError, subprocess.SubprocessError):
        # A failed screen check leaves the signal available for the next pass.
        return False
    return True


def run(mode, task_id=None, *, required_mode=None):
    tasks = list_tasks(executor_mode=mode)
    sender.require(required_mode is None or required_mode == mode, 'mode_switch_mismatch')
    if mode == 'off':
        return 'off'
    sender.require(sender.mode_switch() == mode, 'mode_changed')

    candidates = []
    for task in tasks:
        try:
            sender.validate_task(task)
        except (AttributeError, TypeError, ValueError):
            continue
        if task_id is None or task['id'] == task_id:
            candidates.append(task)
    ordered = sorted(candidates, key=deadline_key)

    if mode == 'live':
        recovered = recover_pending(task_id, {t['id']: t for t in ordered})
        if recovered is not None:
            if task_id is None and (any(is_eligible_live_candidate(t) for t in ordered) or len(tasks) >= LIST_PAGE_LIMIT):
                rearm_wake_marker()
            return recovered

    for index, task in enumerate(ordered):
        if mode == 'dry-run':
            report = sender.supervised_dry_run(task['id'], list_tasks)
            return report['error'] if not report['result'].get('cleanupErrors') else 'cleanup_unproven'
        try:
            result = run_live_task(task)
        except sender.Refused as exc:
            # Another claim, a stale list or an unacknowledged report belongs
            # to this task alone. Keep its journal and try the next due reply.
            if task_id is not None or str(exc) not in ('cs_task_claim_refused', 'claim_recovery_required'):
                raise
            continue
        if result in ('task_already_attempted', 'task_retry_delayed'):
            continue
        if result != 'screen_busy' and task_id is None and (
            any(is_eligible_live_candidate(t) for t in ordered[index + 1:]) or len(tasks) >= LIST_PAGE_LIMIT
        ):
            rearm_wake_marker()
        return result
    return 'no_eligible_task'


def recover_pending(task_id, queued):
    # Reports may be retried only with the original claim token. No recovery issues a click.
    if sender.STATE.is_dir():
        paths = sorted(sender.STATE.glob('*.json')) if task_id is None else [sender.STATE / (task_id + '.json')]
        for file in paths:
            if not file.exists():
                continue
            with sender.journal(file.stem) as (path, state):
                if state.get('claimToken'):
                    if newer_approval_replaces_claim(queued.get(file.stem), state):
                        # Keep the old journal intact until the Hub grants the new claim.
                        continue
                    try:
                        return recover(path, state, file.stem)
                    except sender.Refused as exc:
                        if task_id is not None or str(exc) != 'cs_task_complete_refused':
                            raise
                        # A superseded claim can no longer report. Its journal
                        # still prevents another click on this task.
                        print('pending completion refused for ' + file.stem, file=sys.stderr)


def run_live_task(task):
    tid = task['id']
    with sender.journal(tid) as (path, state):
        if state.get('sendIntent') or state.get('draftPossible') or state.get('completed') in ('DONE', 'UNKNOWN'):
            return 'task_already_attempted'
        # Existing claims are recovered before task selection, including crashes after paste.
        sender.require(not state.get('claimToken') or newer_approval_replaces_claim(task, state),
                       'claim_recovery_required')
        if in_retry_delay(task, state=state):
            return 'task_retry_delayed'
        sender.require(sender.mode_switch() == 'live', 'mode_changed')
        # Record the wait without claiming. Recheck after writing so that a
        # release racing the write cannot strand the reply until a timer tick.
        if not screen_free():
            if rearm_wake_marker(wake_marker_path().with_name(SCREEN_WAIT_NAME)):
                wake_after_screen_release()
            return 'screen_busy'
        prior_count = (state.get('notAttemptedCount', 0)
                       if state.get('notAttemptedApprovedAt') == task.get('approvedAt')
                       else 0)
        hub_prior = _parse_json_object(task.get('resultJson')).get('notAttempted')
        if type(hub_prior) is int and hub_prior > prior_count:
            prior_count = hub_prior
        claimed = hub('cs_task_claim', task_id=tid, vps=VPS)
        token = claimed.get('claimToken')
        sender.require(isinstance(token, str) and bool(token) and len(token) <= 4096, 'claim_token_missing')
        state = {
            'claimToken': token,
            'phase': 'preflight',
            'priorNotAttemptedCount': prior_count,
            'claimedApprovedAt': task.get('approvedAt'),
        }
        sender.save(path, state)
        try:
            current = dict(task, payload=json.loads(claimed['payloadJson']))
            sender.require(claimed.get('id') == tid and claimed.get('status') == 'CLAIMED'
                           and all(claimed.get(key) == task[key] for key in ('kind', 'storeIndex', 'amazonOrderId'))
                           and claimed.get('approvedAt') == task.get('approvedAt')
                           and approval_signature(current) == approval_signature(task), 'claimed_task_changed')
            report = sender.execute(task, path, state, 'live', permit)
        except Exception as exc:
            code = sender.error_code(exc)
            outcome, result = sender.failure_result(state)
            report = dict(outcome=outcome, error=code, result=result)
        state['report'] = report
        sender.save(path, state)
        return report_claim(path, state, tid)


MAIL_CHECK = 'cs_mail_publish.py'
MAIL_LOCK = '/tmp/cs-mail-inbox.lock'  # the same lock the every-minute mail cron takes


def confirm_by_mail(wait=45):
    """Check Amazon's receipt separately so the sender can take its next reply."""
    if rearm_wake_marker(wake_marker_path().with_name(MAIL_CHECK_NAME)):
        return
    # If the signal could not be recorded, run the same read-only check here.
    try:
        time.sleep(wait)
        subprocess.run(['/usr/bin/flock', '-w', '90', MAIL_LOCK, sys.executable, str(worker.SCRIPTS / MAIL_CHECK)],
                       timeout=300, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def acquire_sender_lock():
    sender.STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    handle = (sender.STATE / 'runner.lock').open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return handle
    except BlockingIOError:
        handle.close()
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=['dry-run', 'live'], help='require mode explicitly or use the mode file')
    parser.add_argument('--task-id', help='restrict execution or report recovery to one task')
    args = parser.parse_args()
    lock_handle = None
    try:
        sender.require(args.task_id is None or sender.TASK_ID.fullmatch(args.task_id), 'invalid_task_id')
        lock_handle = acquire_sender_lock()
        if lock_handle is None:
            print('sender_busy', flush=True)
            return 0
        mode = sender.mode_switch()
        outcome = run(mode, args.task_id, required_mode=args.mode)
        print(outcome, flush=True)
        if outcome in ('DONE', 'UNKNOWN'):
            confirm_by_mail()
        return 0
    except Exception as exc:
        print(sender.error_code(exc), file=sys.stderr)
        return 1
    finally:
        if lock_handle is not None:
            lock_handle.close()


if __name__ == '__main__':
    def terminate(signum, frame):
        raise sender.Refused('terminated')

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    sys.exit(main())
