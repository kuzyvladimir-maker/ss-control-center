import base64
import copy
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cs_screen_worker as worker
import cs_uia_reader as uia

ORDER = '000-1234567-1234567'
ROW = dict(buyer='Fixture buyer', date='Nov 29, 2026', preview='Fixture preview', overSla=True, active=True,
           unread=False, rect=dict(x=200, y=300, width=100, height=40, offscreen=False, centerHitsRow=True))
INBOX = dict(counters=dict(attention=1, responseNeeded=1, reportedUnresolved=0, resolved=5, resolvedToday=0),
             rows=[ROW], pagination=dict(page=1, hasPrevious=False, hasNext=False))
THREAD = dict(buyer=ROW['buyer'], order=ORDER, messages=[dict(author='buyer', time='Nov 29, 2026 1:21 PM', text=' A\nB ')],
              controls=dict(writeMessage=True, templates=False, resolve=True))


class FakeWinRM:
    def __init__(self, envelope=None, active=False):
        self.events = []
        self.envelope = envelope or (lambda mode, data, request_id: dict(id=request_id, mode=mode, data=data))
        self.active = active

    def run_cmd(self, cmd):
        self.events.append(cmd)
        return SimpleNamespace(status_code=0, std_out=b'USERNAME\n fixture 2 '+(b'Active' if self.active else b'Disc'))

    def run_ps(self, script):
        self.events.append(script)
        if 'Start-ScheduledTask' in script:
            self.request = json.loads(re.search(r"""WriteAllText\(\$staged,'(.*?)'\)""", script)[1])
            return SimpleNamespace(status_code=0, std_out=b'')
        if 'ReadAllBytes($out)' in script:
            mode = self.request['mode']
            data = INBOX if mode == 'inbox' else THREAD
            raw = self.envelope(mode, data, self.request['id'])
            return SimpleNamespace(status_code=0, std_out=base64.b64encode(json.dumps(raw).encode()) if raw else b'')
        return SimpleNamespace(status_code=0, std_out=b'')


class WinRmReaderTest(unittest.TestCase):
    def call(self, fake, reader):
        with tempfile.TemporaryDirectory() as folder, patch.object(worker, 'STATE', Path(folder)), \
             patch.object(worker, 'winrm_session', return_value=fake), patch.object(uia, 'require_live_hours'):
            return reader()

    def test_fixed_task_id_ttl_reads_and_deletes_matching_result(self):
        for read, expected in ((uia.read_inbox, INBOX), (uia.read_thread, THREAD)):
            with self.subTest(read=read.__name__):
                fake = FakeWinRM()
                self.assertEqual(self.call(fake, read), expected)
                self.assertEqual(fake.events[::2], ['quser', 'quser'])
                self.assertIn(uia.TASK, fake.events[1])
                self.assertIn(f"result-{fake.request['id']}.json", fake.events[3])
                self.assertIn('finally { [IO.File]::Delete($request); [IO.File]::Delete($out) }', fake.events[3])

    def test_active_refuses_before_powershell(self):
        fake = FakeWinRM(active=True)
        with self.assertRaisesRegex(ValueError, 'session active'):
            self.call(fake, uia.read_inbox)
        self.assertEqual(set(fake.events), {'quser'})

    def test_wrong_id_or_mode_is_discarded(self):
        for envelope in (lambda m, d, i: dict(mode=m, data=d, id='f'*32),
                         lambda m, d, i: dict(mode='thread', data=d, id=i)):
            fake = FakeWinRM(envelope)
            with self.assertRaisesRegex(ValueError, 'invalid: request'):
                self.call(fake, uia.read_inbox)
            self.assertIn('[IO.File]::Delete($out)', fake.events[-1])

    def test_expired_read_removes_its_mailbox(self):
        fake = FakeWinRM(lambda *args: None)
        with patch.object(uia.time, 'monotonic', side_effect=[0, 1, uia.TTL_SECONDS+1]):
            with self.assertRaisesRegex(ValueError, 'expired'):
                self.call(fake, uia.read_inbox)
        self.assertIn(f"$pending.id -ceq '{fake.request['id']}'", fake.events[-1])
        self.assertIn('[IO.File]::Delete($out)', fake.events[-1])

    def test_known_failure_without_raw_provider_content(self):
        for error, message in [('mobile_layout', 'refused: mobile_layout'), ('private diagnostic', 'invalid: error code')]:
            fake = FakeWinRM(lambda mode, _, request_id: dict(id=request_id, mode=mode, error=error))
            with self.assertRaisesRegex(ValueError, message):
                self.call(fake, uia.read_inbox)

    def test_malformed_rows_and_messages(self):
        changes = (
            ('inbox', INBOX, lambda d: d['rows'][0]['rect'].update(x=float('nan'))),
            ('inbox', INBOX, lambda d: d['rows'][0].update(active=1)),
            ('inbox', INBOX, lambda d: d['counters'].update(responseNeeded=True)),
            ('inbox', INBOX, lambda d: d['pagination'].update(page=0)),
            ('thread', THREAD, lambda d: d.update(order='000-...')),
            ('thread', THREAD, lambda d: d['messages'][0].update(author='other')),
        )
        for mode, original, change in changes:
            data = copy.deepcopy(original)
            change(data)
            with self.assertRaisesRegex(ValueError, 'UIA result invalid'):
                uia.validate(dict(id='test', mode=mode, data=data), 'test', mode)


PWSH = os.environ.get('CS_TEST_PWSH') or shutil.which('pwsh')


@unittest.skipUnless(PWSH, 'PowerShell executable unavailable for synthetic UIA parser fixture')
class PowerShellParserTest(unittest.TestCase):
    def test_inbox_and_thread_parser_on_synthetic_tree(self):
        code = r"""
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$tokens=$null; $errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:CS_TEST_READER,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -or
      $statement.Extent.Text.StartsWith('$datePattern = ')) { . ([scriptblock]::Create($statement.Extent.Text)) }
}
function CenterHitsRow($row) { return $true }
$nodes=[Collections.Generic.List[object]]::new()
function Node([int]$parent,[string]$type,[string]$name='', [string]$class='') {
  $index=$nodes.Count
  $nodes.Add([pscustomobject]@{Index=$index;End=$index+1;Parent=$parent;Type=$type;Name=$name;Class=$class;Off=$false;
    Rect=[pscustomobject]@{X=100;Y=400;Width=210;Height=45;IsEmpty=$false}})
  for ($i=$parent; $i -ge 0; $i=$nodes[$i].Parent) { $nodes[$i].End=$nodes.Count }
  $index
}
$page=Node -1 Group '' 'cases-inbox'
foreach ($pair in @(@('Cases requiring attention','1'),@('Response needed','1'),
  @('Reported unresolved','0'),@('Cases resolved','5'),@('Cases resolved today','0'))) {
  $card=Node $page Group
  $null=Node $card Text $pair[0]
  $null=Node $card Text $pair[1]
}
$null=Node $page Text 'Response needed'
$row=Node $page Hyperlink '' 'case-list-item link-action active'
$null=Node $row Text 'Fixture buyer'
$null=Node $row Text 'Nov 29, 2026'
$null=Node $row Text 'Fixture preview'
$null=Node $row Text 'Over SLA'
$pager=Node $page Group
$null=Node $pager Hyperlink '' 'disabled-link'
$null=Node $pager Text '1'
$null=Node $pager Hyperlink '' 'disabled-link'
$header=Node $page Group '' 'buyer-name'
$null=Node $header Text 'Fixture buyer'
$panel=Node $page Group '' 'case-panel case-context'
$null=Node $panel Text 'Order ID'
$null=Node $panel Hyperlink '000-1234567-1234567'
$history=Node $page Group '' 'case-messages'
$bodyText=' A'+[char]10+'B '
foreach ($role in @('received','sent')) {
  $message=Node $history Group '' ("message-component $role-message-component")
  $null=Node $message Text 'Nov 29, 2026 1:21 PM'
  $body=Node $message Group '' 'message-body-text'
  $null=Node $body Text $bodyText
}
$null=Node $page Button 'Write Message'
$null=Node $page Button 'Resolve Case'
$url='https://sellercentral.amazon.com/messaging/inbox?fi=responseNeeded'
$result=@{inbox=ReadInbox $nodes[$page] $url; thread=ReadThread $nodes[$page] $bodyText}
try { $null=ReadThread $nodes[$page] 'Different text'; throw 'Accepted mismatching text' }
catch { if ($_.Exception.Message -cne 'SCUIA:message_text') { throw } }
try { $null=ReadInbox $nodes[$page] ($url -replace 'responseNeeded','other'); throw 'Accepted other filter' }
catch { if ($_.Exception.Message -cne 'SCUIA:unexpected_filter') { throw } }
ConvertTo-Json -InputObject $result -Depth 9 -Compress
"""
        command = base64.b64encode(code.encode('utf-16le')).decode()
        process = subprocess.run([PWSH, '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
                                 env={**os.environ, 'CS_TEST_READER': str(Path(__file__).with_name('uia')/'sc_reader.ps1')},
                                 capture_output=True, text=True, timeout=20)
        self.assertEqual(process.returncode, 0, process.stderr)
        result = json.loads(process.stdout)
        for mode in ('inbox', 'thread'):
            uia.validate(dict(id='test', mode=mode, data=result[mode]), 'test', mode)
        self.assertEqual(result['inbox']['counters'], INBOX['counters'])
        self.assertEqual(result['inbox']['pagination'], INBOX['pagination'])
        self.assertTrue(result['inbox']['rows'][0]['overSla'])
        self.assertEqual(result['thread']['messages'], THREAD['messages']+[dict(THREAD['messages'][0], author='seller')])
        self.assertEqual(result['thread']['controls'], THREAD['controls'])
