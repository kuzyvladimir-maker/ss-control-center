import copy
import json
import sys
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import cs_reply_uia as sender
import cs_reply_uia_runner as runner
import cs_uia_reader as reader

ORDER = '000-1234567-1234567'
BODY = 'Approved response.\nSecond line.'
TASK = dict(id='sample-task', kind='SEND', storeIndex=1, amazonOrderId=ORDER,
            payload=dict(buyerName='Fixture buyer', body=BODY, answers=dict(text='Fixture incoming')), bodySha256=sender.sha(BODY),
            deadline='2090-12-31T23:59:59Z', approvedAt='2090-12-31T12:00:00Z')
BUYER = dict(author='buyer', time='1:00 PM', text='Fixture incoming')
SELLER = dict(author='seller', time='1:01 PM', text=BODY)
RECT = dict(x=100, y=100, width=100, height=40, offscreen=False, centerHitsRow=True)
PERMIT = dict(permit='fixture-permit', issuedAt='2000-01-01T00:00:00Z',
              expiresAt='2000-01-01T00:00:30Z', ttlSeconds=30)


def element(name, kind='Button'):
    is_edit = kind == 'Edit'
    return dict(type=kind, name=name, enabled=True, focused=False, rect=RECT, hitTrace=[],
                **{'class': 'editor-textarea fake-kat-textarea' if is_edit else 'fixture',
                   'patterns': ['ValuePatternIdentifiers.Pattern'] if is_edit else []})


class AbruptCrash(BaseException):
    pass


class FakeDesktop:
    cleanup_errors = ()
    tab_closed = True

    def __init__(self):
        self.events = []
        self.buyer = TASK['payload']['buyerName']
        self.order = ORDER
        self.case = 'cc=case-fixture'
        self.inbox_buyer = self.buyer
        self.messages = [BUYER]
        self.open_value = ''
        self.value = ''
        self.focus = False
        self.processing = False
        self.send_enabled = True
        self.send_covered = False
        self.sent = None
        self.document = '0,4'
        self.corrupt_paste = False
        self.crash_on_send = False
        self.reloaded = False
        self.keep_document = False
        self.answered = False
        self.stays_listed = False
        self.write_offscreen = False
        self.scroll_supported = True
        self.on_scroll = lambda: None
        self.close_control = None
        self.fail_clear = False
        self.elapsed = 0

    def start(self):
        self.events.append('start')

    def open(self, *, no_typing=False):
        self.events.append('open_without_typing' if no_typing else 'open')
        return self.read('reply-inbox')

    def foreground(self, mode, snap=None):
        return snap if snap is not None else self.read(mode)

    def read(self, mode):
        self.events.append('read:' + mode)
        common = dict(tabKey='0,1', documentKey=self.document, foreground=True)
        if mode == 'tab':
            return common
        if mode == 'reply-inbox':
            row = dict(buyer=self.inbox_buyer, active=False, date='Nov 29, 2026', preview='fixture',
                       overSla=False, unread=False, rect=RECT)
            # An answered thread is gone from "Response needed" once the page is loaded again.
            gone = self.reloaded and self.answered and not self.stays_listed
            return dict(**common, counters=dict(responseNeeded=0 if gone else 1), rows=[] if gone else [row],
                        pagination=dict(page=1, hasPrevious=False, hasNext=False))
        reply = dict(caseKey=self.case, processing=self.processing, write=None, field=None, send=None,
                     value=None, wheelPoint={'x': 100, 'y': 300}, scope=None, close=None, scrolled=False)
        if mode == 'composer':
            reply.update(field=dict(element('Reply', 'Edit'), focused=self.focus), value=self.value,
                         send=dict(element('Send'), enabled=self.send_enabled), close=self.close_control,
                         scope={'type': 'Group', 'class': 'case-panel case-message-panel', 'historyClass': 'case-messages',
                                'composerClass': 'case-message-view-composer', 'editorClass': 'editor',
                                'sendWrapperClass': 'send-message-button', 'dismissWrapperClass': ''})
            if self.send_covered:
                reply['send']['rect'] = dict(RECT, centerHitsRow=False)
        else:
            reply['write'] = element('Write Message')
            if self.write_offscreen:
                reply['write']['rect'] = dict(RECT, offscreen=True, centerHitsRow=False)
        return dict(**common, buyer=self.buyer, order=self.order, messages=list(self.messages),
                    controls=dict(writeMessage=True, templates=False, resolve=False), reply=reply)

    def click(self, control, *, final_check=None):
        sender.point(control)
        if final_check:
            self.events.append('guard')
            final_check()
        if control.get('name') == 'Send' and self.crash_on_send:
            raise AbruptCrash
        name = control.get('name', 'inbox_row')
        self.events.append(name)
        if name == 'Send' and self.sent:
            # The reply shows in the open thread right away.
            self.messages.append(self.sent)
            self.answered = self.sent.get('author') == 'seller'
        if name == 'Write Message':
            self.value = self.open_value
        if name == 'Reply':
            self.focus = not getattr(self, 'focus_lost_for_good', False)

    def zoom_out(self):
        self.events.append('zoom_out')
        self.write_offscreen = False
        return True

    def scroll_item(self, mode, snap, name):
        self.events.append('scroll-item:' + name)
        if self.scroll_supported:
            self.write_offscreen = False
        self.on_scroll()
        return self.scroll_supported

    def wheel(self, coordinates):
        self.events.append(('wheel', coordinates))
        self.write_offscreen = False
        self.on_scroll()

    def prepare_paste(self, body):
        failures = getattr(self, 'clipboard_failures', [])
        if failures:
            raise failures.pop(0)
        self.clipboard = body

    def paste(self):
        self.events.append('paste')
        stale = getattr(self, 'stale_pastes', 0)
        if stale:
            self.stale_pastes = stale - 1
            self.value = 'Hello Seller Support,\r\n\r\nWe dispute the carrier'
            return
        self.value = 'mismatch' if self.corrupt_paste else self.clipboard.replace('\n', '\r\n')

    def restart_clipboard_helper(self):
        self.events.append('clipboard_restart')
        if getattr(self, 'restart_fails', False):
            raise sender.Refused('clipboard_helper_restart_failed')
        if getattr(self, 'restart_heals', True):
            self.stale_pastes = 0

    def type_text(self, body, before):
        # Like the real one: the caller looks at the field before every keyboard step.
        typed = ''
        pieces = []
        for index, line in enumerate(body.replace('\r\n', '\n').split('\n')):
            pieces += (['\n'] if index else []) + ([line] if line else [])
        for piece in pieces:
            before(typed)
            if 'type' not in self.events:
                self.events.append('type')
            self.events.append('type_step')
            typed += piece
            if not getattr(self, 'keys_go_elsewhere', False):
                self.value = typed.replace('\n', '\r\n')
        if getattr(self, 'corrupt_type', False):
            self.value = 'mismatch'

    def clear(self):
        self.events.append('clear')
        if not self.fail_clear:
            self.value = ''
        if getattr(self, 'clear_drops_focus', False):
            self.focus = False
            self.focus_lost_for_good = True

    def reload(self):
        self.events.append('reload')
        self.reloaded = True
        if not self.keep_document:
            self.document = '0,5'

    def close(self):
        self.events.append('close')


class ReplyTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'state.json'
        self.state = dict(claimToken='fixture-token')
        self.desktop = FakeDesktop()
        self.permit = Mock(side_effect=self.issue_permit)
        self.switch = Mock(return_value='live')
        patcher = patch.object(sender.time, 'sleep')
        patcher.start()
        self.addCleanup(patcher.stop)

    def issue_permit(self, **kwargs):
        self.desktop.events.append('permit')
        return PERMIT

    def execute(self, mode='live', task=TASK):
        if mode == 'dry-run':
            self.switch.return_value = mode
        return sender.Reply(task, self.desktop, self.path, self.state, mode, self.permit, self.switch).run()

    def assert_stopped(self, code, outcome='NOT_ATTEMPTED'):
        result = self.execute()
        self.assertEqual((result['outcome'], result['error']), (outcome, code))
        self.assertNotIn('Send', self.desktop.events)
        self.assertEqual(self.desktop.events[-1], 'close')
        return result

    def test_exact_order_identity(self):
        self.desktop.order = '111-1234567-1234567'
        self.assert_stopped('thread_identity_mismatch')
        self.assertNotIn('Write Message', self.desktop.events)

    def test_exact_buyer_identity(self):
        self.desktop.buyer += ' extra'
        self.assert_stopped('thread_identity_mismatch')

    def test_reflow_requires_the_selected_buyer_and_a_complete_reread(self):
        reply = sender.Reply(TASK, self.desktop, self.path, self.state, 'live', self.permit, self.switch)
        inbox = self.desktop.read('reply-inbox')
        inbox['rows'][0]['active'] = True
        matched = self.desktop.read('reply')
        refused = ValueError('UIA refused: message_text')
        with patch.object(reply, 'scoped', side_effect=[refused, matched]), \
                patch.object(self.desktop, 'foreground', return_value=inbox):
            self.assertIs(reply.first_thread(), matched)
        self.assertEqual(self.desktop.events.count('zoom_out'), 1)
        inbox['rows'][0]['buyer'] = 'Different buyer'
        with patch.object(reply, 'scoped', side_effect=refused), \
                patch.object(self.desktop, 'foreground', return_value=inbox):
            with self.assertRaisesRegex(ValueError, 'thread_identity_mismatch'):
                reply.first_thread()
        self.assertEqual(self.desktop.events.count('zoom_out'), 1)

    def test_open_editor_is_verified_before_use_without_clicking_write(self):
        original_read = self.desktop.read

        def already_open(mode):
            snap = original_read(mode)
            if mode == 'reply':
                snap['reply']['write'] = None
            return snap

        with patch.object(self.desktop, 'read', side_effect=already_open):
            self.desktop.value = 'Existing draft'
            self.assert_stopped('composer_not_empty')
        self.assertNotIn('Write Message', self.desktop.events)
        self.assertNotIn('paste', self.desktop.events)

    def test_body_already_present_in_buyer_message(self):
        self.desktop.messages = [dict(BUYER, text='quoted ' + BODY), BUYER]
        self.assert_stopped('approved_body_already_present')

    def test_seller_last(self):
        self.desktop.messages.append(dict(SELLER, text='Different reply'))
        self.assert_stopped('seller_already_last')

    def test_processing_response_stops(self):
        self.desktop.processing = True
        self.assert_stopped('response_processing')

    def test_field_not_empty_preserves_existing_draft(self):
        self.desktop.open_value = 'Existing draft'
        self.assert_stopped('composer_not_empty')
        self.assertNotIn('paste', self.desktop.events)
        self.assertNotIn('clear', self.desktop.events)

    def test_missing_field_focus_never_pastes(self):
        original = self.desktop.click

        def lose_focus(control, **kwargs):
            original(control, **kwargs)
            self.desktop.focus = False

        self.desktop.click = lose_focus
        self.assert_stopped('paste_focus_unproven')
        self.assertNotIn('paste', self.desktop.events)

    def test_dry_run_clears_and_proves_empty_and_never_requests_permit(self):
        result = self.execute('dry-run')
        self.assertEqual(result['error'], 'dry_run_completed')
        self.assertTrue(result['result']['readbackMatched'])
        self.assertTrue(result['result']['fieldEmpty'])
        self.assertFalse(json.loads(self.path.read_text())['draftPossible'])
        self.assertNotIn('Send', self.desktop.events)
        self.permit.assert_not_called()

    def test_scroll_item_rechecks_control_before_clicking(self):
        self.desktop.write_offscreen = True
        result = self.execute('dry-run')
        self.assertEqual(result['error'], 'dry_run_completed')
        at = self.desktop.events.index('scroll-item:write')
        self.assertEqual(self.desktop.events[at:at + 3], ['scroll-item:write', 'read:reply', 'Write Message'])
        adjustment, = result['result']['fit']['write']
        self.assertEqual(adjustment['method'], 'ScrollItemPattern')
        self.assertTrue(adjustment['before']['offscreen'])
        self.assertTrue(adjustment['after']['centerHitsRow'])

    def test_wheel_rechecks_write_and_uses_hit_tested_thread_point(self):
        self.desktop.write_offscreen = True
        self.desktop.scroll_supported = False
        result = self.execute('dry-run')
        self.assertEqual(result['error'], 'dry_run_completed')
        at = self.desktop.events.index(('wheel', (100, 300)))
        self.assertEqual(self.desktop.events[at:at + 3], [('wheel', (100, 300)), 'read:reply', 'Write Message'])
        self.assertEqual(result['result']['fit']['write'][-1]['method'], 'mouse wheel')

    def test_both_scroll_paths_reverify_order(self):
        for via_pattern in (True, False):
            with self.subTest(via_pattern=via_pattern):
                self.desktop = FakeDesktop()
                self.desktop.write_offscreen = True
                self.desktop.scroll_supported = via_pattern

                def wrong_order():
                    if via_pattern or ('wheel', (100, 300)) in self.desktop.events:
                        self.desktop.order = '111-1234567-1234567'

                self.desktop.on_scroll = wrong_order
                self.assert_stopped('thread_identity_mismatch')
                self.assertNotIn('Write Message', self.desktop.events)

    def test_past_and_missing_deadlines_do_not_block_task(self):
        sender.validate_task(dict(TASK, deadline='2000-01-01T00:00:00Z'))
        missing = {k: v for k, v in TASK.items() if k != 'deadline'}
        sender.validate_task(missing)
        self.desktop.sent = SELLER
        self.assertEqual(self.execute(task=missing)['outcome'], 'DONE')

    def test_supervised_cannot_execute_live(self):
        with self.assertRaisesRegex(sender.Refused, 'supervised_send_forbidden'):
            sender.execute(TASK, self.path, self.state, 'live', self.permit, supervised=True)

    def test_latest_buyer_message_must_match(self):
        self.desktop.messages.append(dict(BUYER, text='Fixture follow-up'))
        result = self.assert_stopped('last_buyer_message_differs')
        self.assertEqual(result['result']['phase'], 'precheck')
        self.assertNotIn('Write Message', self.desktop.events)

    def test_missing_or_blank_answers_refuse(self):
        for answers in (None, {}, {'text': '  '}):
            task = dict(TASK, payload=dict(TASK['payload'], answers=answers))
            self.assertEqual(self.execute(task=task)['error'], 'last_buyer_message_differs')
        self.assertNotIn('paste', self.desktop.events)

    def test_whitespace_and_minimum_length_for_containment(self):
        for expected, actual, match in [
            ('a  b', 'a\n b', True), ('Fixture', 'Fixture incoming', False),
            ('A sufficiently long buyer message', 'A sufficiently long buyer message plus more', True),
            ('A sufficiently long buyer message plus more', 'A sufficiently long buyer message', True),
        ]:
            with self.subTest(expected=expected, actual=actual):
                task = dict(TASK, payload=dict(TASK['payload'], answers={'text': expected}))
                reply = sender.Reply(task, self.desktop, self.path, self.state, 'live')
                snapshot = self.desktop.read('reply')
                snapshot['messages'] = [dict(BUYER, text=actual)]
                if match:
                    reply.precheck(snapshot)
                else:
                    with self.assertRaisesRegex(sender.Refused, 'last_buyer_message_differs'):
                        reply.precheck(snapshot)

    def test_readback_mismatch_clears_and_proves_empty(self):
        self.desktop.corrupt_type = True
        self.desktop.corrupt_paste = True
        result = self.assert_stopped('readback_hash_mismatch', 'FAILED')
        self.assertTrue(result['result']['fieldEmpty'])
        self.assertEqual(self.desktop.value, '')
        self.assertEqual(result['result']['phase'], 'fill')
        self.assertNotIn('sendClickedAt', result['result'])
        self.assertFalse(result['result'].get('readbackMatched', False))

    def test_cleanup_recovers_exact_readback_after_expired_paste_read(self):
        original = self.desktop.read
        def read(mode):
            if mode == 'composer' and self.desktop.events[-1] == 'paste':
                self.desktop.events.append('expired')
                raise ValueError('UIA request expired without a current result')
            return original(mode)
        with patch.object(self.desktop, 'read', side_effect=read):
            result = self.assert_stopped('UIA request expired without a current result', 'FAILED')['result']
        self.assertTrue(result['readbackMatched'] and result['fieldEmpty'] and result['tabClosed'])
        self.assertIn('paste_verified', result['timings'])
        self.permit.assert_not_called()

    def test_stale_clipboard_restarts_the_helper_and_pastes_again(self):
        # 10–18.12.2026: rdpclip.exe on the VPS hung, every paste carried another task's text.
        self.desktop.stale_pastes = 5
        result = self.execute()
        self.assertTrue(result['result']['readbackMatched'])
        self.assertIn('sendClickedAt', result['result'])
        events = self.desktop.events
        self.assertEqual((events.count('paste'), events.count('clipboard_restart'), events.count('type')), (2, 1, 0))
        # The wrong text is cleared before the helper is touched or anything is pasted again.
        self.assertLess(events.index('clear'), events.index('clipboard_restart'))
        self.assertEqual(len(result['result']['readbackDiag']), 1)
        self.assertEqual([step['method'] for step in result['result']['fillTrace']],
                         ['paste', 'paste_after_clipboard_restart'])

    def test_clipboard_still_stale_after_restart_is_typed_instead(self):
        # 16.12.2026: another task's text sat in the Windows clipboard.
        self.desktop.stale_pastes = 5
        self.desktop.restart_heals = False
        result = self.execute()
        self.assertTrue(result['result']['readbackMatched'])
        self.assertIn('sendClickedAt', result['result'])
        events = self.desktop.events
        self.assertEqual((events.count('paste'), events.count('clipboard_restart'), events.count('type')), (2, 1, 1))
        self.assertEqual(len(result['result']['readbackDiag']), 2)

    def test_failed_helper_restart_goes_straight_to_typing(self):
        self.desktop.stale_pastes = 5
        self.desktop.restart_fails = True
        result = self.execute()
        self.assertTrue(result['result']['readbackMatched'])
        events = self.desktop.events
        self.assertEqual((events.count('paste'), events.count('type')), (1, 1))
        self.assertEqual(result['result']['fillTrace'][1],
                         dict(method='paste_after_clipboard_restart', skipped='clipboard_helper_restart_failed'))

    def test_termination_during_helper_restart_is_not_swallowed(self):
        self.desktop.stale_pastes = 5
        with patch.object(self.desktop, 'restart_clipboard_helper', side_effect=sender.Refused('terminated')):
            result = self.assert_stopped('terminated', 'FAILED')['result']
        self.assertNotIn('type', self.desktop.events)
        self.assertTrue(result['fieldEmpty'])

    def test_text_the_keyboard_cannot_carry_is_never_typed(self):
        body = 'Caf\u00e9 \u2014 approved response.'
        task = dict(TASK, payload=dict(TASK['payload'], body=body), bodySha256=sender.sha(body))
        self.desktop.stale_pastes = 5
        self.desktop.restart_heals = False
        result = self.execute(task=task)
        self.assertEqual((result['outcome'], result['error']), ('FAILED', 'readback_hash_mismatch'))
        self.assertNotIn('type', self.desktop.events)
        self.assertNotIn('Send', self.desktop.events)
        self.assertTrue(result['result']['fieldEmpty'])
        self.assertEqual(result['result']['fillTrace'][-1], dict(method='type', skipped='not_typable'))

    def test_focus_lost_while_clearing_means_not_one_key_is_typed(self):
        # Review 18.12.2026: an empty field is not enough, the keys must have somewhere to go.
        self.desktop.stale_pastes = 5
        self.desktop.restart_fails = True
        self.desktop.clear_drops_focus = True
        result = self.execute()
        self.assertEqual((result['outcome'], result['error']), ('FAILED', 'clear_focus_unproven'))
        self.assertNotIn('type', self.desktop.events)
        self.assertNotIn('Send', self.desktop.events)
        self.permit.assert_not_called()

    def test_keys_that_do_not_reach_the_field_stop_after_one_piece(self):
        body = 'Hello Karl,\n\n- the outer box\nThank you'
        task = dict(TASK, payload=dict(TASK['payload'], body=body), bodySha256=sender.sha(body))
        self.desktop.stale_pastes = 5
        self.desktop.restart_fails = True
        self.desktop.keys_go_elsewhere = True
        result = self.execute(task=task)
        self.assertEqual((result['outcome'], result['error']), ('FAILED', 'type_progress_mismatch'))
        self.assertEqual(self.desktop.events.count('type_step'), 1)
        self.assertNotIn('Send', self.desktop.events)
        self.permit.assert_not_called()

    def test_typing_looks_at_the_field_before_every_keyboard_step(self):
        desktop = sender.Desktop.__new__(sender.Desktop)
        steps = []
        desktop.hands = lambda *args: steps.append(args)
        with patch.object(sender.time, 'sleep'):
            desktop.type_text('ab\r\n\r\n- c', lambda typed: steps.append(('look', typed)))
        self.assertEqual(steps, [('look', ''), ('type', 'ab'), ('look', 'ab'), ('key', 'shift+Return'),
                                 ('look', 'ab\n'), ('key', 'shift+Return'), ('look', 'ab\n\n'), ('type', '- c')])

    def test_a_clipboard_that_cannot_be_loaded_goes_on_to_the_next_way(self):
        # Review 18.12.2026: an xclip timeout before the first paste used to end the attempt.
        slow = sender.subprocess.TimeoutExpired(['xclip', '-selection', 'clipboard', '-i'], 10)
        self.desktop.clipboard_failures = [slow]
        result = self.execute()
        self.assertTrue(result['result']['readbackMatched'])
        self.assertEqual(result['result']['fillTrace'][0], dict(method='paste', skipped='clipboard_tool_timeout'))
        self.assertEqual(result['result']['fillTrace'][1], dict(method='paste_after_clipboard_restart', matched=True))
        self.assertEqual(self.desktop.events.count('paste'), 1)
        # Twice unusable: typed.
        self.setUp()
        self.desktop.clipboard_failures = [slow, sender.Refused('clipboard_not_set')]
        result = self.execute()
        self.assertTrue(result['result']['readbackMatched'])
        self.assertEqual((self.desktop.events.count('paste'), self.desktop.events.count('type')), (0, 1))

    def test_any_other_failure_before_the_first_paste_still_stops(self):
        self.desktop.clipboard_failures = [sender.Refused('rdp_owner_changed')]
        self.assert_stopped('rdp_owner_changed', 'NOT_ATTEMPTED')
        self.assertNotIn('paste', self.desktop.events)
        self.assertNotIn('type', self.desktop.events)

    def test_clipboard_helper_restart_touches_one_session_and_always_removes_its_task(self):
        script = sender.RDPCLIP_RESTART
        self.assertIn("Where-Object {$_.SessionId -eq $s} | Stop-Process", script)
        self.assertIn("'System32\\rdpclip.exe'", script)
        self.assertRegex(script, r"finally\{Unregister-ScheduledTask -TaskName 'SSCC-RdpClip'")
        self.assertLess(len(script.encode('utf-16-le')) * 4 / 3, 6000)   # fits one WinRM command line
        desktop = sender.Desktop.__new__(sender.Desktop)
        desktop.guard = lambda: None
        for answer, ok in [(b'rdpclip=1', True), (b'noise\r\nrdpclip=1\r\n', True), (b'rdpclip=11', False),
                           (b'rdpclip=0', False), (b'rdpclip=sessions2', False), (b'', False)]:
            session = Mock()
            session.run_ps.return_value = Mock(status_code=0, std_out=answer)
            with patch.object(sender.worker, 'winrm_session', return_value=session), patch.object(sender.time, 'sleep'):
                if ok:
                    desktop.restart_clipboard_helper()
                else:
                    with self.assertRaisesRegex(sender.Refused, 'clipboard_helper_restart_failed'):
                        desktop.restart_clipboard_helper()

    def test_a_failing_step_is_named_without_its_arguments(self):
        failed = sender.subprocess.CalledProcessError(1, ['/root/scripts/ss_hands.sh', 'type', '- the outer shipping box'])
        self.assertEqual(sender.error_code(failed), 'hands_failed:type')
        slow = sender.subprocess.TimeoutExpired(['/root/scripts/ss_hands.sh', 'key', 'ctrl+v'], 40)
        self.assertEqual(sender.error_code(slow), 'hands_timeout:key')
        self.assertEqual(sender.error_code(sender.subprocess.CalledProcessError(1, ['xclip', '-selection'])), 'clipboard_tool_failed')
        self.assertEqual(sender.error_code(sender.subprocess.CalledProcessError(1, ['python3', 'x.py'])), 'CalledProcessError')

    def test_typable_is_plain_ascii_and_line_breaks(self):
        self.assertTrue(sender.typable('Hello Karl,\r\n- the outer box "Delivered" (2Day)'))
        self.assertFalse(sender.typable('It\u2019s here'))
        self.assertFalse(sender.typable('tab\there'))

    def test_wrong_text_every_round_stops_without_send(self):
        self.desktop.stale_pastes = 10
        self.desktop.restart_heals = False
        self.desktop.corrupt_type = True
        result = self.assert_stopped('readback_hash_mismatch', 'FAILED')['result']
        self.assertEqual(len(result['readbackDiag']), 3)
        self.assertTrue(result['fieldEmpty'])
        self.assertNotIn('sendClickedAt', result)

    def test_unproven_clear_is_draft_left(self):
        self.desktop.fail_clear = True
        self.desktop.corrupt_paste = True
        result = self.assert_stopped('readback_hash_mismatch', 'FAILED')['result']
        self.assertEqual(result['phase'], 'draft_left')
        self.assertTrue(result['draftLeft'])
        self.assertFalse(result['fieldEmpty'])
        self.assertNotIn('sendClickedAt', result)

    def test_permit_refused_clears_and_proves_empty(self):
        self.permit.side_effect = sender.Refused('fixture refusal')
        result = self.assert_stopped('permit_refused_or_expired', 'FAILED')
        self.assertTrue(result['result']['fieldEmpty'])
        self.assertNotIn('sendIntent', json.loads(self.path.read_text()))

    def test_switch_can_stop_after_permit_before_durable_arm(self):
        def issue(**kwargs):
            self.switch.return_value = 'off'
            return PERMIT

        self.permit.side_effect = issue
        self.assert_stopped('permit_or_live_switch_expired', 'FAILED')
        self.assertNotIn('sendIntent', self.state)

    def test_only_guard_and_final_check_between_permit_and_click(self):
        self.desktop.sent = SELLER
        self.assertEqual(self.execute()['outcome'], 'DONE')
        at = self.desktop.events.index('permit')
        self.assertEqual(self.desktop.events[at-1:at+3], ['read:composer', 'permit', 'guard', 'Send'])

    def test_expiry_margin_refuses_click_even_after_durable_marker(self):
        original = sender.save

        def save_then_wait(path, state):
            original(path, state)
            if state.get('sendIntent'):
                self.desktop.elapsed = 28

        with patch.object(sender.time, 'monotonic', side_effect=lambda: self.desktop.elapsed), \
             patch.object(sender, 'save', side_effect=save_then_wait):
            result = self.assert_stopped('permit_or_live_switch_expired', 'FAILED')['result']
        self.assertEqual(result['phase'], 'fill')
        self.assertNotIn('sendClickedAt', result)
        self.assertNotIn('sendIntent', self.state)

    def test_hub_clock_starts_when_response_arrives(self):
        self.desktop.sent = SELLER
        original = self.desktop.click

        def permit(**kwargs):
            self.desktop.elapsed = 10
            return PERMIT

        def click(control, **kwargs):
            if control.get('name') == 'Send':
                self.desktop.elapsed = 12
            return original(control, **kwargs)

        def reload():
            self.desktop.elapsed = 19
            FakeDesktop.reload(self.desktop)

        self.permit.side_effect = permit
        self.desktop.click = click
        self.desktop.reload = reload
        with patch.object(sender.time, 'monotonic', side_effect=lambda: self.desktop.elapsed):
            proof = self.execute()['result']['sentVerification']
        self.assertEqual(proof['sentAt'], '2000-01-01T00:00:02+00:00')
        self.assertEqual(proof['observedAt'], '2000-01-01T00:00:09+00:00')

    def test_second_send_refused_even_after_completion(self):
        self.state.update(sendIntent='2026-11-29T22:00:00Z', phase='send_verified')
        self.assertEqual(self.execute()['outcome'], 'UNKNOWN')
        self.assertEqual(self.desktop.events, [])

    def test_crash_after_fsync_before_click_does_not_resend(self):
        self.desktop.crash_on_send = True
        with self.assertRaises(AbruptCrash):
            self.execute()
        self.state = json.loads(self.path.read_text())
        self.assertIn('sendIntent', self.state)
        self.assertEqual(self.state['phase'], 'send')
        self.assertEqual(self.execute()['outcome'], 'UNKNOWN')
        self.assertNotIn('Send', self.desktop.events)
        self.permit.assert_called_once()

    def test_text_after_reload_only_in_buyer_message_does_not_count(self):
        self.desktop.sent = dict(SELLER, author='buyer')
        result = self.execute()
        self.assertEqual(result['outcome'], 'UNKNOWN')
        self.assertEqual(self.desktop.events.count('Send'), 1)
        self.assertNotIn('sentVerification', result['result'])
        self.assertEqual(result['result']['phase'], 'verify')
        self.assertTrue(result['result']['sendClickedAt'])

    def test_empty_thread_after_click_releases_screen_for_next_buyer_and_requires_receipt(self):
        self.desktop.sent = SELLER
        original_read = self.desktop.read
        refused = []

        def read(mode):
            if self.desktop.answered and not self.desktop.reloaded:
                if mode in ('reply', 'composer'):
                    refused.append(mode)
                    raise ValueError('UIA refused: message_layout')
                if mode == 'reply-inbox':
                    snap = original_read(mode)
                    snap.update(rows=[], counters=dict(responseNeeded=0))
                    return snap
            return original_read(mode)

        self.desktop.read = read
        result = self.execute()
        self.assertEqual(refused, ['reply'])
        self.assertTrue(self.desktop.reloaded)
        self.assertEqual(self.desktop.events.count('Send'), 1)
        self.assertEqual(result['outcome'], 'UNKNOWN')
        self.assertTrue(result['result']['leftResponseNeeded'])
        self.assertNotIn('sentVerification', result['result'])

    def test_reload_must_change_document(self):
        self.desktop.sent = SELLER
        self.desktop.keep_document = True
        self.assertEqual(self.execute()['outcome'], 'UNKNOWN')

    def test_send_done_requires_thread_proof_and_durable_permit_link(self):
        self.desktop.sent = SELLER
        result = self.execute()
        self.assertEqual(result['outcome'], 'DONE')
        proof = result['result']['sentVerification']
        self.assertEqual(proof['permit'], PERMIT['permit'])
        self.assertEqual(proof['bodySha256'], TASK['bodySha256'])
        self.assertTrue(proof['afterReload'] and proof['sellerMessageVisible'] and proof['followsBuyerMessage'])
        self.assertEqual(self.desktop.events.count('Send'), 1)
        self.assertEqual(self.desktop.events.count('reload'), 1)
        self.assertNotIn('permit', json.loads(self.path.read_text())['evidence'])

    def test_answered_thread_gone_from_response_needed_is_the_proof_after_reload(self):
        # First live send, 2026-11-29: the reply went out, the thread left the
        # list, and a check that reopened it from that list could prove nothing.
        self.desktop.sent = SELLER
        proof = self.execute()['result']['sentVerification']
        self.assertTrue(proof['leftResponseNeeded'] and proof['afterReload'])

    def test_thread_still_listed_after_reload_must_show_the_reply_when_reopened(self):
        self.desktop.sent = SELLER
        self.desktop.stays_listed = True
        result = self.execute()
        self.assertEqual(result['outcome'], 'DONE')
        self.assertFalse(result['result']['sentVerification']['leftResponseNeeded'])

    def test_thread_gone_but_reply_never_read_in_it_is_unknown(self):
        # The list alone does not say WHAT was sent: without the reply read in
        # the thread, a thread that left the list proves nothing.
        self.desktop.sent = SELLER
        original = sender.Reply.sent_shown
        with patch.object(sender.Reply, 'sent_shown', lambda reply, snap: False):
            result = self.execute()
        self.assertEqual(result['outcome'], 'UNKNOWN')
        self.assertNotIn('sentVerification', result['result'])
        self.assertTrue(result['result']['sendClickedAt'])
        self.assertIs(sender.Reply.sent_shown, original)

    def test_disabled_send_never_gets_permit(self):
        self.desktop.send_enabled = False
        self.assert_stopped('control_missing_or_disabled', 'FAILED')
        self.permit.assert_not_called()

    def test_field_with_no_safe_wheel_point_reflows_the_same_verified_conversation(self):
        original_read = self.desktop.read
        def covered(mode):
            snap = original_read(mode)
            if mode == 'composer' and 'zoom_out' not in self.desktop.events:
                snap['reply']['wheelPoint'] = None
                snap['reply']['field']['rect'] = dict(RECT, centerHitsRow=False)
            return snap
        self.desktop.sent = SELLER
        with patch.object(self.desktop, 'read', side_effect=covered):
            result = self.execute()
        self.assertEqual(result['outcome'], 'DONE')
        self.assertTrue(result['result']['fit']['field'][-1]['after']['centerHitsRow'])
        self.assertEqual(self.desktop.events.count('Send'), 1)

    def test_send_under_overlay_requires_a_fresh_hit_test_after_zoom(self):
        self.desktop.send_covered = True
        self.desktop.sent = SELLER
        zoom = self.desktop.zoom_out

        def reveal():
            self.desktop.send_covered = False
            return zoom()

        with patch.object(self.desktop, 'zoom_out', side_effect=reveal):
            result = self.execute()
        self.assertEqual(result['outcome'], 'DONE')
        self.assertEqual(result['result']['fit']['send'][-1]['method'], 'zoom out')
        self.assertTrue(result['result']['fit']['send'][-1]['after']['centerHitsRow'])
        self.assertEqual(self.desktop.events.count('Send'), 1)

    def test_partly_visible_field_requires_a_proven_point_inside_its_own_rectangle(self):
        field = element('Reply', 'Edit')
        field['rect'] = dict(RECT, centerHitsRow=False)
        field['hitPoint'] = {'x': 106, 'y': 134}
        reader.control(field, ('Edit',))
        self.assertEqual(sender.point(field), ('106', '134'))
        for x, y, off in ((99, 134, False), (106, 140, False), (106, 134, True), (106, True, False)):
            field['rect']['offscreen'] = off
            field['hitPoint'] = {'x': x, 'y': y}
            with self.assertRaises(ValueError):
                reader.control(field, ('Edit',))
            with self.assertRaises(sender.Refused):
                sender.point(field)

    def test_send_still_covered_or_text_changed_after_zoom_never_gets_a_permit(self):
        for changed, reason in [(False, 'send_center_not_hit_tested'), (True, 'pre_send_hash_mismatch')]:
            with self.subTest(changed=changed):
                self.desktop = FakeDesktop()
                self.desktop.send_covered = True

                def zoom():
                    if changed:
                        self.desktop.send_covered = False
                        self.desktop.value = 'different draft'
                    return True

                with patch.object(self.desktop, 'zoom_out', side_effect=zoom):
                    self.assert_stopped(reason, 'FAILED')
                self.assertNotIn('Send', self.desktop.events)
                self.permit.assert_not_called()

    def test_hit_test_failure_never_clicks_row_or_field(self):
        with patch.dict(RECT, centerHitsRow=False):
            with patch.object(sender.worker, 'UIA_ZOOM_OUT_MAX', 0):
                self.assert_stopped('buyer_row_not_visible')
        self.assertNotIn('inbox_row', self.desktop.events)


class RunnerTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for target, value in [('STATE', Path(folder.name)), ('mode_switch', Mock(return_value='live'))]:
            patcher = patch.object(sender, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_off_checks_in_and_ignores_returned_tasks(self):
        with patch.object(runner, 'hub', return_value=[TASK]) as hub:
            self.assertEqual(runner.run('off'), 'off')
            hub.assert_called_once_with('cs_tasks_list', store_index=1, kind='SEND', executor_mode='off')

    def test_mode_mismatch_still_checks_in_with_actual_file_mode(self):
        with patch.object(runner, 'hub', return_value=[TASK]) as hub:
            with self.assertRaisesRegex(sender.Refused, 'mode_switch_mismatch'):
                runner.run('off', required_mode='live')
            hub.assert_called_once_with('cs_tasks_list', store_index=1, kind='SEND', executor_mode='off')

    def test_runner_prefers_oldest_deadline_and_missing_sorts_last(self):
        absent = dict(TASK, id='missing', deadline=None)
        old = dict(TASK, id='old', deadline='2000-01-01T00:00:00Z')
        with patch.object(runner, 'hub', return_value=[absent, TASK, old]) as hub, \
             patch.object(runner, 'run_live_task', return_value='DONE') as execute:
            self.assertEqual(runner.run('live'), 'DONE')
            execute.assert_called_once_with(old)
            self.assertEqual(sorted([absent, TASK, old], key=runner.deadline_key), [old, TASK, absent])
            hub.assert_called_once_with('cs_tasks_list', store_index=1, kind='SEND', executor_mode='live')

    def test_runner_dry_run_checks_in_then_reads_without_writes(self):
        sender.mode_switch.return_value = 'dry-run'
        desktop = FakeDesktop()
        with patch.object(runner, 'hub', return_value=[TASK]) as hub, patch.object(sender, 'Desktop', return_value=desktop):
            self.assertEqual(runner.run('dry-run', TASK['id']), 'dry_run_completed')
        self.assertEqual([c.args for c in hub.call_args_list], [('cs_tasks_list',), ('cs_tasks_list',)])
        self.assertEqual(hub.call_args_list[0].kwargs['executor_mode'], 'dry-run')
        self.assertNotIn('executor_mode', hub.call_args_list[1].kwargs)
        self.assertNotIn('Send', desktop.events)

    def test_claim_one_then_report_with_same_token(self):
        claim = dict(TASK, status='CLAIMED', payloadJson=json.dumps(TASK['payload']), claimToken='fixture-token')
        report = dict(outcome='FAILED', result={'phase': 'fill'}, error='fixture')
        with patch.object(runner, 'hub', side_effect=[[TASK], claim, {'ok': True}]) as hub, \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=report) as execute:
            self.assertEqual(runner.run('live'), 'FAILED')
            execute.assert_called_once()
        self.assertEqual([call.args[0] for call in hub.call_args_list],
                         ['cs_tasks_list', 'cs_task_claim', 'cs_task_complete'])
        self.assertEqual(hub.call_args.kwargs['claim_token'], 'fixture-token')
        self.assertNotIn('claimToken', json.loads((sender.STATE / 'sample-task.json').read_text()))

    def test_busy_screen_is_asked_before_the_claim_and_costs_the_task_nothing(self):
        with patch.object(runner, 'hub', side_effect=[[TASK]]) as hub, \
             patch.object(runner, 'screen_free', return_value=False), \
             patch.object(sender, 'execute') as execute:
            self.assertEqual(runner.run('live'), 'screen_busy')
            execute.assert_not_called()
        # Only the list call reached the hub: no claim, no report, no attempt counted.
        self.assertEqual([call.args[0] for call in hub.call_args_list], ['cs_tasks_list'])
        self.assertFalse((sender.STATE / 'sample-task.json').exists())

    def test_screen_is_free_only_without_a_lease_and_with_rdp_down(self):
        cases = [(None, None, True), ({'owner': 'someone'}, None, False), (None, 'vpsq-1', False), (None, '', False)]
        for held, transport, expected in cases:
            with patch.object(sender.lease, 'locked'), patch.object(sender.lease, 'read', return_value=held), \
                 patch.object(runner.worker, 'transport_owner', return_value=transport):
                self.assertIs(runner.screen_free(), expected)

    def test_mail_is_checked_at_once_only_after_a_send_click(self):
        for outcome, expected in (('DONE', 1), ('UNKNOWN', 1), ('FAILED', 0), ('NOT_ATTEMPTED', 0),
                                  ('no_eligible_task', 0), ('screen_busy', 0), ('off', 0)):
            with patch.object(runner, 'run', return_value=outcome), patch.object(runner, 'confirm_by_mail') as mail, \
                 patch.object(sys, 'argv', ['runner']), patch('builtins.print'):
                self.assertEqual(runner.main(), 0)
            self.assertEqual(mail.call_count, expected, outcome)

    def test_mail_check_takes_the_cron_lock_and_never_raises(self):
        with patch.object(runner, 'rearm_wake_marker', return_value=False), \
             patch.object(runner.time, 'sleep') as sleep, patch.object(runner.subprocess, 'run', side_effect=OSError('x')) as proc:
            runner.confirm_by_mail()
        sleep.assert_called_once_with(45)
        command = proc.call_args.args[0]
        self.assertEqual(command[:4], ['/usr/bin/flock', '-w', '90', '/tmp/cs-mail-inbox.lock'])
        self.assertTrue(command[-1].endswith('cs_mail_publish.py'))

    def test_recovery_after_click_intent_reports_unknown_and_does_not_claim(self):
        with sender.journal(TASK['id']) as (path, state):
            sender.save(path, dict(sendIntent='2026-11-29T22:00:00Z', claimToken='fixture-token'))
        with patch.object(runner, 'hub', side_effect=[[], {'ok': True}]) as hub:
            self.assertEqual(runner.run('live'), 'UNKNOWN')
            self.assertEqual(hub.call_count, 2)
            self.assertEqual(hub.call_args.args, ('cs_task_complete',))
            self.assertEqual(hub.call_args.kwargs['outcome'], 'UNKNOWN')
        self.assertIn('sendIntent', json.loads(path.read_text()))

    def test_competing_per_task_lock_refuses(self):
        with sender.journal(TASK['id']):
            with self.assertRaisesRegex(sender.Refused, 'task_already_running'):
                with sender.journal(TASK['id']):
                    self.fail('second writer entered')


class SupervisedTest(unittest.TestCase):
    def test_explore_opens_and_dismisses_composer_without_paste_or_hub_write(self):
        desktop = FakeDesktop()
        desktop.close_control = element('Cancel')
        status = {'stale': False, 'threads': [dict(order=ORDER, storeIndex=1, status='response_needed')],
                  'notIngested': []}
        hub = Mock(return_value=status)
        with patch.object(sender, 'Desktop', return_value=desktop):
            result = sender.supervised_explore(ORDER, desktop.buyer, hub)
        hub.assert_called_once_with('cs_inbox_status')
        self.assertEqual(desktop.events, ['start', 'open_without_typing', 'read:reply-inbox', 'inbox_row',
                                          'read:reply', 'Write Message', 'read:composer', 'Cancel', 'read:reply',
                                          'close'])
        self.assertEqual(result['composer']['close']['name'], 'Cancel')
        self.assertTrue(result['fieldEmpty'])
        self.assertTrue(result['tabClosed'])

    def test_explore_refuses_absent_order_before_opening_screen(self):
        hub = Mock(return_value={'stale': False, 'threads': [], 'notIngested': []})
        with patch.object(sender, 'Desktop') as desktop:
            with self.assertRaisesRegex(sender.Refused, 'order_not_waiting'):
                sender.supervised_explore(ORDER, 'Fixture buyer', hub)
            desktop.assert_not_called()

    def test_dry_run_requires_exact_task_present_in_live_response(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(sender, 'STATE', Path(folder)), \
             patch.object(sender, 'Desktop') as desktop:
            with self.assertRaisesRegex(sender.Refused, 'task_not_waiting_for_automatic_send'):
                sender.supervised_dry_run('different-task', Mock(return_value=[TASK]))
            desktop.assert_not_called()


class ConnectedGuardTest(unittest.TestCase):
    def test_expired_snapshot_gets_a_new_guarded_read_only(self):
        desktop = sender.Desktop(Path('/tmp'))
        desktop.tab = '0,1'
        expired = ValueError('UIA request expired without a current result')
        with patch.object(reader, 'read', side_effect=[expired, {'tabKey': '0,2'}]) as read, patch.object(sender.time, 'sleep'):
            with self.assertRaisesRegex(sender.Refused, 'browser_tab_changed'):
                desktop.read('composer')
            self.assertEqual(read.call_count, 2)
            self.assertTrue(all(call.kwargs['guard'] == desktop.guard for call in read.call_args_list))
        with patch.object(reader, 'read', side_effect=expired) as read:
            with self.assertRaisesRegex(ValueError, 'expired'):
                desktop.read('composer', scroll={'control': 'send'})
            read.assert_called_once()

    def test_transient_thread_text_requires_a_fresh_complete_read(self):
        desktop = sender.Desktop(Path('/tmp'))
        desktop.tab = '0,1'
        refused = ValueError('UIA refused: message_text')
        with patch.object(reader, 'read', side_effect=[refused, {'tabKey': '0,1'}]) as read, patch.object(sender.time, 'sleep'):
            self.assertEqual(desktop.read('reply'), {'tabKey': '0,1'})
            self.assertEqual(read.call_count, 2)
            self.assertTrue(all(call.kwargs['guard'] == desktop.guard for call in read.call_args_list))
        with patch.object(reader, 'read', side_effect=refused) as read, patch.object(sender.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'message_text'):
                desktop.read('composer')
            self.assertEqual(read.call_count, 3)
            read.reset_mock()
            with self.assertRaisesRegex(ValueError, 'message_text'):
                desktop.read('composer', scroll={'control': 'field'})
            read.assert_called_once()

    def test_active_owner_or_reconnect_refused(self):
        desktop = sender.Desktop(Path('/tmp'))
        winrm = Mock()
        with patch.object(sender.lease, 'locked'), \
             patch.object(sender.lease, 'guard'), patch.object(sender.worker, 'transport_owner') as owner:
            owner.return_value = None
            winrm.run_cmd.return_value = SimpleNamespace(status_code=0, std_out=b'USERNAME\n user console 2 Active')
            with self.assertRaisesRegex(sender.Refused, 'windows_session_busy'):
                desktop.guard(winrm, connected=False)
            winrm.run_cmd.return_value.std_out = b'USERNAME\n user 2 Disc'
            desktop.guard(winrm, connected=False)
            owner.return_value = desktop.owner
            winrm.run_cmd.return_value.std_out = b'USERNAME\n user rdp-tcp#1 2 Active'
            desktop.guard(winrm)
            winrm.run_cmd.return_value.std_out = b'USERNAME\n user rdp-tcp#2 2 Active'
            with self.assertRaisesRegex(sender.Refused, 'windows_rdp_session_changed'):
                desktop.guard(winrm)


class ComposerEnvelopeTest(unittest.TestCase):
    def test_scroll_requires_own_guard_and_named_mode_control(self):
        scope = dict(buyer=TASK['payload']['buyerName'], order=ORDER, tabKey='0,1',
                     documentKey='0,4', caseKey='cc=fixture', control='write')
        for mode, guard, target in [
            ('reply', None, 'write'), ('reply', Mock(), 'field'), ('composer', Mock(), 'write'),
            ('composer', Mock(), 'close'), ('inbox', Mock(), 'send'), ('composer', Mock(), 'template'),
        ]:
            with self.subTest(mode=mode, target=target), self.assertRaisesRegex(ValueError, 'scroll scope'):
                reader.read(mode, guard=guard, scroll=dict(scope, control=target))

    def test_opening_saved_route_uses_only_navigation_and_hit_tested_ok(self):
        desktop = sender.Desktop(Path('/tmp'))
        inbox = {'tabKey': '0,1', 'foreground': True}
        with patch.object(desktop, 'hands') as hands, patch.object(desktop, 'click') as click, \
             patch.object(desktop, 'read', side_effect=[
                 dict(ready=True, open=element('OK')), {'tabKey': '0,1'}, inbox
             ]), patch.object(sender.worker, 'own_tab_in_front', return_value=True), \
             patch.object(sender.worker, 'TAB_OPENED', False), patch.object(sender.time, 'sleep'):
            self.assertEqual(desktop.open(no_typing=True), inbox)
        click.assert_called_once_with(element('OK'))
        self.assertEqual([call.args[0] for call in hands.call_args_list], ['key', 'shot'])


    def test_composer_back_requires_the_measured_dismiss_wrapper(self):
        data = FakeDesktop().read('composer')
        data['reply']['close'] = dict(element('Exit editor'), **{'class': 'button'})
        raw = dict(id='request', mode='composer', data=data)
        with self.assertRaisesRegex(ValueError, 'composer dismiss control'):
            reader.validate(raw, 'request', 'composer')
        data['reply']['scope']['dismissWrapperClass'] = 'case-message-composer-back-to-experience-selection'
        self.assertEqual(reader.validate(raw, 'request', 'composer'), data)

    def test_direct_textarea_must_belong_to_the_composer_and_match_its_measured_class(self):
        data = FakeDesktop().read('composer')
        reply = data['reply']
        reply['scope']['editorClass'] = reply['scope']['composerClass']
        reply['field']['class'] = 'undefined fake-kat-textarea'
        raw = dict(id='request', mode='composer', data=data)
        self.assertEqual(reader.validate(raw, 'request', 'composer'), data)
        for group, cls in [('header-row', 'undefined fake-kat-textarea'),
                           ('editor', 'undefined fake-kat-textarea'),
                           ('case-message-view-composer', 'placeholder')]:
            with self.subTest(group=group, cls=cls), self.assertRaisesRegex(ValueError, 'composer scope'):
                reply['scope']['editorClass'] = group
                reply['field']['class'] = cls
                reader.validate(raw, 'request', 'composer')

    def test_requires_the_exact_send_label_and_value_pattern(self):
        data = FakeDesktop().read('composer')
        data['messages'][0] = dict(BUYER)
        raw = dict(id='request', mode='composer', data=data)
        self.assertEqual(reader.validate(raw, 'request', 'composer'), data)
        for field, key, value in [('send', 'name', 'Resolve'), ('field', 'patterns', []),
                                  ('field', 'class', 'placeholder'), ('scope', 'composerClass', 'unrelated')]:
            changed = copy.deepcopy(raw)
            changed['data']['reply'][field][key] = value
            with self.assertRaises(ValueError):
                reader.validate(changed, 'request', 'composer')


CASE_UUID = '24b68df4-45f8-422e-9c1a-0123456789ab'
PRESALE_TEXT = 'Is shipping free on this listing if I order two packs?'
ORDERLESS = dict(TASK, id='presale-task', amazonOrderId=None,
                 payload=dict(TASK['payload'], caseKey=CASE_UUID, answers=dict(text=PRESALE_TEXT)))


class OrderlessDesktop(FakeDesktop):
    def __init__(self):
        super().__init__()
        self.order = None
        self.case = 'cc=' + CASE_UUID
        self.messages = [dict(BUYER, text=PRESALE_TEXT)]


class OrderlessReplyTest(ReplyTest):
    """Approved pre-sale questions: the proven Amazon case key replaces the order. Every inherited
    sender guard runs again against an orderless task and an orderless Seller Central thread."""

    def setUp(self):
        super().setUp()
        module = sys.modules[__name__]
        for name, value in (('FakeDesktop', OrderlessDesktop), ('TASK', ORDERLESS),
                            ('BUYER', dict(BUYER, text=PRESALE_TEXT))):
            patcher = patch.object(module, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.desktop = OrderlessDesktop()

    def execute(self, mode='live', task=ORDERLESS):
        return super().execute(mode, task)

    def test_sends_once_with_case_key_permit_and_proof(self):
        self.desktop.sent = SELLER
        result = self.execute()
        self.assertEqual((result['outcome'], result['error']), ('DONE', None))
        self.assertEqual(self.desktop.events.count('Send'), 1)
        self.permit.assert_called_once_with(task_id='presale-task', claim_token='fixture-token',
                                            body_sha256=TASK['bodySha256'], case_key=CASE_UUID)
        proof = result['result']['sentVerification']
        self.assertEqual(proof['caseKey'], CASE_UUID)
        self.assertNotIn('orderId', proof)
        self.assertEqual(json.loads(self.path.read_text())['evidence']['caseKey'], CASE_UUID)

    def test_wrong_case_uuid_never_opens_the_composer(self):
        for case in ('cc=' + CASE_UUID[:-1] + 'c', 'cc=' + CASE_UUID.upper(), 'cc=' + CASE_UUID + '&x'):
            with self.subTest(case=case):
                self.desktop = OrderlessDesktop()
                self.desktop.case = case
                self.assert_stopped('thread_identity_mismatch')
                self.assertNotIn('Write Message', self.desktop.events)
                self.permit.assert_not_called()

    def test_case_key_change_after_scroll_is_refused(self):
        self.desktop.write_offscreen = True
        self.desktop.on_scroll = lambda: setattr(self.desktop, 'case', 'cc=' + CASE_UUID.replace('24b6', '24b7'))
        self.assert_stopped('thread_identity_mismatch')
        self.assertNotIn('Write Message', self.desktop.events)

    def test_thread_with_an_order_is_not_a_presale_case(self):
        self.desktop.order = ORDER
        self.assert_stopped('thread_identity_mismatch')
        self.assertNotIn('Write Message', self.desktop.events)

    def test_only_the_exact_normalized_last_buyer_text_counts(self):
        for actual, code in [(PRESALE_TEXT + ' Thanks', 'last_buyer_message_differs'),
                             (PRESALE_TEXT[:-1], 'last_buyer_message_differs'),
                             (PRESALE_TEXT.replace(' ', '\n  '), None)]:
            with self.subTest(actual=actual):
                reply = sender.Reply(ORDERLESS, self.desktop, self.path, self.state, 'live')
                snapshot = self.desktop.read('reply')
                snapshot['messages'] = [dict(BUYER, text=actual)]
                if code is None:
                    reply.precheck(snapshot)
                else:
                    with self.assertRaisesRegex(sender.Refused, code):
                        reply.precheck(snapshot)

    def test_newer_buyer_message_or_reply_refuses(self):
        self.desktop.messages.append(dict(BUYER, text='One more question'))
        self.assert_stopped('last_buyer_message_differs')
        self.desktop = OrderlessDesktop()
        self.desktop.messages.append(dict(SELLER, text='Earlier answer'))
        self.assert_stopped('seller_already_last')

    # Inherited order-only expectations do not apply to orderless tasks.
    def test_exact_order_identity(self):
        self.desktop.order = '111-1234567-1234567'
        self.assert_stopped('thread_identity_mismatch')

    def test_whitespace_and_minimum_length_for_containment(self):
        self.skipTest('orderless tasks accept only exact normalized text')

    def test_latest_buyer_message_must_match(self):
        self.desktop.messages.append(dict(BUYER, text='Fixture follow-up'))
        self.assert_stopped('last_buyer_message_differs')

    def test_both_scroll_paths_reverify_order(self):
        self.skipTest('covered by test_case_key_change_after_scroll_is_refused')


class OrderIdentityTaskTest(unittest.TestCase):
    def test_orderless_task_requires_a_canonical_case_uuid(self):
        sender.validate_task(ORDERLESS)
        without = {k: v for k, v in ORDERLESS.items() if k != 'amazonOrderId'}
        sender.validate_task(without)
        for case in (None, '', CASE_UUID.upper(), 'cc=' + CASE_UUID, '{' + CASE_UUID + '}',
                     CASE_UUID.replace('-', ''), CASE_UUID + '0', 123):
            with self.subTest(case=case), self.assertRaisesRegex(sender.Refused, 'invalid_case_key'):
                sender.validate_task(dict(ORDERLESS, payload=dict(ORDERLESS['payload'], caseKey=case)))

    def test_absent_or_malformed_order_is_never_orderless(self):
        for order in ('', 'none', '000-1234567', 0, False):
            with self.subTest(order=order), self.assertRaisesRegex(sender.Refused, 'invalid_order'):
                sender.validate_task(dict(ORDERLESS, amazonOrderId=order))

    def test_ordered_task_keeps_order_permit_and_proof(self):
        desktop = FakeDesktop()
        desktop.sent = SELLER
        permit = Mock(return_value=PERMIT)
        with tempfile.TemporaryDirectory() as folder, patch.object(sender.time, 'sleep'):
            task = dict(TASK, payload=dict(TASK['payload'], caseKey=CASE_UUID))
            result = sender.Reply(task, desktop, Path(folder) / 's.json', dict(claimToken='t'), 'live',
                                  permit, Mock(return_value='live')).run()
        self.assertEqual(result['outcome'], 'DONE')
        permit.assert_called_once_with(task_id=TASK['id'], claim_token='t', body_sha256=TASK['bodySha256'],
                                       order_id=ORDER)
        proof = result['result']['sentVerification']
        self.assertEqual(proof['orderId'], ORDER)
        self.assertNotIn('caseKey', proof)

    def test_ordered_task_refuses_a_thread_without_an_order(self):
        desktop = FakeDesktop()
        desktop.order = None
        desktop.case = 'cc=' + CASE_UUID
        with tempfile.TemporaryDirectory() as folder, patch.object(sender.time, 'sleep'):
            result = sender.Reply(TASK, desktop, Path(folder) / 's.json', dict(claimToken='t'), 'live',
                                  Mock(), Mock(return_value='live')).run()
        self.assertEqual(result['error'], 'thread_identity_mismatch')
        self.assertNotIn('Write Message', desktop.events)


class RunInboxOpenTest(unittest.TestCase):
    def run_edit_control(self, **rect_overrides):
        return dict(type='Edit', name='Open:', enabled=True, focused=True,
                    rect=dict(RECT, **rect_overrides), hitTrace=[], patterns=[], **{'class': 'Edit'})

    def ok_control(self, **rect_overrides):
        return dict(type='Button', name='OK', enabled=True, focused=False,
                    rect=dict(RECT, **rect_overrides), hitTrace=[], patterns=[], **{'class': 'Button'})

    def inbox_snap(self, foreground=True):
        return dict(tabKey='0,1', documentKey='0,4', foreground=foreground,
                    counters=dict(attention=1, responseNeeded=1, reportedUnresolved=0, resolved=5, resolvedToday=0),
                    rows=[dict(buyer='Fixture buyer', active=False, date='Dec 5, 2026', preview='fixture',
                               overSla=False, unread=False, rect=RECT)],
                    pagination=dict(page=1, hasPrevious=False, hasNext=False))

    def test_wrong_saved_command_types_fixed_command_rereads_full_value_then_clicks_ok(self):
        desktop = sender.Desktop(Path('/tmp'))
        edit = self.run_edit_control()
        ok = self.ok_control()
        inbox = self.inbox_snap(foreground=True)
        events = []

        def record_hands(*args):
            events.append(('hands',) + args)

        def record_click(control, **kwargs):
            sender.point(control)
            events.append(('click', control['name']))

        with patch.object(desktop, 'hands', side_effect=record_hands), patch.object(desktop, 'guard'), \
             patch.object(desktop, 'raw_hands', side_effect=record_hands), \
             patch.object(desktop, 'click', side_effect=record_click), \
             patch.object(desktop, 'read', side_effect=[
                 dict(ready=False, open=None, edit=edit),
                 dict(ready=False, open=None, edit=edit),
                 dict(ready=False, open=None, edit=edit),
                 dict(ready=True, open=ok, edit=None),
                 dict(tabKey='0,1', foreground=True),
                 inbox,
             ]) as read, \
             patch.object(sender.worker, 'own_tab_in_front', side_effect=[False, True]), \
             patch.object(sender.worker, 'TAB_OPENED', False), \
             patch.object(sender.time, 'sleep'):
            self.assertEqual(desktop.open(no_typing=False), inbox)
            self.assertTrue(sender.worker.TAB_OPENED)
        self.assertEqual(desktop.tab, '0,1')
        self.assertEqual([c.args[0] for c in read.call_args_list],
                         ['run-inbox'] * 4 + ['tab', 'reply-inbox'])
        self.assertEqual(events, [
            ('hands', 'key', 'super+r'),
            ('hands', 'key', 'ctrl+a'),
            ('hands', 'type', sender.RUN_INBOX_COMMAND),
            ('click', 'OK'),
            ('hands', 'shot', Path('/tmp/focus-run.png')),
            ('hands', 'shot', Path('/tmp/focus-run.png')),
        ])

    def test_full_reread_mismatch_before_ok_dismisses_run_and_never_executes_stale_command(self):
        desktop = sender.Desktop(Path('/tmp'))
        edit = self.run_edit_control()
        clicks = []
        with patch.object(desktop, 'hands') as hands, patch.object(desktop, 'guard'), \
             patch.object(desktop, 'raw_hands') as raw, \
             patch.object(desktop, 'click', side_effect=lambda c, **k: clicks.append(c['name'])), \
             patch.object(desktop, 'read', side_effect=[
                 dict(ready=False, open=None, edit=edit),
                 dict(ready=False, open=None, edit=edit),
             ] * 2), \
             patch.object(sender.worker, 'TAB_OPENED', False), \
             patch.object(sender.time, 'sleep'):
            with self.assertRaisesRegex(sender.Refused, 'run_inbox_command_mismatch'):
                desktop.open(no_typing=False)
            self.assertFalse(sender.worker.TAB_OPENED)
        self.assertEqual(clicks, [])
        self.assertEqual([c.args for c in hands.call_args_list], [('key', 'super+r'), ('key', 'Escape')])
        self.assertEqual([c.args for c in raw.call_args_list], [('key', 'ctrl+a'), ('type', sender.RUN_INBOX_COMMAND)])

    def test_run_focus_lost_after_select_prevents_typing(self):
        desktop = sender.Desktop(Path('/tmp'))
        edit = self.run_edit_control()
        ready = dict(ready=False, open=None, edit=edit)
        lost = dict(ready=False, open=None, edit=dict(edit, focused=False))
        with patch.object(desktop, 'hands'), patch.object(desktop, 'guard'), \
             patch.object(desktop, 'raw_hands') as raw, patch.object(desktop, 'click') as click, \
             patch.object(desktop, 'read', side_effect=[ready, ready, lost]), patch.object(sender.time, 'sleep'):
            with self.assertRaisesRegex(sender.Refused, 'run_edit_focus_unproven'):
                desktop.open()
        raw.assert_called_once_with('key', 'ctrl+a')
        click.assert_not_called()

    def test_explore_no_typing_refuses_wrong_saved_command_without_typing_or_clicking(self):
        desktop = sender.Desktop(Path('/tmp'))
        edit = self.run_edit_control()
        with patch.object(desktop, 'hands') as hands, patch.object(desktop, 'click') as click, \
             patch.object(desktop, 'read', return_value=dict(ready=False, open=None, edit=edit)), \
             patch.object(sender.worker, 'TAB_OPENED', False), patch.object(sender.time, 'sleep'):
            with self.assertRaisesRegex(sender.Refused, 'saved_inbox_route_unavailable'):
                desktop.open(no_typing=True)
            self.assertFalse(sender.worker.TAB_OPENED)
        click.assert_not_called()
        self.assertEqual([c.args for c in hands.call_args_list], [('key', 'super+r'), ('key', 'Escape')])

    def test_ambiguous_or_non_run_surface_sends_no_blind_keys_or_clicks(self):
        for refusal, expected_reads in [
            ('UIA refused: run_window', 2),
            ('UIA refused: run_focus', 2),
            ('UIA refused: run_edit', 1),
            ('UIA refused: run_button', 1),
        ]:
            with self.subTest(refusal=refusal):
                desktop = sender.Desktop(Path('/tmp'))
                with patch.object(desktop, 'hands') as hands, patch.object(desktop, 'click') as click, \
                     patch.object(desktop, 'read', side_effect=ValueError(refusal)) as read, \
                     patch.object(sender.worker, 'TAB_OPENED', False), patch.object(sender.time, 'sleep'):
                    with self.assertRaisesRegex(ValueError, refusal):
                        desktop.open(no_typing=False)
                    self.assertFalse(sender.worker.TAB_OPENED)
                self.assertEqual(read.call_count, expected_reads)
                click.assert_not_called()
                self.assertEqual([c.args for c in hands.call_args_list], [('key', 'super+r')])

    def test_unclickable_edit_aborts_before_any_typing(self):
        desktop = sender.Desktop(Path('/tmp'))
        covered_edit = self.run_edit_control(centerHitsRow=False)
        with patch.object(desktop, 'hands') as hands, patch.object(desktop, 'raw_hands') as raw_hands, \
             patch.object(desktop, 'guard'), \
             patch.object(desktop, 'read', return_value=dict(ready=False, open=None, edit=covered_edit)), \
             patch.object(sender.worker, 'TAB_OPENED', False), patch.object(sender.time, 'sleep'):
            with self.assertRaisesRegex(sender.Refused, 'control_center_not_hit_tested'):
                desktop.open(no_typing=False)
            self.assertFalse(sender.worker.TAB_OPENED)
        raw_hands.assert_not_called()
        self.assertEqual([c.args for c in hands.call_args_list], [('key', 'super+r')])

    def test_created_tab_retries_initial_hydration_and_verifies_uia_account_and_foreground(self):
        desktop = sender.Desktop(Path('/tmp'))
        ok = self.ok_control()
        inactive_inbox = self.inbox_snap(foreground=False)
        active_inbox = self.inbox_snap(foreground=True)
        with patch.object(desktop, 'hands'), patch.object(desktop, 'click'), \
             patch.object(desktop, 'read', side_effect=[
                 dict(ready=True, open=ok, edit=None),
                 dict(tabKey='0,1', foreground=True),
                 ValueError('UIA refused: counters'),
                 inactive_inbox,
                 active_inbox,
             ]), \
             patch.object(sender.worker, 'own_tab_in_front', return_value=True), \
             patch.object(sender.worker, 'tab_strip_gap_empty', return_value=True), \
             patch.object(sender.worker, 'ocr', return_value='sellercentral.amazon.com/messaging/inbox'), \
             patch.object(sender.worker, 'TAB_OPENED', False), patch.object(sender.time, 'sleep'):
            self.assertEqual(desktop.open(no_typing=False), active_inbox)
        # Wrong Seller Central account or filter in UIA refuses immediately without retries.
        for fatal in ('UIA refused: account_identity', 'UIA refused: unexpected_filter'):
            desktop = sender.Desktop(Path('/tmp'))
            with patch.object(desktop, 'hands'), patch.object(desktop, 'click'), \
                 patch.object(desktop, 'read', side_effect=[
                     dict(ready=True, open=ok, edit=None),
                     dict(tabKey='0,1', foreground=True),
                     ValueError(fatal),
                 ]) as read, \
                 patch.object(sender.worker, 'own_tab_in_front', return_value=True), \
                 patch.object(sender.worker, 'TAB_OPENED', False), patch.object(sender.time, 'sleep'):
                with self.assertRaisesRegex(ValueError, fatal):
                    desktop.open(no_typing=False)
                self.assertEqual(read.call_count, 3)
