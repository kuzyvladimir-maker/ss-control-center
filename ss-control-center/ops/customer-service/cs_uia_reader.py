#!/usr/bin/env python3
"""Request-scoped, Seller Central UI Automation reads and scoped ScrollItem requests."""
import base64
import fcntl
import hashlib
import json
import math
from pathlib import Path
import re
import time
from uuid import uuid4

TASK = 'SSCC-SellerCentral-Reader'
UIA_DIR = Path(__file__).with_name('uia')
READER = 'sc_reader.ps1'
LAUNCHER = 'launch_reader.vbs'


def file_digest(name):
    return hashlib.sha256((UIA_DIR / name).read_bytes()).hexdigest().upper()
LOCATION = f"$dir=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) '{TASK}'"
TTL_SECONDS = 40
COUNTERS = ('attention', 'responseNeeded', 'reportedUnresolved', 'resolved', 'resolvedToday')
ERRORS = frozenset('tree_limit unexpected_filter counters row_layout row_date row_sla row_fields row_geometry '
                   'empty_unproven pagination thread_buyer order_panel order_label order_id thread_history '
                   'message_layout document_text message_author message_body message_text message_time '
                   'noninteractive messaging_window seller_document page_layout mobile_layout account_identity '
                   'address_changed uia_provider thread_route write_control send_control thread_control_scope composer_scope '
                   'reply_field control_rectangle tab_identity scroll_scope run_window run_focus run_edit run_button'.split())


def require(condition, field):
    if not condition:
        raise ValueError('UIA result invalid: ' + field)


def keys(value, *fields):
    return isinstance(value, dict) and value.keys() == set(fields)


def string(value, limit=512):
    return isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip())


def rectangle(rect, *, allow_empty=False):
    require(keys(rect, 'x', 'y', 'width', 'height', 'offscreen', 'centerHitsRow'), 'rectangle')
    require(all(type(rect[k]) in (float, int) and -100_000 <= rect[k] <= 100_000 and math.isfinite(rect[k])
                for k in ('x', 'y', 'width', 'height'))
            and ((rect['width'] > 0 and rect['height'] > 0) or
                 (allow_empty and rect['offscreen'] and min(rect['width'], rect['height']) == 0))
            and all(type(rect[k]) is bool for k in ('offscreen', 'centerHitsRow'))
            and not (rect['offscreen'] and rect['centerHitsRow']), 'rectangle')


def valid_hit_point(p, rect):
    return (keys(p, 'x', 'y') and not rect['offscreen'] and not rect['centerHitsRow']
            and all(type(p[k]) is int and 0 <= p[k] < limit and rect[k] <= p[k] < rect[k] + rect[size]
                    for k, size, limit in (('x', 'width', 1366), ('y', 'height', 768))))


def control(value, types, name=None):
    fields = ('type', 'name', 'class', 'patterns', 'enabled', 'focused', 'rect', 'hitTrace')
    require(keys(value, *fields) or keys(value, *fields, 'hitPoint'), 'control')
    require(value['type'] in types and (name is None or value['name'] == name)
            and all(isinstance(value[k], str) and len(value[k]) <= 512 for k in ('name', 'class'))
            and isinstance(value['patterns'], list) and all(string(p, 128) for p in value['patterns'])
            and isinstance(value['hitTrace'], list) and all(string(item, 1024) for item in value['hitTrace'])
            and type(value['enabled']) is bool and type(value['focused']) is bool, 'control')
    rectangle(value['rect'], allow_empty=True)
    if 'hitPoint' in value:
        require(value['enabled'] and valid_hit_point(value['hitPoint'], value['rect']), 'control hit point')


ORDER = r'[0-9]{3}-[0-9]{7}-[0-9]{7}'
# An orderless (pre-sale) case is bound only by its canonical lowercase UUID route key.
ORDERLESS_CASE = r'cc=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'


def thread_order(order, mode):
    # The collector's 'thread' read keeps the strict order proof; only the sender's reply and
    # composer reads may report a thread whose page shows no order identity at all.
    return (isinstance(order, str) and re.fullmatch(ORDER, order)) or (order is None and mode in ('reply', 'composer'))


def runtime_id(value):
    return isinstance(value, str) and re.fullmatch(r'-?[0-9]+(?:,-?[0-9]+){1,20}', value)


def validate(raw, request_id, mode):
    require(isinstance(raw, dict) and raw.get('id') == request_id and raw.get('mode') == mode, 'request')
    if keys(raw, 'id', 'mode', 'error'):
        error = raw['error']
        require(isinstance(error, str) and error in ERRORS, 'error code')
        raise ValueError('UIA refused: ' + error)
    require(keys(raw, 'id', 'mode', 'data'), 'envelope')
    data = raw['data']
    if mode == 'run-inbox':
        require(keys(data, 'ready', 'open', 'edit') and type(data['ready']) is bool, 'run dialog')
        if data['ready']:
            control(data['open'], ('Button',), 'OK')
            require(data['open']['class'] == 'Button' and data['open']['enabled']
                    and not data['open']['rect']['offscreen'] and data['open']['rect']['centerHitsRow']
                    and data['edit'] is None, 'run dialog')
        else:
            require(data['open'] is None, 'run dialog')
            control(data['edit'], ('Edit',), 'Open:')
            require(data['edit']['class'] == 'Edit' and data['edit']['enabled']
                    and not data['edit']['rect']['offscreen'] and data['edit']['rect']['centerHitsRow'],
                    'run dialog')
        return data
    if mode == 'tab':
        require(keys(data, 'tabKey', 'foreground') and runtime_id(data['tabKey'])
                and type(data['foreground']) is bool, 'tab identity')
        return data
    extended = mode in ('reply-inbox', 'reply', 'composer')
    extra = ('tabKey', 'documentKey', 'foreground') if extended else ()
    if mode in ('inbox', 'reply-inbox'):
        require(keys(data, 'counters', 'rows', 'pagination', *extra), 'inbox')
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
            rectangle(row['rect'])
    else:
        require(keys(data, 'buyer', 'order', 'messages', 'controls', *extra, *(['reply'] if extended else [])), 'thread')
        require(string(data['buyer']) and thread_order(data['order'], mode), 'thread identity')
        controls, messages = data['controls'], data['messages']
        require(keys(controls, 'writeMessage', 'templates', 'resolve')
                and all(type(v) is bool for v in controls.values()), 'thread controls')
        require(isinstance(messages, list) and messages, 'messages')
        for message in messages:
            require(keys(message, 'author', 'time', 'text') and message['author'] in ('buyer', 'seller')
                    and string(message['time'], 100) and string(message['text'], 1_000_000), 'message')
    if extended:
        require(all(runtime_id(data[key]) for key in ('tabKey', 'documentKey')) and type(data['foreground']) is bool, 'tab identity')
    if mode in ('reply', 'composer'):
        reply = data['reply']
        require(keys(reply, 'caseKey', 'processing', 'write', 'field', 'send', 'value', 'wheelPoint', 'scope', 'close', 'scrolled')
                and isinstance(reply['caseKey'], str) and re.fullmatch(r'cc=[A-Za-z0-9%_.:-]{1,200}', reply['caseKey'])
                and (data['order'] is not None or re.fullmatch(ORDERLESS_CASE, reply['caseKey']))
                and type(reply['processing']) is bool and type(reply['scrolled']) is bool, 'reply')
        wheel = reply['wheelPoint']
        require(wheel is None or (keys(wheel, 'x', 'y') and
                all(type(wheel[k]) is int and 0 <= wheel[k] < limit for k, limit in [('x', 1366), ('y', 768)])),
                'wheel point')
        if mode == 'reply':
            require(all(reply[k] is None for k in ('field', 'send', 'value', 'scope', 'close')), 'closed composer')
            if reply['write'] is not None:
                control(reply['write'], ('Button', 'Hyperlink'), 'Write Message')
        else:
            require(reply['write'] is None and isinstance(reply['value'], str)
                    and len(reply['value']) <= 1_000_000, 'composer value')
            control(reply['field'], ('Edit',))
            require('ValuePatternIdentifiers.Pattern' in reply['field']['patterns'], 'editable value pattern')
            control(reply['send'], ('Button',), 'Send')
            scope = reply['scope']
            require(keys(scope, 'type', 'class', 'historyClass', 'composerClass', 'editorClass',
                         'sendWrapperClass', 'dismissWrapperClass')
                    and all(isinstance(value, str) and len(value) <= 512 for value in scope.values())
                    and 'case-message-view-composer' in scope['composerClass'].split()
                    and 'send-message-button' in scope['sendWrapperClass'].split(),
                    'composer scope')
            field_class = reply['field']['class']
            nested = ('editor' in scope['editorClass'].split()
                      and {'editor-textarea', 'fake-kat-textarea'}.issubset(field_class.split()))
            direct = (scope['editorClass'] == scope['composerClass']
                      and field_class.strip() == 'undefined fake-kat-textarea')
            require(nested or direct, 'composer scope')
            if reply['close'] is not None:
                control(reply['close'], ('Button',))
                direct = reply['close']['name'] in ('Close', 'Cancel', 'Close message', 'Cancel message')
                back = ('case-message-composer-back-to-experience-selection' in scope['dismissWrapperClass'].split()
                        and 'button' in reply['close']['class'].split())
                require(direct or back, 'composer dismiss control')
    return data


def _guarded_ps(session, code, own_rdp=False, *, guard=None):
    from cs_screen_worker import OWNER, session_free, transport_owner
    if guard is not None:
        guard(session)
    elif own_rdp:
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


def read(mode, own_rdp=False, *, guard=None, scroll=None):
    from cs_screen_worker import STATE, winrm_session
    if mode not in ('inbox', 'thread', 'reply-inbox', 'reply', 'composer', 'tab', 'run-inbox'):
        raise ValueError('Unsupported UIA read mode')
    if scroll is not None:
        require(guard is not None and not own_rdp
                and keys(scroll, 'buyer', 'order', 'tabKey', 'documentKey', 'caseKey', 'control')
                and string(scroll['buyer'])
                and all(runtime_id(scroll[key]) for key in ('tabKey', 'documentKey'))
                and isinstance(scroll['caseKey'], str)
                and re.fullmatch(r'cc=[A-Za-z0-9%_.:-]{1,200}', scroll['caseKey'])
                and ((isinstance(scroll['order'], str) and re.fullmatch(ORDER, scroll['order']))
                     or (scroll['order'] is None and re.fullmatch(ORDERLESS_CASE, scroll['caseKey'])))
                and ((mode == 'reply' and scroll['control'] == 'write')
                     or (mode == 'composer' and scroll['control'] in ('field', 'send'))), 'scroll scope')
    digest = file_digest(READER)
    launcher_digest = file_digest(LAUNCHER)
    request_id = uuid4().hex
    # The task action is fixed. Any view adjustment carries the verified thread and named control.
    output_name = f'result-{request_id}.json'
    names = f"$request=Join-Path $dir 'request.json';$out=Join-Path $dir '{output_name}'"
    with (STATE/'uia-reader.lock').open('a') as lock:
        # A second caller must fail immediately, even if the first loses WinRM.
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('UIA reader is already in use') from None
        session = winrm_session()
        # A full, read-only composer snapshot can exceed 40 seconds on the live
        # Windows host. The registered reader caps requests at 60 seconds.
        ttl = 55 if mode == 'composer' and scroll is None else TTL_SECONDS
        expires = int(time.time()) + ttl
        deadline = time.monotonic() + ttl
        request = dict(id=request_id, mode=mode, expires=expires)
        if scroll is not None:
            request['scroll'] = scroll
        request_json = json.dumps(request, ensure_ascii=True, separators=(',', ':')).replace("'", "''")
        start = f"""
{names}
$t=Get-ScheduledTask -TaskPath '\\' -TaskName '{TASK}'
# The reader publishes its result before the scheduled launcher exits.
# Only wait for that read to finish. Never start a second instance.
$idleUntil=[DateTime]::UtcNow.AddSeconds(3)
while ($t.State -eq 'Running' -and [DateTime]::UtcNow -lt $idleUntil) {{
  Start-Sleep -Milliseconds 200
  $t=Get-ScheduledTask -TaskPath '\\' -TaskName '{TASK}'
}}
if ($t.State -ne 'Ready' -or @($t.Actions).Count -ne 1 -or @($t.Triggers | Where-Object {{ $_ }}).Count) {{
  throw 'Reader task is not ready'
}}
$script=Join-Path $dir '{READER}'
$launcher=Join-Path $dir '{LAUNCHER}'
$engine=Join-Path $env:SystemRoot 'System32\\wscript.exe'
$argsForReader='"'+$launcher+'" //B //NoLogo'
$digest=(Get-FileHash -Algorithm SHA256 -LiteralPath $script).Hash
$launcherDigest=(Get-FileHash -Algorithm SHA256 -LiteralPath $launcher).Hash
if ($digest -cne '{digest}' -or $launcherDigest -cne '{launcher_digest}' -or
    $t.Actions[0].Execute -ine $engine -or $t.Actions[0].Arguments -cne $argsForReader -or
    $t.Principal.LogonType -ne 'Interactive' -or $t.Settings.ExecutionTimeLimit -ne 'PT2M' -or
    $t.Description -cne ('SSCC UIA SHA256 '+$digest+' launcher '+$launcherDigest)) {{
  throw 'Reader task does not match installed script'
}}
Get-ChildItem -LiteralPath $dir -File | Where-Object {{
  $_.Name -cmatch '\\Aresult-[a-f0-9]{{32}}\\.json(?:\\.tmp)?\\z'
}} | Remove-Item -ErrorAction Stop
if ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() -ge {expires}) {{ throw 'Request expired' }}
$staged=$request+'.tmp'
try {{
  [IO.File]::WriteAllText($staged,'{request_json}')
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
            _guarded_ps(session, start, own_rdp, guard=guard)
            while time.monotonic() < deadline:
                encoded = _guarded_ps(session, consume, own_rdp, guard=guard)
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
                    _guarded_ps(session, cleanup, own_rdp, guard=guard)
                except ValueError:
                    # An active session or lost transport forbids further operations. The
                    # request has a Windows-enforced expiry and its UUID cannot be reused.
                    pass


def read_inbox(own_rdp=False):
    return read('inbox', own_rdp)


def read_thread():
    return read('thread')
