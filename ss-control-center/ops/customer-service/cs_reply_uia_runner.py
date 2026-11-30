#!/usr/bin/env python3
"""Claim and execute at most one approved Hub SEND task. Default mode is off."""
import argparse
import datetime as dt
import hashlib
import json
import signal
import subprocess
import sys
import time
from uuid import uuid4

import cs_reply_uia as sender
import cs_screen_worker as worker

HUB = 'https://salutemsolutions.info/api/mcp'
VPS = 'salutem-vps'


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


def deadline_key(task):
    try:
        return sender.timestamp(task['deadline'])
    except (KeyError, AttributeError, TypeError, ValueError):
        return dt.datetime.max.replace(tzinfo=dt.timezone.utc)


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
    state['completed'] = report['outcome']
    sender.save(path, state)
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


def run(mode, task_id=None, *, required_mode=None):
    tasks = list_tasks(executor_mode=mode)
    sender.require(required_mode is None or required_mode == mode, 'mode_switch_mismatch')
    if mode == 'off':
        return 'off'
    sender.uia.require_live_hours()
    sender.require(sender.mode_switch() == mode, 'mode_changed')
    if mode == 'live':
        recovered = recover_pending(task_id)
        if recovered is not None:
            return recovered

    candidates = []
    for task in tasks:
        try:
            sender.validate_task(task)
        except (AttributeError, TypeError, ValueError):
            continue
        if task_id is None or task['id'] == task_id:
            candidates.append(task)

    for task in sorted(candidates, key=deadline_key):
        if mode == 'dry-run':
            report = sender.supervised_dry_run(task['id'], list_tasks)
            return report['error'] if not report['result'].get('cleanupErrors') else 'cleanup_unproven'
        result = run_live_task(task)
        if result != 'task_already_attempted':
            return result
    return 'no_eligible_task'


def recover_pending(task_id):
    # Reports may be retried only with the original claim token. No recovery issues a click.
    if sender.STATE.is_dir():
        paths = sorted(sender.STATE.glob('*.json')) if task_id is None else [sender.STATE / (task_id + '.json')]
        for file in paths:
            if not file.exists():
                continue
            with sender.journal(file.stem) as (path, state):
                if state.get('claimToken'):
                    return recover(path, state, file.stem)


def run_live_task(task):
    tid = task['id']
    with sender.journal(tid) as (path, state):
        if state.get('sendIntent') or state.get('draftPossible') or state.get('completed') in ('DONE', 'UNKNOWN'):
            return 'task_already_attempted'
        # Existing claims are recovered before task selection, including crashes after paste.
        sender.require(not state.get('claimToken'), 'claim_recovery_required')
        sender.require(sender.mode_switch() == 'live', 'mode_changed')
        # The half-hourly screen check shares this screen; wait for the next run instead of
        # claiming a task that would only come back as "not attempted".
        if not screen_free():
            return 'screen_busy'
        claimed = hub('cs_task_claim', task_id=tid, vps=VPS)
        token = claimed.get('claimToken')
        sender.require(isinstance(token, str) and bool(token) and len(token) <= 4096, 'claim_token_missing')
        state = {'claimToken': token, 'phase': 'preflight'}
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
    """After a Send click: give Amazon's confirmation email time to arrive, then run the
    mail check now, so the hub closes the case in about a minute instead of waiting for
    the ten-minute schedule. Read-only towards Amazon; best effort, never an error."""
    try:
        time.sleep(wait)
        subprocess.run(['/usr/bin/flock', '-w', '90', MAIL_LOCK, sys.executable, str(worker.SCRIPTS / MAIL_CHECK)],
                       timeout=300, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=['dry-run', 'live'], help='require mode explicitly or use the mode file')
    parser.add_argument('--task-id', help='restrict execution or report recovery to one task')
    args = parser.parse_args()
    try:
        sender.require(args.task_id is None or sender.TASK_ID.fullmatch(args.task_id), 'invalid_task_id')
        mode = sender.mode_switch()
        outcome = run(mode, args.task_id, required_mode=args.mode)
        print(outcome, flush=True)
        if outcome in ('DONE', 'UNKNOWN'):
            confirm_by_mail()
        return 0
    except Exception as exc:
        print(sender.error_code(exc), file=sys.stderr)
        return 1


if __name__ == '__main__':
    def terminate(signum, frame):
        raise sender.Refused('terminated')

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    sys.exit(main())
