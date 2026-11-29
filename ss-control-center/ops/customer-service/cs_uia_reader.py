#!/usr/bin/env python3
"""Request-scoped, read-only Seller Central UI Automation transport."""
import base64
import datetime as dt
import fcntl
import hashlib
import json
import math
from pathlib import Path
import re
import time
from uuid import uuid4
from zoneinfo import ZoneInfo

TASK = 'SSCC-SellerCentral-Reader'
LOCATION = f"$dir=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) '{TASK}'"
TTL_SECONDS = 40
COUNTERS = ('attention', 'responseNeeded', 'reportedUnresolved', 'resolved', 'resolvedToday')
ERRORS = frozenset('tree_limit unexpected_filter counters row_layout row_date row_sla row_fields row_geometry '
                   'empty_unproven pagination thread_buyer order_panel order_label order_id thread_history '
                   'message_layout document_text message_author message_body message_text message_time '
                   'noninteractive messaging_window seller_document page_layout mobile_layout account_identity '
                   'address_changed uia_provider'.split())


def require(condition, field):
    if not condition:
        raise ValueError('UIA result invalid: ' + field)


def keys(value, *fields):
    return isinstance(value, dict) and value.keys() == set(fields)


def string(value, limit=512):
    return isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip())


def validate(raw, request_id, mode):
    require(isinstance(raw, dict) and raw.get('id') == request_id and raw.get('mode') == mode, 'request')
    if keys(raw, 'id', 'mode', 'error'):
        error = raw['error']
        require(isinstance(error, str) and error in ERRORS, 'error code')
        raise ValueError('UIA refused: ' + error)
    require(keys(raw, 'id', 'mode', 'data'), 'envelope')
    data = raw['data']
    if mode == 'inbox':
        require(keys(data, 'counters', 'rows', 'pagination'), 'inbox')
        counters, rows, pagination = data['counters'], data['rows'], data['pagination']
        require(keys(counters, *COUNTERS) and all(type(n) is int and 0 <= n < 10**8 for n in counters.values()), 'counters')
        require(keys(pagination, 'page', 'hasPrevious', 'hasNext') and type(pagination['page']) is int
                and 1 <= pagination['page'] <= 999999 and type(pagination['hasPrevious']) is bool
                and type(pagination['hasNext']) is bool, 'pagination')
        require(isinstance(rows, list), 'rows')
        for row in rows:
            require(keys(row, 'buyer', 'date', 'preview', 'overSla', 'active', 'unread', 'rect'), 'row')
            require(all(string(row[k]) for k in ('buyer', 'date', 'preview')), 'row text')
            require(all(type(row[k]) is bool for k in ('overSla', 'active', 'unread')), 'row flags')
            rect = row['rect']
            require(keys(rect, 'x', 'y', 'width', 'height', 'offscreen', 'centerHitsRow'), 'rectangle')
            require(all(type(rect[k]) in (float, int) and -100_000 <= rect[k] <= 100_000 and math.isfinite(rect[k])
                        for k in ('x', 'y', 'width', 'height'))
                    and rect['width'] > 0 and rect['height'] > 0
                    and type(rect['offscreen']) is bool and type(rect['centerHitsRow']) is bool
                    and not (rect['offscreen'] and rect['centerHitsRow']), 'rectangle')
    else:
        require(keys(data, 'buyer', 'order', 'messages', 'controls'), 'thread')
        require(string(data['buyer']) and isinstance(data['order'], str)
                and re.fullmatch(r'[0-9]{3}-[0-9]{7}-[0-9]{7}', data['order']), 'thread identity')
        controls, messages = data['controls'], data['messages']
        require(keys(controls, 'writeMessage', 'templates', 'resolve')
                and all(type(v) is bool for v in controls.values()), 'thread controls')
        require(isinstance(messages, list) and messages, 'messages')
        for message in messages:
            require(keys(message, 'author', 'time', 'text') and message['author'] in ('buyer', 'seller')
                    and string(message['time'], 100) and string(message['text'], 1_000_000), 'message')
    return data


def _guarded_ps(session, code, own_rdp=False):
    from cs_screen_worker import OWNER, session_free, transport_owner
    require_live_hours()
    if own_rdp:
        # The one read allowed with a connected desktop: the collector's OWN RDP transport,
        # proven by the unit's owner. Any other active session still stops everything.
        if transport_owner() != OWNER:
            raise ValueError('UIA wake read needs the collector\'s own RDP transport')
    else:
        session_free(session)
    # Keep remote errors and output out of logs. Only known, fixed statuses may escape.
    try:
        result = session.run_ps("$ErrorActionPreference='Stop';" + LOCATION + "\n" + code)
    except Exception:
        raise ValueError('UIA WinRM command unavailable') from None
    if result.status_code:
        raise ValueError('UIA WinRM command failed')
    try:
        return result.std_out.decode('ascii').strip()
    except UnicodeError:
        raise ValueError('UIA WinRM response encoding invalid') from None


def require_live_hours():
    if not 8 <= dt.datetime.now(ZoneInfo('America/New_York')).hour < 22:
        raise ValueError('UIA live hours are 08:00–22:00 Eastern')


def read(mode, own_rdp=False):
    from cs_screen_worker import STATE, winrm_session
    if mode not in ('inbox', 'thread'):
        raise ValueError('Unsupported UIA read mode')
    digest = hashlib.sha256(Path(__file__).with_name('uia').joinpath('sc_reader.ps1').read_bytes()).hexdigest().upper()
    request_id = uuid4().hex
    # The task action is fixed. The mailbox carries exactly three scalar values and no commands.
    output_name = f'result-{request_id}.json'
    names = f"$request=Join-Path $dir 'request.json';$out=Join-Path $dir '{output_name}'"
    with (STATE/'uia-reader.lock').open('a') as lock:
        # A second caller must fail immediately, even if the first loses WinRM.
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('UIA reader is already in use') from None
        session = winrm_session()
        expires = int(time.time()) + TTL_SECONDS
        deadline = time.monotonic() + TTL_SECONDS
        start = f"""
{names}
$t=Get-ScheduledTask -TaskPath '\\' -TaskName '{TASK}'
if ($t.State -ne 'Ready' -or @($t.Actions).Count -ne 1 -or @($t.Triggers | Where-Object {{ $_ }}).Count) {{
  throw 'Reader task is not ready'
}}
$script=Join-Path $dir 'sc_reader.ps1'
$engine=Join-Path $PSHOME 'powershell.exe'
$argsForReader='-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "'+$script+'"'
$digest=(Get-FileHash -Algorithm SHA256 -LiteralPath $script).Hash
if ($digest -cne '{digest}' -or $t.Actions[0].Execute -ine $engine -or
    $t.Actions[0].Arguments -cne $argsForReader -or $t.Principal.LogonType -ne 'Interactive' -or
    $t.Settings.ExecutionTimeLimit -ne 'PT2M' -or $t.Description -cne ('SSCC UIA SHA256 '+$digest)) {{
  throw 'Reader task does not match installed script'
}}
Get-ChildItem -LiteralPath $dir -File | Where-Object {{
  $_.Name -cmatch '\\Aresult-[a-f0-9]{{32}}\\.json(?:\\.tmp)?\\z'
}} | Remove-Item -ErrorAction Stop
if ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() -ge {expires}) {{ throw 'Request expired' }}
$staged=$request+'.tmp'
try {{
  [IO.File]::WriteAllText($staged,'{{"id":"{request_id}","mode":"{mode}","expires":{expires}}}')
  if ([IO.File]::Exists($request)) {{ [IO.File]::Delete($request) }}
  [IO.File]::Move($staged,$request)
}} finally {{ [IO.File]::Delete($staged) }}
Start-ScheduledTask -InputObject $t
"""
        # Poll within WinRM to avoid reconnecting on every short sleep. A zero status without an
        # exact envelope is still a failed read. Consume the file before returning its contents.
        consume = f"""
{names}
$end=[DateTime]::UtcNow.AddSeconds(8)
while (!(Test-Path -LiteralPath $out) -and [DateTime]::UtcNow -lt $end) {{ Start-Sleep -Milliseconds 200 }}
if (Test-Path -LiteralPath $out) {{
  try {{ [Convert]::ToBase64String([IO.File]::ReadAllBytes($out)) }}
  finally {{ [IO.File]::Delete($request); [IO.File]::Delete($out) }}
}}
"""
        cleanup = f"""
{names}
if (Test-Path -LiteralPath $request) {{
  $pending=[IO.File]::ReadAllText($request) | ConvertFrom-Json
  if ($pending.id -ceq '{request_id}') {{ [IO.File]::Delete($request) }}
}}
[IO.File]::Delete($out)
"""
        consumed = False
        try:
            _guarded_ps(session, start, own_rdp)
            while time.monotonic() < deadline:
                encoded = _guarded_ps(session, consume, own_rdp)
                if not encoded:
                    continue
                consumed = True  # Windows already removed it, including for invalid JSON.
                if time.monotonic() >= deadline:
                    break
                try:
                    raw = json.loads(base64.b64decode(encoded, validate=True).decode('utf-8'))
                except (ValueError, UnicodeError):
                    raise ValueError('UIA result is not valid UTF-8 JSON') from None
                return validate(raw, request_id, mode)
            raise ValueError('UIA request expired without a current result')
        finally:
            if not consumed:
                try:
                    _guarded_ps(session, cleanup, own_rdp)
                except ValueError:
                    # An active session or lost transport forbids further operations. The
                    # request has a Windows-enforced expiry and its UUID cannot be reused.
                    pass


def read_inbox(own_rdp=False):
    return read('inbox', own_rdp)


def read_thread():
    return read('thread')
