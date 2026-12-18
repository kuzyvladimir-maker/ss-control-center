#!/usr/bin/env python3
"""Deterministic, one-task Seller Central reply. The CLI offers supervised exploration and dry runs."""
import argparse
from contextlib import contextmanager
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

import cs_screen_worker as worker
import cs_uia_reader as uia
import ss_screen_lease as lease

STATE = worker.ROOT / '.state/cs-reply-uia'
SAFE_PHASES = {'preflight', 'focus', 'locate', 'precheck'}
ORDER_ID = re.compile(r'[0-9]{3}-[0-9]{7}-[0-9]{7}')
TASK_ID = re.compile(r'[A-Za-z0-9_-]{1,100}')
# A pre-sale (orderless) Amazon case: the hub proves this UUID from the original Amazon
# envelope. Seller Central shows the same case as the exact 'cc=<uuid>' of the inbox route.
CASE_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
RUN_INBOX_COMMAND = 'chrome --profile-directory=Default ' + worker.URL
INBOX_LOAD_REFUSALS = frozenset({
    'UIA refused: seller_document',
    'UIA refused: page_layout',
    'UIA refused: counters',
    'UIA refused: pagination',
    'UIA refused: empty_unproven',
})


class Refused(ValueError):
    pass


def require(condition, code):
    if not condition:
        raise Refused(code)


def timestamp(value):
    parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(parsed.tzinfo is not None, 'timestamp_missing_timezone')
    return parsed


def sha(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def norm(text):
    return text.replace('\r\n', '\n').replace('\r', '\n')


READBACK_TRIES = 6
READBACK_PAUSE = 0.5
TYPE_CHUNK = 200
CLIPBOARD_SYNC_PAUSE = 1.5
# How the approved text gets into the reply field, in this order. Each next way
# is tried only after the field is proven empty again; the exact hash of the
# read-back text stays the only way on to Send.
#   paste                          Ctrl+V of the text the RDP client carries over;
#   paste_after_clipboard_restart  10–18.12.2026 the Windows side of that clipboard
#                                  (rdpclip.exe on the VPS) hung and every paste put
#                                  ANOTHER task's text into the buyer's field: restart
#                                  that helper and paste once more;
#   type                           key by key, for when the clipboard stays broken.
FILL_METHODS = ('paste', 'paste_after_clipboard_restart', 'type')
# rdpclip.exe must start inside the interactive session: a one-off task of the
# user who owns that session, removed again whatever happens. Only the helper of
# that one session is stopped and counted; nothing else on the VPS is touched.
RDPCLIP_RESTART = (
    "$ErrorActionPreference='Stop';"
    "$x=@(Get-CimInstance Win32_Process -Filter \"Name='explorer.exe'\");"
    "$s=@($x | Select-Object -ExpandProperty SessionId -Unique);"
    "if($s.Count -ne 1){'rdpclip=sessions'+$s.Count;return};"
    "$s=$s[0];"
    "$o=Invoke-CimMethod -InputObject $x[0] -MethodName GetOwner;"
    "if(-not $o.User){'rdpclip=owner';return};"
    "$u=$o.Domain+'\\'+$o.User;"
    "Get-Process rdpclip -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $s} | Stop-Process -Force;"
    "Start-Sleep -Milliseconds 800;"
    "$a=New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\rdpclip.exe');"
    "$p=New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited;"
    "$n=-1;"
    "try{"
    "Unregister-ScheduledTask -TaskName 'SSCC-RdpClip' -Confirm:$false -ErrorAction SilentlyContinue;"
    "Register-ScheduledTask -TaskName 'SSCC-RdpClip' -Action $a -Principal $p | Out-Null;"
    "Start-ScheduledTask -TaskName 'SSCC-RdpClip';"
    "Start-Sleep -Seconds 3;"
    "$n=@(Get-Process rdpclip -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $s}).Count"
    "}finally{"
    "Unregister-ScheduledTask -TaskName 'SSCC-RdpClip' -Confirm:$false -ErrorAction SilentlyContinue"
    "};"
    "'rdpclip='+$n"
)
# A clipboard that could not even be loaded is a reason to try the next way, not to give up.
CLIPBOARD_ERRORS = ('clipboard_not_set', 'clipboard_tool_failed', 'clipboard_tool_timeout')


def typable(text):
    """Keys the RDP keyboard carries faithfully: plain ASCII and line breaks."""
    return all(ch == '\n' or ' ' <= ch <= '~' for ch in norm(text))


def readback_diff(got, want):
    """Where the read-back text leaves the approved one: our own reply text only."""
    i = 0
    while i < min(len(got), len(want)) and got[i] == want[i]:
        i += 1
    return {'readLen': len(got), 'bodyLen': len(want), 'firstDiff': i,
            'readAt': repr(got[max(0, i - 20):i + 40]), 'bodyAt': repr(want[max(0, i - 20):i + 40])}


def mode_switch():
    try:
        mode = (STATE / 'mode').read_text().strip()
    except (OSError, UnicodeError):
        return 'off'
    return mode if mode in ('dry-run', 'live') else 'off'


def validate_task(task):
    require(isinstance(task, dict) and isinstance(task.get('id'), str)
            and TASK_ID.fullmatch(task['id']), 'invalid_task_id')
    require(task.get('kind') == 'SEND' and type(task.get('storeIndex')) is int
            and task['storeIndex'] == 1, 'invalid_task_store_or_kind')
    payload = task.get('payload')
    require(isinstance(payload, dict), 'invalid_approved_payload')
    order = task.get('amazonOrderId')
    if order is None:
        # Orderless only with an exact, canonical case key. Nothing else stands in for an order.
        case = payload.get('caseKey')
        require(isinstance(case, str) and CASE_UUID.fullmatch(case), 'invalid_case_key')
    else:
        require(isinstance(order, str) and ORDER_ID.fullmatch(order), 'invalid_order')
    require(uia.string(payload.get('buyerName')) and uia.string(payload.get('body'), 100_000),
            'invalid_approved_payload')
    require(payload.get('attachments', []) == [], 'attachments_unsupported')
    require('\x00' not in payload['body'] and sha(payload['body']) == task.get('bodySha256'),
            'approved_hash_mismatch')



def failure_result(state):
    armed = state.get('sendIntent')
    if armed:
        return 'UNKNOWN', dict(phase=state.get('phase') if state.get('phase') == 'verify' else 'send',
                               sendClickedAt=armed)
    if state.get('draftPossible'):
        return 'FAILED', dict(phase='draft_left', draftLeft=True)
    if state.get('pasteEverArmed') or state.get('permitRequested'):
        return 'FAILED', dict(phase='fill')
    phase = state.get('phase')
    return 'NOT_ATTEMPTED', dict(phase=phase if phase in SAFE_PHASES else 'precheck')


def error_code(error):
    if isinstance(error, Refused):
        return str(error)
    if isinstance(error, (subprocess.CalledProcessError, subprocess.TimeoutExpired)):
        # Name the step that failed, never its arguments (they can be the reply text).
        # 18.12.2026 a bare "CalledProcessError" hid that typing a line starting
        # with a dash was what broke.
        command = error.cmd if isinstance(error.cmd, (list, tuple)) else []
        tool = Path(str(command[0])).name if command else ''
        verb = str(command[1]) if len(command) > 1 else ''
        kind = 'failed' if isinstance(error, subprocess.CalledProcessError) else 'timeout'
        if tool == 'ss_hands.sh' and re.fullmatch(r'[a-z]{1,10}', verb):
            return f'hands_{kind}:{verb}'
        if tool == 'xclip':
            return f'clipboard_tool_{kind}'
    if isinstance(error, ValueError) and re.fullmatch(
        r'UIA (?:refused: [a-z_]+|result invalid: [a-z ]+|WinRM command (?:unavailable|failed)|'
        r'request expired without a current result|reader is already in use)', str(error)
    ):
        return str(error)
    return type(error).__name__


def save(path, data):
    with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            json.dump(data, output)
            output.flush()
            os.fsync(output.fileno())
            tmp.replace(path)
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            tmp.unlink(missing_ok=True)


@contextmanager
def journal(task_id, *, supervised=False):
    require(TASK_ID.fullmatch(task_id), 'invalid_task_id')
    root = STATE / 'supervised' if supervised else STATE
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / (task_id + '.lock')).open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('task_already_running') from None
        path = root / (task_id + '.json')
        state = json.loads(path.read_text()) if path.exists() else {}
        yield path, state


class Desktop:
    def __init__(self, folder):
        self.owner = 'cs-reply-uia-' + uuid4().hex
        self.folder = folder
        self.session_id = None
        self.leased = False
        self.started = False
        self.tab = None
        self.tab_closed = False
        self.cleanup_errors = []
        self.session_name = None
        self.zoom_steps = 0

    def lease_cmd(self, action, *args):
        return worker.run(['python3', worker.SCRIPTS / 'ss_screen_lease.py',
                           action, '--owner', self.owner, *args])

    def guard(self, session=None, *, connected=True):
        with lease.locked():
            lease.guard(self.owner, 'worker')
        transport = worker.transport_owner()
        require(transport == (self.owner if connected else None), 'rdp_owner_changed')
        session = session or worker.winrm_session()
        result = session.run_cmd('quser')
        rows = result.std_out.decode('ascii', errors='replace').splitlines()
        require(result.status_code == 0 and rows and 'USERNAME' in rows[0], 'quser_unavailable')
        # Refuse extra sessions, including console users. An active row is allowed only
        # for the same previously disconnected session, while our RDP transport is up.
        records = [row.strip().lstrip('>').split() for row in rows[1:] if row.strip()]
        require(len(records) == 1, 'windows_session_ambiguous')
        fields = records[0]
        offset = 2 if connected else 1
        expected = 'Active' if connected else 'Disc'
        require(len(fields) > offset + 1 and fields[offset].isdigit() and fields[offset + 1] == expected,
                'windows_session_busy')
        if connected:
            require(fields[1].lower().startswith('rdp-tcp#') and fields[offset] == self.session_id
                    and self.session_name in (None, fields[1])
                    and worker.transport_owner() == self.owner, 'windows_rdp_session_changed')
            self.session_name = fields[1]
        else:
            self.session_id = fields[offset]

    def raw_hands(self, *args):
        return worker.run([worker.SCRIPTS / 'ss_hands.sh', *args],
                          env={**os.environ, 'SS_SCREEN_OWNER': self.owner})

    def hands(self, *args):
        self.guard()
        return self.raw_hands(*args)

    def start(self):
        require(worker.transport_owner() is None, 'screen_transport_busy')
        self.lease_cmd('acquire', '--mode', 'worker', '--seconds', '900')
        self.leased = True
        self.guard(connected=False)
        self.raw_hands('up')
        self.started = True
        # The RDP unit can be active before Windows finishes attaching its session.
        # The collector also allows this five-second handshake before reading.
        time.sleep(5)
        self.guard()

    def read_run_inbox(self):
        for attempt in range(2):
            try:
                return self.read('run-inbox')
            except ValueError as exc:
                if str(exc) not in ('UIA refused: run_window', 'UIA refused: run_focus') or attempt == 1:
                    raise
                time.sleep(1)

    def open(self, *, no_typing=False):
        worker.TAB_OPENED = False
        worker.ZOOM_CHANGED = False
        # Open Seller Central's Response needed inbox through the UIA-verified
        # Explorer Run dialog. If Run already holds the exact fixed command,
        # click OK directly; otherwise clear and type only that fixed command
        # into Run's unique hit-tested Edit, re-read the entire Run value via
        # UIA/WM_GETTEXT, and click the verified OK button.
        self.hands('key', 'super+r')
        time.sleep(1)
        route = self.read_run_inbox()
        if not route['ready']:
            if no_typing:
                self.hands('key', 'Escape')
                raise Refused('saved_inbox_route_unavailable')
            # Explorer opens Run with its edit focused. Re-prove that focus after
            # the session check, immediately before each keyboard operation.
            for operation in [('key', 'ctrl+a'), ('type', RUN_INBOX_COMMAND)]:
                self.guard()
                current = self.read('run-inbox')
                require(not current['ready'] and current['edit']['focused'], 'run_edit_focus_unproven')
                point(current['edit'])
                self.raw_hands(*operation)
            time.sleep(0.5)
            route = self.read('run-inbox')
            if not route['ready']:
                self.hands('key', 'Escape')
                raise Refused('run_inbox_command_mismatch')
        point(route['open'])
        worker.TAB_OPENED = True
        self.click(route['open'])
        shot = self.folder / 'focus-run.png'
        for attempt in range(3):
            time.sleep(8 if attempt == 0 else 2)
            self.hands('shot', shot)
            if worker.own_tab_in_front(shot):
                break
        else:
            raise Refused('owned_browser_window_unproven')
        require(worker.TAB_OPENED, 'owned_browser_tab_unproven')
        # Bind the tab before any Seller Central content action and prove URL,
        # Salutem Solutions account identity, and active foreground via UIA.
        self.tab = self.read('tab')['tabKey']
        for attempt in range(3):
            try:
                inbox = self.read('reply-inbox')
                break
            except ValueError as exc:
                if str(exc) not in INBOX_LOAD_REFUSALS or attempt == 2:
                    raise
                time.sleep(2)
        return self.foreground('reply-inbox', inbox)

    def read(self, mode, *, scroll=None):
        # Chrome can update the document text and the accessibility tree at different
        # times after opening a thread. Take a fresh read and require full agreement.
        # A scroll request changes the view and is never replayed.
        for attempt in range(3):
            try:
                snap = uia.read(mode, guard=self.guard, scroll=scroll)
                break
            except ValueError as exc:
                retryable = str(exc) in ('UIA WinRM command failed', 'UIA request expired without a current result') or (
                    mode in ('reply', 'composer') and str(exc) == 'UIA refused: message_text')
                if scroll is not None or not retryable or attempt == 2:
                    raise
                time.sleep(1)
        require(self.tab is None or snap['tabKey'] == self.tab, 'browser_tab_changed')
        return snap

    def foreground(self, mode, snap=None):
        snap = self.read(mode) if snap is None else snap
        if not snap['foreground']:
            shot = self.folder / 'reactivate.png'
            self.hands('shot', shot)
            # The collector found that starting the scheduled reader sometimes deactivates
            # Chrome. Use a keyboard switch only if the known Default inbox is already visible.
            require(worker.tab_strip_gap_empty(shot)
                    and 'messaging/inbox' in worker.ocr(shot, worker.URL_BAR_BOX, 7).replace(' ', ''),
                    'owned_browser_window_unproven')
            self.hands('key', 'alt+Tab')
            time.sleep(0.5)
            snap = self.read(mode)
        require(snap['foreground'], 'chrome_foreground_unproven')
        return snap

    def click(self, control, *, final_check=None):
        coordinates = point(control)
        self.guard()
        if final_check is not None:
            final_check()
        self.raw_hands('click', *coordinates)
        time.sleep(0.5)

    def zoom_out(self):
        if self.zoom_steps >= worker.UIA_ZOOM_OUT_MAX:
            return False
        self.hands('key', 'ctrl+minus')
        self.zoom_steps += 1
        worker.ZOOM_CHANGED = True
        time.sleep(1)
        return True

    def scroll_item(self, mode, snap, name):
        scope = {key: snap[key] for key in ('buyer', 'order', 'tabKey', 'documentKey')}
        scope.update(caseKey=snap['reply']['caseKey'], control=name)
        return self.read(mode, scroll=scope)['reply']['scrolled']

    def wheel(self, coordinates):
        self.hands('scroll', '3', *(str(value) for value in coordinates))
        time.sleep(0.4)

    def prepare_paste(self, body):
        self.guard()
        env = {**os.environ, 'DISPLAY': ':92'}
        subprocess.run(['xclip', '-selection', 'clipboard', '-i'], input=body.encode('utf-8'),
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=10, env=env)
        # The VPS pastes from the Windows clipboard, which the RDP client fills
        # from this X clipboard. 16.12.2026 Windows still held another task's
        # text ("Hello Seller Support, We dispute the carrier…") and that text
        # landed in the buyer's composer. Prove the X side, then give RDP time.
        held = subprocess.run(['xclip', '-selection', 'clipboard', '-o'], capture_output=True,
                              timeout=10, env=env).stdout.decode('utf-8', 'replace')
        require(norm(held) == norm(body), 'clipboard_not_set')
        time.sleep(CLIPBOARD_SYNC_PAUSE)

    def paste(self):
        self.hands('key', 'ctrl+v')
        time.sleep(0.8)

    def restart_clipboard_helper(self):
        """Restart rdpclip.exe on the VPS: the Windows half of the RDP clipboard."""
        self.guard()
        result = worker.winrm_session().run_ps(RDPCLIP_RESTART)
        answer = result.std_out.decode('ascii', errors='replace').strip().splitlines()
        require(result.status_code == 0 and answer and answer[-1].strip() == 'rdpclip=1',
                'clipboard_helper_restart_failed')
        time.sleep(2)
        self.guard()

    def type_text(self, body, before):
        """Type the reply key by key, for when the VPS clipboard will not take it.
        Line breaks are Shift+Enter: a new line in the composer, never a submit.
        before(typed) is the caller's last look at the field before every single
        keyboard step: keys never go out on the strength of an older reading."""
        typed = ''
        for index, line in enumerate(norm(body).split('\n')):
            if index:
                before(typed)
                self.hands('key', 'shift+Return')
                typed += '\n'
            # Short pieces: one hands call has a 40 s limit at 40 ms a key.
            for start in range(0, len(line), TYPE_CHUNK):
                piece = line[start:start + TYPE_CHUNK]
                before(typed)
                self.hands('type', piece)
                typed += piece
        time.sleep(0.8)

    def clear(self):
        self.hands('key', 'ctrl+a', 'BackSpace')
        time.sleep(0.3)

    def reload(self):
        self.hands('key', 'ctrl+r')
        time.sleep(4)

    def close(self):
        try:
            if worker.TAB_OPENED and self.started:
                if self.tab:
                    self.foreground('tab')
                shot = self.folder / 'close.png'
                self.hands('shot', shot)
                require(worker.own_tab_in_front(shot), 'tab_close_unproven')
                if worker.ZOOM_CHANGED:
                    self.hands('key', 'ctrl+0')
                    for _ in range(worker.PAGE_ZOOM_STEPS_DOWN):
                        self.hands('key', 'ctrl+minus')
                    worker.ZOOM_CHANGED = False
                self.hands('key', 'ctrl+w')
                worker.TAB_OPENED = False
                if self.tab:
                    try:
                        self.read('tab')
                    except ValueError as exc:
                        if str(exc) not in ('browser_tab_changed', 'UIA refused: messaging_window'):
                            raise
                    else:
                        raise Refused('tab_still_open')
                    self.tab_closed = True
        except Exception as exc:
            self.cleanup_errors.append('tab:' + error_code(exc))
        finally:
            if self.leased:
                try:
                    if worker.transport_owner() == self.owner:
                        self.raw_hands('down')
                        require(worker.transport_owner() is None, 'rdp_shutdown_unproven')
                except Exception as exc:
                    self.cleanup_errors.append('rdp:' + error_code(exc))
                finally:
                    try:
                        self.lease_cmd('release')
                    except Exception as exc:
                        self.cleanup_errors.append('lease:' + error_code(exc))


def point(control):
    require(control is not None and control.get('enabled', True), 'control_missing_or_disabled')
    anchor = control.get('hitPoint')
    if anchor is not None:
        require(uia.valid_hit_point(anchor, control['rect']), 'control_center_not_hit_tested')
        return str(anchor['x']), str(anchor['y'])
    try:
        return worker.uia_click_point(control)
    except ValueError:
        raise Refused('control_center_not_hit_tested') from None


class Reply:
    def __init__(self, task, desktop, path, state, mode, permit=None, switch=mode_switch):
        self.task, self.desktop, self.path, self.state = task, desktop, path, state
        self.mode, self.permit, self.switch = mode, permit, switch
        self.order = task.get('amazonOrderId')
        self.buyer = task['payload']['buyerName']
        self.body = task['payload'].get('body')
        # Orderless: the live route must show exactly the case the hub proved from Amazon's mail.
        self.case_uuid = task['payload'].get('caseKey') if self.order is None else None
        self.case_key = None if self.case_uuid is None else 'cc=' + self.case_uuid
        self.history = None
        self.started = time.monotonic()
        self.result = {'timings': {}}

    def mark(self, phase, **values):
        self.result['timings'][phase] = round(time.monotonic() - self.started, 2)
        self.state.update(phase=phase, **values)
        if self.path is not None:
            save(self.path, self.state)

    def scoped(self, mode, *, foreground=False):
        snapshot = self.desktop.foreground(mode) if foreground else self.desktop.read(mode)
        reply = snapshot['reply']
        require(snapshot['buyer'] == self.buyer and snapshot['order'] == self.order
                and (self.case_key is None or reply['caseKey'] == self.case_key), 'thread_identity_mismatch')
        # Defence in depth: an orderless task is never satisfied by any order thread or other case.
        require(self.order is not None or (snapshot['order'] is None and self.case_key is not None
                                           and reply['caseKey'] == self.case_key), 'thread_identity_mismatch')
        return snapshot

    def precheck(self, snap):
        messages = snap['messages']
        require(not snap['reply']['processing'], 'response_processing')
        answers = self.task['payload'].get('answers')
        text = answers.get('text') if isinstance(answers, dict) else None
        expected = ' '.join(text.split()) if isinstance(text, str) else ''
        last = next((' '.join(m['text'].split()) for m in reversed(messages) if m['author'] == 'buyer'), '')
        # Orderless cases have no order to anchor them, so only the exact normalized text counts.
        fuzzy = self.order is not None and min(len(last), len(expected)) >= 25 and (last in expected or expected in last)
        require(expected and (last == expected or fuzzy), 'last_buyer_message_differs')
        require(not any(norm(self.body) in norm(m['text']) for m in messages), 'approved_body_already_present')
        require(messages[-1]['author'] == 'buyer', 'seller_already_last')
        require(self.history is None or messages == self.history, 'thread_history_changed')

    def locate(self, inbox):
        for step in range(worker.UIA_ZOOM_OUT_MAX + 1):
            inbox = self.desktop.foreground('reply-inbox', inbox)
            worker.verify_uia_inbox(inbox)
            rows = [row for row in inbox['rows'] if row['buyer'] == self.buyer]
            require(len(rows) == 1, 'buyer_row_missing_or_ambiguous')
            row = rows[0]
            if row['active']:
                return
            if row['rect']['centerHitsRow']:
                self.desktop.click(row)
                return
            if step < worker.UIA_ZOOM_OUT_MAX:
                if not self.desktop.zoom_out():
                    break
                inbox = self.desktop.read('reply-inbox')
        raise Refused('buyer_row_not_visible')

    def check_history(self, snap):
        if self.mode == 'explore':
            require(snap['messages'] == self.history, 'thread_history_changed')
            require(not snap['reply']['processing'], 'response_processing')
        else:
            self.precheck(snap)

    def first_thread(self):
        # At some zoom levels Chrome inserts a visible hyphen in the document
        # text which is absent from the message's accessible name. Change the
        # display scale and read both again. Only an exact match may proceed.
        for step in range(worker.UIA_ZOOM_OUT_MAX + 1):
            try:
                return self.scoped('reply', foreground=True)
            except ValueError as exc:
                if str(exc) != 'UIA refused: message_text' or step == worker.UIA_ZOOM_OUT_MAX:
                    raise
                inbox = self.desktop.foreground('reply-inbox')
                worker.verify_uia_inbox(inbox)
                active = [row['buyer'] for row in inbox['rows'] if row['active']]
                require(active == [self.buyer], 'thread_identity_mismatch')
                if not self.desktop.zoom_out():
                    raise

    def fit_control(self, mode, snap, name):
        def visible():
            control = snap['reply'][name]
            require(control is not None and control['enabled'], 'control_missing_or_disabled')
            try:
                point(control)
            except Refused:
                return None
            return control

        control = visible()
        if control is not None:
            return snap, control
        original = snap['reply'][name]
        trace = self.result.setdefault('fit', {}).setdefault(name, [])
        method = 'ScrollItemPattern' if self.desktop.scroll_item(mode, snap, name) else 'ScrollItemPattern unavailable'
        # The history can have no safe wheel point when the composer covers it.
        # Reflow our bound tab, then re-read the case and hit-test the exact control.
        zooms = 0
        attempts = 5 + worker.UIA_ZOOM_OUT_MAX
        for step in range(attempts):
            snap = self.scoped(mode, foreground=True)
            after = snap['reply'][name]
            trace.append(dict(method=method, before=original['rect'], after=after['rect'] if after else None))
            self.check_history(snap)
            control = visible()
            if control is not None:
                return snap, control
            original = after
            coordinates = snap['reply']['wheelPoint']
            if step < 4 and coordinates is not None:
                self.desktop.wheel((coordinates['x'], coordinates['y']))
                method = 'mouse wheel'
            elif step + 1 < attempts:
                if zooms >= worker.UIA_ZOOM_OUT_MAX or not self.desktop.zoom_out():
                    break
                zooms += 1
                method = 'zoom out'
        raise Refused(name + '_center_not_hit_tested')

    def clear_draft(self):
        snap = self.scoped('composer', foreground=True)
        # A slow first read after paste can expire. The cleanup read can still
        # prove the exact draft in the original conversation before we erase it.
        if (self.state.get('phase') == 'paste_intent' and snap['messages'] == self.history
                and not snap['reply']['processing'] and norm(snap['reply']['value']) == norm(self.body)):
            self.result['readbackMatched'] = True
            self.mark('paste_verified')
        if snap['reply']['value'] != '':
            field = snap['reply']['field']
            if not field['focused']:
                self.desktop.click(field)
                snap = self.scoped('composer', foreground=True)
            require(snap['reply']['field']['focused'], 'clear_focus_unproven')
            self.desktop.clear()
        require(self.scoped('composer')['reply']['value'] == '', 'empty_field_unproven')
        self.result['fieldEmpty'] = True
        self.mark('cleared', draftPossible=False)

    def empty_focused_field(self):
        """The reply field, focused and proven empty — or None when it cannot be emptied."""
        snap = self.scoped('composer', foreground=True)
        field = snap['reply']['field']
        if not field['focused']:
            self.desktop.click(field)
            snap = self.scoped('composer', foreground=True)
        require(snap['reply']['field']['focused'], 'clear_focus_unproven')
        if snap['reply']['value'] != '':
            self.desktop.clear()
            # Clearing can move the focus: read again with Chrome in front and
            # take the field back before anything else is keyed.
            snap = self.scoped('composer', foreground=True)
            if snap['reply']['value'] == '' and not snap['reply']['field']['focused']:
                self.desktop.click(snap['reply']['field'])
                snap = self.scoped('composer', foreground=True)
        if snap['reply']['value'] != '':
            return None
        require(snap['reply']['field']['focused'], 'clear_focus_unproven')
        return snap

    def typing_check(self, typed):
        """The last look before more keys go out: this conversation in front, the reply
        field focused and holding exactly what has been typed so far. Keys that are
        landing anywhere else stop after one piece."""
        snap = self.scoped('composer', foreground=True)
        reply = snap['reply']
        require(reply['field']['focused'], 'type_focus_unproven')
        require(norm(reply['value'] or '').rstrip() == typed.rstrip(), 'type_progress_mismatch')

    def open_composer(self):
        self.mark('preflight')
        require(self.permit is None or self.switch() == self.mode, 'mode_changed')
        self.desktop.start()
        self.mark('focus')
        inbox = self.desktop.open(no_typing=self.mode == 'explore')
        self.mark('locate')
        self.locate(inbox)
        self.mark('precheck')
        snap = self.first_thread()
        require(self.case_uuid is None or snap['reply']['caseKey'] == self.case_key, 'thread_identity_mismatch')
        self.case_key = snap['reply']['caseKey']
        self.history = snap['messages']
        self.check_history(snap)
        self.mark('thread_verified')
        if snap['reply']['write'] is not None:
            _, write = self.fit_control('reply', snap, 'write')
            self.result['write'] = write
            self.mark('write_visible')
            self.desktop.click(write)
            self.mark('write_clicked')
        # Some threads open directly in the reply editor. Its identity, history
        # and empty value must pass the same checks before touching the field.
        snap = self.scoped('composer', foreground=True)
        self.check_history(snap)
        reply = snap['reply']
        self.result['composer'] = {key: reply[key] for key in ('field', 'send', 'close', 'scope')}
        self.mark('composer_open')
        require(reply['value'] == '', 'composer_not_empty')
        return snap

    def explore(self):
        try:
            snap = self.open_composer()
            self.result['fieldEmpty'] = True
            close = snap['reply']['close']
            if close is not None:
                self.desktop.click(close)
                closed = self.scoped('reply')
                require(closed['reply']['write'] is not None, 'composer_close_unproven')
                self.mark('composer_closed')
        finally:
            self.finish()
        return self.result

    def prepare(self):
        snap = self.open_composer()
        snap, field = self.fit_control('composer', snap, 'field')
        require(snap['reply']['value'] == '', 'composer_not_empty')
        self.desktop.click(field)
        clipboard_error = None
        try:
            self.desktop.prepare_paste(self.body)
        except Exception as exc:
            # Nothing has been keyed yet. A clipboard that could not be loaded
            # leaves the other two ways; anything else stops here as before.
            clipboard_error = error_code(exc)
            if clipboard_error not in CLIPBOARD_ERRORS:
                raise
        snap = self.scoped('composer', foreground=True)
        self.precheck(snap)
        require(snap['reply']['value'] == '' and snap['reply']['field']['focused'], 'paste_focus_unproven')
        require(self.permit is None or self.switch() == self.mode, 'mode_changed')
        self.mark('paste_intent', draftPossible=True, pasteEverArmed=True)
        # Read back until the field holds exactly the approved text; the exact
        # hash stays the only way past this step. A wrong text in the field is
        # cleared, the field proven empty, and the next way of entering the
        # text is tried (FILL_METHODS). Nothing is sent from this step.
        want = sha(norm(self.body))
        trace = self.result.setdefault('fillTrace', [])
        diags = self.result.setdefault('readbackDiag', [])
        got = ''
        for method in FILL_METHODS:
            step = dict(method=method)
            trace.append(step)
            if method == 'paste' and clipboard_error:
                step['skipped'] = clipboard_error
                continue
            if method != 'paste':
                if self.empty_focused_field() is None:
                    step['skipped'] = 'field_not_empty'
                    break  # the normal cleanup below decides what is left in the field
            if method == 'paste_after_clipboard_restart':
                try:
                    self.desktop.restart_clipboard_helper()
                    self.desktop.prepare_paste(self.body)
                    snap = self.scoped('composer', foreground=True)
                    require(snap['reply']['value'] == '' and snap['reply']['field']['focused'], 'paste_focus_unproven')
                except Exception as exc:
                    if str(exc) == 'terminated':
                        raise
                    step['skipped'] = error_code(exc)
                    continue
            if method == 'type':
                if not typable(self.body):
                    step['skipped'] = 'not_typable'
                    continue
                self.desktop.type_text(self.body, self.typing_check)
            else:
                self.desktop.paste()
            for attempt in range(READBACK_TRIES):
                snap = self.scoped('composer')
                got = norm(snap['reply']['value'] or '')
                if sha(got) == want:
                    break
                if attempt + 1 < READBACK_TRIES:
                    time.sleep(READBACK_PAUSE)
            if sha(got) == want:
                step['matched'] = True
                break
            diags.append(readback_diff(got, norm(self.body)))
        if not diags:
            self.result.pop('readbackDiag')
        require(sha(got) == want, 'readback_hash_mismatch')
        self.result['readbackMatched'] = True
        self.mark('paste_verified')

    def send(self):
        require(self.mode == 'live' and self.switch() == 'live', 'live_switch_off')
        require(not self.state.get('sendIntent'), 'send_already_armed')
        snap = self.scoped('composer', foreground=True)
        self.precheck(snap)
        button = snap['reply']['send']
        if button is not None and button['enabled']:
            snap, button = self.fit_control('composer', snap, 'send')
        require(sha(norm(snap['reply']['value'])) == sha(norm(self.body)), 'pre_send_hash_mismatch')
        point(button)
        old_document = snap['documentKey']
        self.mark('permit_requested', permitRequested=True)
        try:
            # The permit names the same identity as the task: an order, or the proven case key.
            identity = dict(order_id=self.order) if self.order is not None else dict(case_key=self.case_uuid)
            permit = self.permit(task_id=self.task['id'], claim_token=self.state['claimToken'],
                                 body_sha256=self.task['bodySha256'], **identity)
            arrived = time.monotonic()
            issued, expiry = timestamp(permit['issuedAt']), timestamp(permit['expiresAt'])
            require(uia.string(permit.get('permit'), 4096) and permit['ttlSeconds'] == 30
                    and expiry - issued == dt.timedelta(seconds=30), 'permit_unusable')
        except Exception:
            raise Refused('permit_refused_or_expired') from None

        def hub_now():
            return issued + dt.timedelta(seconds=time.monotonic() - arrived)

        def check_permit():
            require(self.switch() == 'live', 'permit_or_live_switch_expired')
            checked = hub_now()
            require(checked < expiry - dt.timedelta(seconds=3), 'permit_or_live_switch_expired')
            return checked.isoformat()

        def arm_click():
            armed_at = check_permit()
            self.mark('send', sendIntent=armed_at)
            try:
                self.state['sendIntent'] = check_permit()
            except Refused:
                self.state.pop('sendIntent')
                self.mark('permit_requested')
                raise

        # The session guard runs before arming; the last expiry check runs
        # after the durable marker and immediately before the one raw click.
        self.desktop.click(button, final_check=arm_click)
        sent_at = self.state['sendIntent']
        self.mark('verify')
        trace = self.result.setdefault('verifyTrace', [])

        def proven(observed_at, left):
            identity = dict(orderId=self.order) if self.order is not None else dict(caseKey=self.case_uuid)
            self.result['sentVerification'] = dict(
                source='seller_central_screen', method='uia_read', storeIndex=1, **identity,
                bodySha256=self.task['bodySha256'], sentAt=sent_at, observedAt=observed_at,
                sellerMessageVisible=True, followsBuyerMessage=True, afterReload=True,
                processingResponse=False, leftResponseNeeded=left,
                evidenceRef='cs-reply-uia/' + self.task['id'], permit=permit['permit'])
            proof = self.result['sentVerification']
            self.mark('send_verified', evidence={key: value for key, value in proof.items() if key != 'permit'},
                      report=dict(outcome='DONE', result={'phase': 'send_verified', 'sentVerification': proof}))

        # Seller Central posts the reply in the background. Reloading the page
        # in the same second could cut that request short: give it time first.
        time.sleep(6)
        # 1. The thread as it stands on the screen, BEFORE any reload. An
        #    answered thread leaves the "Response needed" list, so after a
        #    reload it can no longer be opened from that list (first live
        #    send, 2026-11-29: sent, and unprovable for exactly this reason).
        seen = False
        checked_list = False
        left_list = False
        for _ in range(3):
            snap = None
            for mode in ('reply', 'composer'):
                try:
                    snap = self.scoped(mode)
                    break
                except (Refused, ValueError) as exc:
                    trace.append(dict(step='before_reload', mode=mode, error=error_code(exc)))
                    # Amazon can remove the row immediately and clear the history.
                    # Check the complete list once before retrying an empty thread.
                    if str(exc) == 'UIA refused: message_layout' and not checked_list:
                        checked_list = True
                        try:
                            current = self.desktop.read('reply-inbox')
                            worker.verify_uia_inbox(current)
                            left_list = not any(row['buyer'] == self.buyer for row in current['rows'])
                        except (Refused, ValueError):
                            pass
                        if left_list:
                            trace.append(dict(step='before_reload', leftList=True))
                            break
            if left_list:
                break
            if snap is not None:
                shown = self.sent_shown(snap)
                trace.append(dict(step='before_reload', messages=len(snap['messages']),
                                  last=snap['messages'][-1]['author'] if snap['messages'] else None,
                                  processing=snap['reply']['processing'], shown=shown))
                seen = seen or shown
                if shown and not snap['reply']['processing']:
                    break
            time.sleep(3)
        # 2. After a reload — Amazon's own state, not this page's memory of
        #    it: either the thread is gone from "Response needed" (and the
        #    reply was read in it a moment ago), or it is still listed and
        #    shows the reply when opened again.
        for _ in range(4):
            self.desktop.reload()
            try:
                inbox = self.desktop.read('reply-inbox')
                worker.verify_uia_inbox(inbox)
            except (Refused, ValueError) as exc:
                trace.append(dict(step='after_reload', error=error_code(exc)))
                time.sleep(3)
                continue
            listed = [row for row in inbox['rows'] if row['buyer'] == self.buyer]
            reloaded = inbox['documentKey'] != old_document
            trace.append(dict(step='after_reload', rows=len(inbox['rows']), listed=len(listed), reloaded=reloaded))
            if reloaded and not listed:
                # Not a proof of WHAT was sent — but the hub should know the
                # thread was answered: it then waits for Amazon's confirmation
                # email instead of raising an alarm.
                self.result['leftResponseNeeded'] = True
                if seen:
                    return proven(hub_now().isoformat(), True)
                # The thread was answered, but its text was not read back:
                # nothing more can be learned from the list — Amazon's
                # confirmation email settles it.
                raise Refused('sent_text_not_read_back')
            if reloaded and len(listed) == 1:
                try:
                    self.locate(inbox)
                    snap = self.scoped('reply', foreground=True)
                except (Refused, ValueError) as exc:
                    trace.append(dict(step='after_reload_thread', error=error_code(exc)))
                else:
                    if self.sent_shown(snap) and not snap['reply']['processing']:
                        return proven(hub_now().isoformat(), False)
            time.sleep(5)
        raise Refused('sent_message_unproven')

    def sent_shown(self, snap):
        """Our reply stands after the history the send started from — and nothing else does."""
        messages = snap['messages']
        if messages[:len(self.history)] != self.history:
            return False
        # A new buyer message makes this ambiguous, even if one seller body matches.
        tail = messages[len(self.history):]
        return bool(tail) and all(m['author'] == 'seller' for m in tail) and sum(
            norm(m['text']) == norm(self.body) for m in tail) == 1

    def sent_visible(self, snap):
        return not snap['reply']['processing'] and self.sent_shown(snap)

    def finish(self):
        self.desktop.close()
        self.result['timings']['cleanup'] = round(time.monotonic() - self.started, 2)
        self.result['cleanupErrors'] = self.desktop.cleanup_errors
        self.result['tabClosed'] = self.desktop.tab_closed

    def run(self):
        if self.state.get('sendIntent') or self.state.get('draftPossible') or self.state.get('permitRequested'):
            outcome, result = failure_result(self.state)
            return dict(outcome=outcome, error='interrupted_attempt', result=result)
        error = None
        try:
            self.prepare()
            if self.mode == 'live':
                self.send()
            else:
                self.clear_draft()
                error = 'dry_run_completed'
        except Exception as exc:
            error = error_code(exc)
            if not self.state.get('sendIntent') and self.state.get('draftPossible'):
                try:
                    self.clear_draft()
                except Exception:
                    self.result['fieldEmpty'] = False
        finally:
            self.finish()
        if 'sentVerification' in self.result:
            outcome, result = 'DONE', {'phase': 'send_verified'}
        else:
            outcome, result = failure_result(self.state)
        self.result.update(result)
        return dict(outcome=outcome, error=error, result=self.result)


def execute(task, path, state, mode, permit=None, *, supervised=False):
    require((mode == 'dry-run' and permit is None) if supervised else (mode == 'live' and callable(permit)),
            'supervised_send_forbidden')
    validate_task(task)
    with tempfile.TemporaryDirectory(prefix='cs-reply-uia-') as folder:
        return Reply(task, Desktop(Path(folder)), path, state, mode, permit).run()


def supervised_explore(order, buyer, hub):
    require(ORDER_ID.fullmatch(order) and uia.string(buyer), 'invalid_thread_scope')
    status = hub('cs_inbox_status')
    require(status.get('stale') is False and (
        any(c.get('order') == order and c.get('storeIndex') == 1 and c.get('status') == 'response_needed'
            and not c.get('aged') for c in status['threads'])
        or any(c.get('order') == order for c in status['notIngested'])), 'order_not_waiting')
    task = dict(amazonOrderId=order, payload=dict(buyerName=buyer))
    with tempfile.TemporaryDirectory(prefix='cs-reply-uia-') as folder:
        reply = Reply(task, Desktop(Path(folder)), None, {}, 'explore')
        try:
            return reply.explore()
        except Exception as exc:
            return dict(reply.result, error=error_code(exc))


def supervised_dry_run(task_id, list_tasks):
    require(TASK_ID.fullmatch(task_id), 'invalid_task_id')
    with journal(task_id, supervised=True) as (path, state):
        matches = [task for task in list_tasks() if isinstance(task, dict) and task.get('id') == task_id]
        require(len(matches) == 1, 'task_not_waiting_for_automatic_send')
        require(not state.get('draftPossible'), 'previous_draft_unresolved')
        return execute(matches[0], path, {}, 'dry-run', supervised=True)


def main(argv=None):
    from cs_reply_uia_runner import hub, list_tasks

    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest='mode', required=True)
    explore = modes.add_parser('explore')
    explore.add_argument('--order', required=True)
    explore.add_argument('--buyer', required=True)
    dry = modes.add_parser('dry-run')
    dry.add_argument('--task-id', required=True)
    args = parser.parse_args(argv)
    try:
        if args.mode == 'explore':
            result = supervised_explore(args.order, args.buyer, hub)
            passed = not result.get('error') and not result['cleanupErrors']
        else:
            result = supervised_dry_run(args.task_id, list_tasks)
            passed = (result['error'] == 'dry_run_completed' and result['result'].get('fieldEmpty')
                      and not result['result'].get('cleanupErrors'))
        print(json.dumps(result))
        return 0 if passed else 1
    except Exception as exc:
        print(json.dumps({'error': error_code(exc)}))
        return 1


if __name__ == '__main__':
    # TERM must unwind the screen and draft cleanup just like an ordinary failure.
    def terminate(signum, frame):
        raise Refused('terminated')

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    sys.exit(main())
