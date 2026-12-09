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
             patch.object(worker, 'winrm_session', return_value=fake):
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


class ReaderPageLookupTest(unittest.TestCase):
    """Live 2026-11-29: Chrome 157's Chrome_RenderWidgetHostHWND pane is not a control element,
    so a default (control-view) search for it returned 0 hosts and every read refused
    'seller_document'. The page must be found among the window's documents in the raw view."""
    SOURCE = (Path(__file__).with_name('uia')/'sc_reader.ps1').read_text()

    def test_page_documents_are_searched_in_the_raw_view_of_the_bound_window(self):
        self.assertIn('$cache.TreeFilter = [System.Windows.Automation.Automation]::RawViewCondition', self.SOURCE)
        self.assertRegex(self.SOURCE, r"\$cacheContext = \$cache\.Activate\(\)\s+"
                                      r"try \{ \$docs = @\(\$target\.FindAll\(\$scope::Descendants, \$document\)\) \}")
        self.assertIn('$documentElement = SelectPage $docs', self.SOURCE)

    def test_no_control_view_renderer_host_search(self):
        self.assertNotIn("ClassNameProperty, 'Chrome_RenderWidgetHostHWND'", self.SOURCE, 'control-view host search')
        self.assertNotIn('FromHandle', self.SOURCE, 'host-handle lookup')

    def test_account_is_read_from_the_header_switcher_not_from_labels_outside_the_page(self):
        self.assertIn("HasClass $_ 'dropdown-account-switcher-header'", self.SOURCE)
        self.assertIn('AccountIdentity $nodes[0]', self.SOURCE)
        self.assertNotIn('$branding', self.SOURCE)

    def test_reader_uses_no_state_changing_pattern(self):
        for forbidden in ('InvokePattern', 'SetValue', 'TogglePattern', 'ExpandCollapsePattern',
                          'SetFocus', 'SelectionItemPattern', 'ScrollPattern', 'LegacyIAccessible'):
            self.assertNotIn(forbidden, self.SOURCE)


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
# Metric cards as measured live on 2026-11-29: title + body number, footer label/separator/number pairs.
foreach ($card in @(@('Cases requiring attention','1','Response needed','1','Reported unresolved','0'),
                    @('Cases resolved','5','Cases resolved today','0'))) {
  $kpi=Node $page Group '' 'kpi-card'
  $title=Node $kpi Group '' 'kpi-card-title'; $null=Node $title Text $card[0]
  $body=Node $kpi Group '' 'kpi-card-body'; $null=Node $body Text $card[1]
  $footer=Node $kpi Group '' 'kpi-card-footer'
  for ($k=2; $k -lt $card.Count; $k+=2) {
    $null=Node $footer Text $card[$k]; $null=Node $footer Text '|'; $null=Node $footer Text $card[$k+1]
  }
}
$folders=Node $page List '' 'case-folder-list'
$null=Node $folders Text 'Response Needed'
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
$history=Node $page Group '' 'case-message-view-messages'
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
# A reflowed body must be proved by its own text range. Apart from display
# whitespace and discretionary hyphens, every letter, number and sign must match.
$splitBody=Node $page Group '' 'message-body-text'
$nodes[$splitBody] | Add-Member NoteProperty Element 'correct-body'
$null=Node $splitBody Text 'Order 123.45'
$null=Node $splitBody Text 'was delivered.'
$pattern=[pscustomobject]@{Value=('Order 123.45'+[char]13+[char]10+'was deli'+[char]0x00ad+'vered.')}
$pattern | Add-Member ScriptMethod RangeFromChild {
  param($element)
  if ($element -cne 'correct-body') { throw 'wrong body' }
  $this
}
$pattern | Add-Member ScriptMethod GetText { param($limit) $this.Value }
if ((ReadBodyText $nodes[$splitBody] 'Another panel' $pattern) -cne 'Order 123.45 was delivered.') {
  throw 'Scoped text range failed to prove line wrapped body'
}
$pattern.Value="Order 123.45 was deli-`r`nvered."
if ((ReadBodyText $nodes[$splitBody] 'Another panel' $pattern) -cne 'Order 123.45 was delivered.') {
  throw 'Discretionary hyphen at a physical line break'
}
# Multi-paragraph body with both wrapped hyphens across leaves and inline punctuation splits.
$multiBody=Node $page Group '' 'message-body-text'
$nodes[$multiBody] | Add-Member NoteProperty Element 'multi-body'
$null=Node $multiBody Text 'Hello,'
$null=Node $multiBody Text 'Could you check whether they re-'
$null=Node $multiBody Text 'ceived order'
$null=Node $multiBody Text '112-5583569-4745840'
$null=Node $multiBody Text '?'
$multiPattern=[pscustomobject]@{Value="Hello,`r`nCould you check whether they re-`r`nceived order 112-5583569-4745840?"}
$multiPattern | Add-Member ScriptMethod RangeFromChild {
  param($element)
  if ($element -cne 'multi-body') { throw 'wrong body' }
  $this
}
$multiPattern | Add-Member ScriptMethod GetText { param($limit) $this.Value }
if ((ReadBodyText $nodes[$multiBody] 'Another panel' $multiPattern) -cne "Hello,`r`nCould you check whether they received order 112-5583569-4745840?") {
  throw 'Mixed paragraph + wrapped hyphen + inline punctuation failed'
}
foreach ($wrong in @('Order 123.54 was delivered.', 'Order 123.45 was not delivered.', 'Order 123.45 was deli-vered.', '')) {
  $pattern.Value=$wrong
  try { $null=ReadBodyText $nodes[$splitBody] 'Order 123.45 was delivered.' $pattern; throw 'Accepted different scoped body' }
  catch { if ($_.Exception.Message -cne 'SCUIA:message_text') { throw } }
}
try { $null=ReadInbox $nodes[$page] ($url -replace 'responseNeeded','other'); throw 'Accepted other filter' }
catch { if ($_.Exception.Message -cne 'SCUIA:unexpected_filter') { throw } }
# Amazon puts the selected case ahead of the filter on load and after a row click.
foreach ($u in @($url, 'sellercentral.amazon.com/messaging/inbox?cc=24b68df4-45f8-422e&fi=responseNeeded',
                 'sellercentral.amazon.com/messaging/inbox?cc=1&fi=responseNeeded#top')) {
  if (-not (InboxFilter $u)) { throw ('Refused ' + $u) }
}
foreach ($u in @('sellercentral.amazon.com/messaging/inbox?cc=1&fi=all',
                 'sellercentral.amazon.com/messaging/inbox?fi=responseNeeded&fi=all',
                 'sellercentral.amazon.com/messaging/inbox?fi=responseNeededX',
                 'sellercentral.amazon.com/messaging/inbox',
                 'sellercentral.amazon.com.example/messaging/inbox?fi=responseNeeded')) {
  if (InboxFilter $u) { throw ('Accepted ' + $u) }
}
$inboxOnCase=ReadInbox $nodes[$page] 'sellercentral.amazon.com/messaging/inbox?cc=1&fi=responseNeeded'
# The empty inbox has an explicit message. A nonzero counter, a hidden
# message, or a buyer quoting that text must not close the queue.
$nodes.Clear()
$page=Node -1 Group '' 'cases-inbox'
$card=Node $page Group '' 'kpi-card'
foreach ($label in @('Cases requiring attention','Response needed','Reported unresolved','Cases resolved','Cases resolved today')) {
  $null=Node $card Text $label
  $v=Node $card Text '0'
  if ($label -ceq 'Response needed') { $pending=$v }
  if ($label -ceq 'Cases resolved today') { $today=$v }
}
$nodes[$today].Name='+3'
$null=Node $page Hyperlink '' 'disabled-link'
$null=Node $page Text '1'
$null=Node $page Hyperlink '' 'disabled-link'
$panel=Node $page Group '' 'case-panel case-message-panel'
$container=Node $panel Group '' 'no-messages-container'
$caption=Node $container Group
$marker=Node $caption Text 'No messages require a response.'
$zero=ReadInbox $nodes[$page] $url
if ($zero.rows.Count -ne 0 -or $zero.counters.responseNeeded -ne 0 -or $zero.counters.resolvedToday -ne 3) { throw 'Expected verified empty inbox with +3 resolvedToday' }
$nodes[$today].Name='-1'
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted negative resolvedToday' }
catch { if ($_.Exception.Message -cne 'SCUIA:counters') { throw } }
$nodes[$today].Name='0'
$inline=Node $marker Text 'No messages require a response.'
$zero=ReadInbox $nodes[$page] $url
if ($zero.rows.Count -ne 0 -or $zero.counters.responseNeeded -ne 0) { throw 'Rejected nested copy of one label' }
$nodes[$inline].Parent=$caption
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted two separate labels' }
catch { if ($_.Exception.Message -cne 'SCUIA:empty_unproven') { throw } }
$nodes[$inline].Parent=$marker; $nodes[$container].Class='unrelated'
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted nested text outside the Amazon empty state' }
catch { if ($_.Exception.Message -cne 'SCUIA:empty_unproven') { throw } }
$nodes[$container].Class='no-messages-container'
$nodes[$panel].Class='case-panel'
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted empty-state copy in another panel' }
catch { if ($_.Exception.Message -cne 'SCUIA:empty_unproven') { throw } }
$nodes[$panel].Class='case-panel case-message-panel'
$nodes[$pending].Name='1'
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted nonzero counter' }
catch { if ($_.Exception.Message -cne 'SCUIA:empty_unproven') { throw } }
$nodes[$pending].Name='0'; $nodes[$marker].Off=$true; $nodes[$inline].Off=$true
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted offscreen empty state' }
catch { if ($_.Exception.Message -cne 'SCUIA:empty_unproven') { throw } }
$body=Node $page Group '' 'message-body-text'
$null=Node $body Text 'No messages require a response.'
try { $null=ReadInbox $nodes[$page] $url; throw 'Accepted buyer text as an empty inbox' }
catch { if ($_.Exception.Message -cne 'SCUIA:empty_unproven') { throw } }
# Page lookup over the window's documents: Chrome shell documents are skipped, one page is required.
function FakeEl([string]$type, [string]$class, $kids=@()) {
  [pscustomobject]@{ CachedChildren=@($kids); Cached=[pscustomobject]@{
    ControlType=[pscustomobject]@{ProgrammaticName='ControlType.'+$type}; Name=''; ClassName=$class
    IsOffscreen=$false; BoundingRectangle=$null } }
}
$shell=FakeEl Document WebView @(FakeEl Pane NativeViewHost)
$pageDoc=FakeEl Document '' @(FakeEl Group 'bsm-inbox-styles cases-inbox' @(FakeEl Text ''))
$selected=SelectPage @($shell, $pageDoc, (FakeEl Document NewTabFooterWebView))
if ($null -eq $selected -or $selected.CachedChildren[0].Cached.ClassName -cne 'bsm-inbox-styles cases-inbox') { throw 'Page not selected' }
if ($null -ne (SelectPage @($shell))) { throw 'Shell accepted as page' }
try { $null=SelectPage @($pageDoc, $pageDoc); throw 'Accepted two pages' }
catch { if ($_.Exception.Message -cne 'SCUIA:page_layout') { throw } }
# Account identity comes from the header's account switcher; the thread's buyer country does not count.
$nodes.Clear()
$root=Node -1 Document
$inboxGroup=Node $root Group '' 'bsm-inbox-styles cases-inbox'
$nav=Node $inboxGroup Group '' 'dropdown-account-switcher account-switcher-root'
$switch=Node $nav Button 'Salutem Solutions United States' 'dropdown-account-switcher-header'
$store=Node $switch Text 'Salutem Solutions'
$null=Node $switch Text 'United States'
$lop=Node $inboxGroup Group '' 'buyer-lop-text'
$null=Node $lop Text 'United States'
AccountIdentity $nodes[$root]
$nodes[$store].Name='Other Store'
try { AccountIdentity $nodes[$root]; throw 'Accepted another account' }
catch { if ($_.Exception.Message -cne 'SCUIA:account_identity') { throw } }
$nodes[$store].Name='Salutem Solutions'
$nodes[$switch].Class='dropdown-account-switcher-header-x'
try { AccountIdentity $nodes[$root]; throw 'Accepted missing switcher' }
catch { if ($_.Exception.Message -cne 'SCUIA:account_identity') { throw } }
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


CASE_UUID = '24b68df4-45f8-422e-9c1a-0123456789ab'


class OrderlessEnvelopeTest(unittest.TestCase):
    """Pre-sale questions have no order. Only the sender's reply/composer reads may report one,
    and only bound to a canonical lowercase UUID case key."""

    def reply_data(self, order=None, case='cc=' + CASE_UUID):
        data = dict(THREAD, order=order, tabKey='0,1', documentKey='0,4', foreground=True,
                    reply=dict(caseKey=case, processing=False, write=None, field=None, send=None, value=None,
                               wheelPoint=None, scope=None, close=None, scrolled=False))
        return copy.deepcopy(data)

    def test_orderless_reply_requires_canonical_uuid_case_key(self):
        uia.validate(dict(id='r', mode='reply', data=self.reply_data()), 'r', 'reply')
        uia.validate(dict(id='r', mode='reply', data=self.reply_data(ORDER, 'cc=fixture')), 'r', 'reply')
        for case in ('cc=' + CASE_UUID.upper(), 'cc=fixture', 'cc=' + CASE_UUID.replace('-', ''),
                     'cc=' + CASE_UUID + 'a', 'cc={' + CASE_UUID + '}'):
            with self.subTest(case=case), self.assertRaisesRegex(ValueError, 'UIA result invalid: reply'):
                uia.validate(dict(id='r', mode='reply', data=self.reply_data(None, case)), 'r', 'reply')

    def test_collector_thread_read_keeps_the_strict_order_proof(self):
        for order in (None, '', 'none'):
            with self.subTest(order=order), self.assertRaisesRegex(ValueError, 'thread identity'):
                uia.validate(dict(id='t', mode='thread', data=dict(THREAD, order=order)), 't', 'thread')

    def test_orderless_scroll_scope_requires_the_uuid_case_key(self):
        scope = dict(buyer='Fixture buyer', order=None, tabKey='0,1', documentKey='0,4',
                     caseKey='cc=fixture', control='write')
        for change in (dict(), dict(order=''), dict(caseKey='cc=' + CASE_UUID.upper())):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'scroll scope'):
                uia.read('reply', guard=lambda session: None, scroll=dict(scope, **change))
        # A canonical case key passes the scope check and reaches the guarded transport.
        with tempfile.TemporaryDirectory() as folder, patch.object(worker, 'STATE', Path(folder)), \
                patch.object(worker, 'winrm_session', side_effect=RuntimeError('transport reached')):
            with self.assertRaisesRegex(RuntimeError, 'transport reached'):
                uia.read('reply', guard=lambda session: None, scroll=dict(scope, caseKey='cc=' + CASE_UUID))


@unittest.skipUnless(PWSH, 'PowerShell executable unavailable for synthetic UIA parser fixture')
class PowerShellOrderlessTest(unittest.TestCase):
    def test_orderless_thread_identity_on_synthetic_tree(self):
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
function VisiblePoint($node) { return $null }
function DescribeControl($node) { return @{ name = $node.Name } }
$scrollTargets=@{}
$match=@{ url='https://sellercentral.amazon.com/messaging/inbox?cc=24b68df4-45f8-422e-9c1a-0123456789ab&fi=responseNeeded' }
$nodes=[Collections.Generic.List[object]]::new()
function Node([int]$parent,[string]$type,[string]$name='', [string]$class='') {
  $index=$nodes.Count
  $nodes.Add([pscustomobject]@{Index=$index;End=$index+1;Parent=$parent;Type=$type;Name=$name;Class=$class;Off=$false;
    Rect=[pscustomobject]@{X=100;Y=400;Width=210;Height=45;IsEmpty=$false}})
  for ($i=$parent; $i -ge 0; $i=$nodes[$i].Parent) { $nodes[$i].End=$nodes.Count }
  $index
}
$text='Is shipping free for 111-1111111-1111111 sized packs?'
function Tree([string]$variant) {
  $nodes.Clear()
  $page=Node -1 Group '' 'cases-inbox'
  $rowParent=$page
  if ($variant -cin @('listSummary','unknownNumber','wrongGroup','strayInList')) {
    $outer=Node $page Group '' 'case-panel case-list-view false'
    $summary='Other case (Order: 999-9999999-9999999)'
    if ($variant -ceq 'unknownNumber') { $summary += ' 888-8888888-8888888' }
    $class=if ($variant -ceq 'wrongGroup') { 'other-group' } else { 'case-list-items' }
    $rowParent=Node $outer Group $summary $class
  }
  $row=Node $rowParent Hyperlink '' 'case-list-item link-action active'
  $null=Node $row Text 'Fixture buyer'
  $null=Node $row Text 'Nov 29, 2026'
  $null=Node $row Text 'Preview 999-9999999-9999999'
  $null=Node $row Text 'Over SLA'
  if ($variant -ceq 'strayInList') { $null=Node $rowParent Text '888-8888888-8888888' }
  if ($variant -cin @('panel', 'stray', 'label', 'ordered', 'two')) {
    $panel=Node $page Group '' 'case-panel case-context'
    $null=Node $panel Text 'Buyer details'
    if ($variant -ceq 'stray') { $null=Node $panel Text '000-1234567-1234567' }
    if ($variant -cin @('label', 'ordered')) { $null=Node $panel Text 'Order ID' }
    if ($variant -ceq 'ordered') { $null=Node $panel Hyperlink '000-1234567-1234567' }
  }
  if ($variant -ceq 'two') { $null=Node $page Group '' 'case-context case-panel' }
  $thread=Node $page Group '' 'case-panel case-message-panel'
  $header=Node $thread Group '' 'buyer-name'
  $null=Node $header Text 'Fixture buyer'
  $history=Node $thread Group '' 'case-message-view-messages'
  $message=Node $history Group '' 'message-component received-message-component'
  $null=Node $message Text 'Nov 29, 2026 1:21 PM'
  $body=Node $message Group '' 'message-body-text'
  $null=Node $body Text $text
  $null=Node $thread Button 'Write Message'
  $nodes[$page]
}
function Refusal([string]$variant, [string]$mode) {
  try { $null=ReadThread (Tree $variant) $text $mode; return 'accepted' }
  catch { if ($_.Exception.Message -cmatch '\ASCUIA:([a-z_]+)\z') { return $Matches[1] }; throw }
}
$result=[ordered]@{
  none=ReadThread (Tree 'none') $text 'reply'
  panel=ReadThread (Tree 'panel') $text 'reply'
  listSummary=ReadThread (Tree 'listSummary') $text 'reply'
  ordered=ReadThread (Tree 'ordered') $text 'reply'
  refusals=[ordered]@{
    stray=Refusal 'stray' 'reply'; label=Refusal 'label' 'reply'; two=Refusal 'two' 'reply'
    threadNone=Refusal 'none' 'thread'; threadPanel=Refusal 'panel' 'thread'
    unknownNumber=Refusal 'unknownNumber' 'reply'; wrongGroup=Refusal 'wrongGroup' 'reply'
    strayInList=Refusal 'strayInList' 'reply'
  }
}
ConvertTo-Json -InputObject $result -Depth 9 -Compress
"""
        command = base64.b64encode(code.encode('utf-16le')).decode()
        process = subprocess.run([PWSH, '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
                                 env={**os.environ, 'CS_TEST_READER': str(Path(__file__).with_name('uia')/'sc_reader.ps1')},
                                 capture_output=True, text=True, timeout=30)
        self.assertEqual(process.returncode, 0, process.stderr)
        result = json.loads(process.stdout)
        for name in ('none', 'panel', 'listSummary'):
            self.assertIsNone(result[name]['order'])
            self.assertEqual(result[name]['reply']['caseKey'], 'cc=' + CASE_UUID)
            self.assertEqual(result[name]['reply']['write'], {'name': 'Write Message'})
        self.assertEqual(result['ordered']['order'], ORDER)
        self.assertEqual(result['refusals'], dict(stray='order_label', label='order_id', two='order_panel',
                                                  threadNone='order_panel', threadPanel='order_label',
                                                  unknownNumber='order_label', wrongGroup='order_label',
                                                  strayInList='order_label'))


class RunInboxEnvelopeTest(unittest.TestCase):
    SOURCE = (Path(__file__).with_name('uia') / 'sc_reader.ps1').read_text()

    def control(self, kind, name, cls):
        return dict(type=kind, name=name, enabled=True, focused=False, hitTrace=[], patterns=[],
                    rect=dict(x=62, y=588, width=318, height=24, offscreen=False, centerHitsRow=True),
                    **{'class': cls})

    def test_ready_and_editable_run_envelopes_validate_strictly(self):
        ready = dict(ready=True, open=self.control('Button', 'OK', 'Button'), edit=None)
        self.assertEqual(uia.validate(dict(id='r', mode='run-inbox', data=ready), 'r', 'run-inbox'), ready)
        stale = dict(ready=False, open=None, edit=self.control('Edit', 'Open:', 'Edit'))
        self.assertEqual(uia.validate(dict(id='r', mode='run-inbox', data=stale), 'r', 'run-inbox'), stale)

        invalid = [
            dict(ready=True, open=self.control('Button', 'OK', 'Button')),
            dict(ready=True, open=self.control('Button', 'OK', 'Button'), edit=self.control('Edit', 'Open:', 'Edit')),
            dict(ready=True, open=dict(self.control('Button', 'OK', 'Button'), enabled=False), edit=None),
            dict(ready=True, open=dict(self.control('Button', 'OK', 'Button'),
                                       rect=dict(x=62, y=588, width=80, height=24, offscreen=False, centerHitsRow=False)),
                 edit=None),
            dict(ready=False, open=self.control('Button', 'OK', 'Button'), edit=self.control('Edit', 'Open:', 'Edit')),
            dict(ready=False, open=None, edit=None),
            dict(ready=False, open=None, edit=dict(self.control('Edit', 'Open:', 'ComboBox'))),
            dict(ready=False, open=None, edit=dict(self.control('Edit', 'Other', 'Edit'))),
            dict(ready=False, open=None, edit=dict(self.control('Edit', 'Open:', 'Edit'), enabled=False)),
            dict(ready=False, open=None,
                 edit=dict(self.control('Edit', 'Open:', 'Edit'),
                           rect=dict(x=62, y=588, width=318, height=24, offscreen=False, centerHitsRow=False))),
        ]
        for data in invalid:
            with self.subTest(data=data), self.assertRaisesRegex(ValueError, 'UIA result invalid'):
                uia.validate(dict(id='r', mode='run-inbox', data=data), 'r', 'run-inbox')

    def test_run_refusal_codes_are_accepted(self):
        for code in ('run_window', 'run_focus', 'run_edit', 'run_button'):
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, f'UIA refused: {code}'):
                uia.validate(dict(id='r', mode='run-inbox', error=code), 'r', 'run-inbox')

    def test_reader_script_pins_exact_command_and_native_hit_tests_unique_edit_and_ok(self):
        import cs_reply_uia as sender
        self.assertIn(f"$expected = '{sender.RUN_INBOX_COMMAND}'", self.SOURCE)
        self.assertIn('WindowFromPoint(center) != control', self.SOURCE)
        self.assertIn('UniqueEdit($hwnd, [ref]$editCount)', self.SOURCE)
        self.assertIn('if ([SSCC.Native]::GetForegroundWindow() -ne $hwnd) { Refuse \'run_window\' }', self.SOURCE)


@unittest.skipUnless(PWSH, 'PowerShell executable unavailable for synthetic UIA parser fixture')
class PowerShellRunInboxTest(unittest.TestCase):
    def test_evaluate_run_surface_for_saved_stale_and_ambiguous_dialogs(self):
        code = r"""
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$tokens=$null; $errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:CS_TEST_READER,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
    . ([scriptblock]::Create($statement.Extent.Text))
  }
}
$cmd='chrome --profile-directory=Default https://sellercentral.amazon.com/messaging/inbox?fi=responseNeeded'
$er=@(62, 588, 318, 24)
$or=@(126, 674, 88, 24)
function CheckRefusal($block) {
  try { & $block | Out-Null; return 'accepted' }
  catch { if ($_.Exception.Message -cmatch '\ASCUIA:([a-z_]+)\z') { return $Matches[1] }; throw }
}
$out=[ordered]@{
  ready=EvaluateRunSurface 'Run' '#32770' 'Explorer' 1 $cmd $er $or $true
  wrong=EvaluateRunSurface 'Run' '#32770' 'explorer' 1 'notepad.exe' $er $or $false
  empty=EvaluateRunSurface 'Run' '#32770' 'explorer' 1 '' $er $null $true
  refusals=[ordered]@{
    title=CheckRefusal { EvaluateRunSurface 'Open' '#32770' 'explorer' 1 $cmd $er $or }
    cls=CheckRefusal { EvaluateRunSurface 'Run' 'Chrome_WidgetWin_1' 'explorer' 1 $cmd $er $or }
    proc=CheckRefusal { EvaluateRunSurface 'Run' '#32770' 'chrome' 1 $cmd $er $or }
    zeroEdits=CheckRefusal { EvaluateRunSurface 'Run' '#32770' 'explorer' 0 $cmd $er $or }
    twoEdits=CheckRefusal { EvaluateRunSurface 'Run' '#32770' 'explorer' 2 $cmd $er $or }
    nullText=CheckRefusal { EvaluateRunSurface 'Run' '#32770' 'explorer' 1 $null $er $or }
    coveredEdit=CheckRefusal { EvaluateRunSurface 'Run' '#32770' 'explorer' 1 'stale' $null $or }
    coveredOk=CheckRefusal { EvaluateRunSurface 'Run' '#32770' 'explorer' 1 $cmd $er $null }
  }
}
ConvertTo-Json -InputObject $out -Depth 9 -Compress
"""
        command = base64.b64encode(code.encode('utf-16le')).decode()
        process = subprocess.run([PWSH, '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
                                 env={**os.environ, 'CS_TEST_READER': str(Path(__file__).with_name('uia') / 'sc_reader.ps1')},
                                 capture_output=True, text=True, timeout=20)
        self.assertEqual(process.returncode, 0, process.stderr)
        result = json.loads(process.stdout)
        uia.validate(dict(id='r', mode='run-inbox', data=result['ready']), 'r', 'run-inbox')
        uia.validate(dict(id='r', mode='run-inbox', data=result['wrong']), 'r', 'run-inbox')
        uia.validate(dict(id='r', mode='run-inbox', data=result['empty']), 'r', 'run-inbox')
        self.assertTrue(result['ready']['ready'])
        self.assertFalse(result['wrong']['ready'])
        self.assertFalse(result['empty']['ready'])
        self.assertEqual(result['refusals'], dict(
            title='run_window', cls='run_window', proc='run_window',
            zeroEdits='run_edit', twoEdits='run_edit', nullText='run_edit',
            coveredEdit='run_edit', coveredOk='run_button'))
