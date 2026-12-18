import datetime as dt
import fcntl
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import cs_reply_uia as sender
import cs_reply_uia_runner as runner

ORDER = '000-1234567-1234567'
BODY = 'Approved response.\nSecond line.'


def make_task(task_id, deadline='2090-12-31T23:59:59Z', approved_at='2090-12-31T12:00:00Z', result_json=None):
    task = dict(
        id=task_id,
        kind='SEND',
        storeIndex=1,
        amazonOrderId=ORDER,
        payload=dict(buyerName='Fixture buyer', body=BODY, answers=dict(text='Fixture incoming')),
        bodySha256=sender.sha(BODY),
        deadline=deadline,
        approvedAt=approved_at,
    )
    if result_json is not None or 'resultJson' in task:
        task['resultJson'] = result_json
    return task


class RunnerSchedulingTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state_dir = Path(folder.name) / 'state'
        self.marker = Path(folder.name) / 'sscc-customer-hub-send.pending'
        for obj, attr, val in [
            (sender, 'STATE', self.state_dir),
            (sender, 'mode_switch', Mock(return_value='live')),
            (runner, 'WAKE_MARKER', self.marker),
        ]:
            p = patch.object(obj, attr, val)
            p.start()
            self.addCleanup(p.stop)

    def test_coalesced_markers_rearm_until_all_eligible_tasks_drain(self):
        t1 = make_task('task-1', deadline='2026-12-01T01:00:00Z')
        t2 = make_task('task-2', deadline='2026-12-01T02:00:00Z')

        # Run 1: two eligible tasks coalesced into one wake -> sends t1 and rearms marker for t2.
        with patch.object(runner, 'hub', return_value=[t2, t1]), \
             patch.object(runner, 'run_live_task', return_value='DONE') as execute:
            self.assertEqual(runner.run('live'), 'DONE')
            execute.assert_called_once_with(t1)
        self.assertTrue(self.marker.exists(), 'marker must be rearmed when eligible work remains')

        # Simulate systemd ExecStartPre clearing marker before Run 2 starts.
        self.marker.unlink()
        with patch.object(runner, 'hub', return_value=[t2]), \
             patch.object(runner, 'run_live_task', return_value='DONE') as execute:
            self.assertEqual(runner.run('live'), 'DONE')
            execute.assert_called_once_with(t2)
        self.assertFalse(self.marker.exists(), 'marker must stay clear once the queue is drained')

    def test_verified_cleared_draft_restarts_immediately_with_the_same_approval(self):
        now = dt.datetime(2026, 12, 1, 3, tzinfo=dt.timezone.utc)
        task = make_task('same-approval', approved_at=now.isoformat())
        claim = dict(task, status='CLAIMED', payloadJson=json.dumps(task['payload']), claimToken='claim-one')
        failed = dict(outcome='FAILED', result={'phase': 'fill', 'fieldEmpty': True}, error='send_center_not_hit_tested')
        ack = dict(ok=True, stage='requeued', retryAt=now.isoformat(), retryNow=True, notAttempted=0)
        with patch.object(runner, 'now_utc', return_value=now), \
             patch.object(runner, 'hub', side_effect=[[task], claim, ack]), \
             patch.object(runner, 'screen_free', return_value=True), patch.object(sender, 'execute', return_value=failed):
            self.assertEqual(runner.run('live'), 'FAILED')
        self.assertTrue(self.marker.is_file())
        self.marker.unlink()
        task['resultJson'] = json.dumps({'notAttempted': 2, 'at': now.isoformat(), 'retryAt': now.isoformat()})
        with patch.object(runner, 'now_utc', return_value=now), \
             patch.object(runner, 'hub', side_effect=[[task], dict(claim, claimToken='claim-two'), {'ok': True}]), \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=dict(outcome='DONE', result={}, error=None)) as execute:
            self.assertEqual(runner.run('live'), 'DONE')
            self.assertEqual(execute.call_args.args[0]['approvedAt'], task['approvedAt'])
        self.assertFalse(self.marker.exists())

    def test_future_technical_retry_yields_the_screen_and_an_uncertain_send_never_restarts(self):
        now = dt.datetime.now(dt.timezone.utc)
        task = make_task('delayed', result_json=json.dumps({'retryAt': (now + dt.timedelta(minutes=1)).isoformat()}))
        with patch.object(runner, 'now_utc', return_value=now), patch.object(runner, 'hub', return_value=[task]) as hub:
            self.assertEqual(runner.run('live'), 'no_eligible_task')
            self.assertEqual(hub.call_count, 1)
        self.assertFalse(self.marker.exists())
        sender.STATE.mkdir(exist_ok=True)
        sender.save(sender.STATE / 'delayed.json', {'sendIntent': now.isoformat(), 'completed': 'UNKNOWN'})
        with patch.object(runner, 'now_utc', return_value=now + dt.timedelta(hours=1)), \
             patch.object(runner, 'hub', return_value=[task]) as hub:
            self.assertEqual(runner.run('live'), 'no_eligible_task')
            self.assertEqual(hub.call_count, 1)

    def test_refused_old_report_and_refused_claim_do_not_starve_another_buyer(self):
        old, healthy = make_task('old'), make_task('healthy')
        sender.STATE.mkdir()
        sender.save(sender.STATE / 'old.json', {'claimToken': 'old-token', 'sendIntent': 'armed',
                    'report': {'outcome': 'UNKNOWN', 'result': {'phase': 'send'}}})
        gone = make_task('changed', deadline='2080-01-01T00:00:00Z')
        claim = dict(healthy, status='CLAIMED', payloadJson=json.dumps(healthy['payload']), claimToken='new')
        with patch.object(runner, 'hub', side_effect=[[gone, old, healthy], sender.Refused('cs_task_complete_refused'),
                          sender.Refused('cs_task_claim_refused'), claim, {'ok': True}]), \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value={'outcome': 'DONE', 'error': None, 'result': {}}) as execute:
            self.assertEqual(runner.run('live'), 'DONE')
            self.assertEqual(execute.call_args.args[0]['id'], 'healthy')
        self.assertEqual(runner._read_local_state('old')['sendIntent'], 'armed')

    def test_newer_approval_recovers_the_same_task_after_an_unacknowledged_old_claim(self):
        task = dict(make_task('same'), status='QUEUED', approvedBy='owner via hub:fixture')
        task['payload']['sendMode'] = 'auto'
        claim = dict(task, status='CLAIMED', payloadJson=json.dumps(task['payload']), claimToken='new-token')
        old = dict(claimToken='old-token', claimedApprovedAt='2090-12-31T11:59:59Z', phase='preflight')
        cleared = dict(phase='cleared', pasteEverArmed=True, draftPossible=False,
                       report={'outcome': 'FAILED', 'result': {'phase': 'fill', 'fieldEmpty': True,
                               'tabClosed': True, 'readbackMatched': True, 'cleanupErrors': []}})
        # 18.12.2026: the text never landed (hung clipboard), the field was proven empty.
        never_landed = dict(phase='cleared', pasteEverArmed=True, draftPossible=False,
                            report={'outcome': 'FAILED', 'result': {'phase': 'fill', 'fieldEmpty': True, 'tabClosed': True,
                                    'cleanupErrors': [], 'timings': {'paste_intent': 80.0, 'cleared': 120.0}}})
        self.state_dir.mkdir()
        for prior in [old, dict(old, **cleared), dict(old, **never_landed)]:
            with self.subTest(phase=prior['phase'], landed='readbackMatched' in str(prior)):
                sender.save(self.state_dir / 'same.json', prior)
                with patch.object(runner, 'hub', side_effect=[[task], sender.Refused('cs_task_claim_refused')]), \
                     patch.object(runner, 'screen_free', return_value=True), patch.object(sender, 'execute') as execute:
                    self.assertEqual(runner.run('live'), 'no_eligible_task')
                    execute.assert_not_called()
                    self.assertEqual(runner._read_local_state('same'), prior)
                with patch.object(runner, 'hub', side_effect=[[task], claim, {'ok': True}]) as hub, \
                     patch.object(runner, 'screen_free', return_value=True), \
                     patch.object(sender, 'execute', return_value={'outcome': 'DONE', 'result': {}}) as execute:
                    self.assertEqual(runner.run('live', 'same'), 'DONE')
                    self.assertEqual(execute.call_args.args[0], task)
                    self.assertEqual(hub.call_args_list[-1].kwargs['claim_token'], 'new-token')
                    execute.assert_called_once()

    def test_new_approval_cannot_override_a_possible_click_draft_or_ambiguous_journal(self):
        task = dict(make_task('same'), status='QUEUED', approvedBy='owner via hub:fixture')
        task['payload']['sendMode'] = 'auto'
        self.state_dir.mkdir()
        for overrides in [{'sendIntent': 'armed'}, {'draftPossible': True}, {'permitRequested': True},
                          {'phase': 'send'}, {'pasteEverArmed': True}, {'claimedApprovedAt': None},
                          {'claimedApprovedAt': task['approvedAt']}, {'claimedApprovedAt': '2091-01-01T00:00:00Z'},
                          {'report': {'outcome': 'UNKNOWN', 'result': {'phase': 'send'}}}]:
            with self.subTest(overrides=overrides):
                prior = dict(claimToken='old', claimedApprovedAt='2090-12-01T12:00:00Z', phase='preflight')
                prior.update(overrides)
                sender.save(self.state_dir / 'same.json', prior)
                with patch.object(runner, 'hub', side_effect=[[task], sender.Refused('cs_task_complete_refused')]) as hub, \
                     patch.object(sender, 'execute') as execute:
                    self.assertEqual(runner.run('live'), 'no_eligible_task')
                    self.assertEqual(hub.call_args_list[-1].args[0], 'cs_task_complete')
                    execute.assert_not_called()
                    self.assertEqual(runner._read_local_state('same')['claimToken'], 'old')

    def test_full_20_row_page_rearms_once_then_stops_when_empty(self):
        page = [make_task(f'task-{i:02d}', deadline=f'2026-12-01T{i:02d}:00:00Z') for i in range(20)]
        # Mark first 19 already completed locally so task-19 is the last eligible in this 20-row page.
        self.state_dir.mkdir(parents=True, exist_ok=True)
        for task in page[:19]:
            sender.save(self.state_dir / f"{task['id']}.json", {'completed': 'DONE'})

        claim19 = dict(page[19], status='CLAIMED', payloadJson=json.dumps(page[19]['payload']), claimToken='tok-19')
        done_report = dict(outcome='DONE', result={'phase': 'send_verified'}, error=None)
        with patch.object(runner, 'hub', side_effect=[page, claim19, {'ok': True}]) as hub, \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=done_report):
            self.assertEqual(runner.run('live'), 'DONE')
        self.assertEqual(hub.call_args_list[1].kwargs['task_id'], 'task-19')
        self.assertTrue(self.marker.exists(), '20-row page boundary rearms once in case task #21 is behind it')

        self.marker.unlink()
        with patch.object(runner, 'hub', return_value=page):
            self.assertEqual(runner.run('live'), 'no_eligible_task')
        self.assertFalse(self.marker.exists())

    def test_single_candidate_not_attempted_enforces_cooldown_on_real_runner(self):
        base_now = dt.datetime(2026, 11, 30, 21, 0, 0, tzinfo=dt.timezone.utc)
        only = make_task('only-task', deadline='2026-12-01T01:00:00Z')
        claim = dict(only, status='CLAIMED', payloadJson=json.dumps(only['payload']), claimToken='tok-1')
        not_attempted_report = dict(outcome='NOT_ATTEMPTED', result={'phase': 'locate'}, error='buyer_row_not_visible')

        # Attempt 1 fails before typing -> NOT_ATTEMPTED; only 1 candidate so marker is NOT rearmed.
        with patch.object(runner, 'now_utc', return_value=base_now), \
             patch.object(runner, 'hub', side_effect=[[only], claim, {'ok': True, 'notAttempted': 1}]) as hub, \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=not_attempted_report):
            self.assertEqual(runner.run('live'), 'NOT_ATTEMPTED')
        self.assertFalse(self.marker.exists(), 'single cooling-down task must not rearm path marker')
        self.assertEqual([c.args[0] for c in hub.call_args_list], ['cs_tasks_list', 'cs_task_claim', 'cs_task_complete'])

        # 30 seconds later (inside 120s first cooldown): even with ONLY this one candidate,
        # real runner skips it without claiming or touching screen.
        requeued = dict(only, resultJson=json.dumps({'notAttempted': 1, 'lastPhase': 'locate', 'at': base_now.isoformat()}))
        with patch.object(runner, 'now_utc', return_value=base_now + dt.timedelta(seconds=30)), \
             patch.object(runner, 'hub', side_effect=[[requeued]]) as hub, \
             patch.object(runner, 'screen_free', side_effect=AssertionError('must not check screen while delayed')):
            self.assertEqual(runner.run('live'), 'no_eligible_task')
        self.assertEqual([c.args[0] for c in hub.call_args_list], ['cs_tasks_list'])
        self.assertFalse(self.marker.exists())

        # After 121 seconds, cooldown expires and the task can be attempted again.
        claim2 = dict(only, status='CLAIMED', payloadJson=json.dumps(only['payload']), claimToken='tok-2')
        done_report = dict(outcome='DONE', result={'phase': 'send_verified'}, error=None)
        with patch.object(runner, 'now_utc', return_value=base_now + dt.timedelta(seconds=121)), \
             patch.object(runner, 'hub', side_effect=[[requeued], claim2, {'ok': True}]) as hub, \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=done_report):
            self.assertEqual(runner.run('live'), 'DONE')

    def test_repeated_never_typed_task_does_not_starve_later_approved_tasks_and_fresh_approval_clears_delay(self):
        base_now = dt.datetime(2026, 11, 30, 21, 0, 0, tzinfo=dt.timezone.utc)
        broken = make_task('broken-early', deadline='2026-12-01T01:00:00Z', approved_at='2026-11-30T20:00:00Z')
        healthy = make_task('healthy-later', deadline='2026-12-01T05:00:00Z', approved_at='2026-11-30T20:05:00Z')

        claim_broken = dict(broken, status='CLAIMED', payloadJson=json.dumps(broken['payload']), claimToken='tok-b1')
        not_attempted = dict(outcome='NOT_ATTEMPTED', result={'phase': 'precheck'}, error='last_buyer_message_differs')

        # Run 1 tries broken (earlier deadline), gets NOT_ATTEMPTED, and rearms marker because healthy is waiting!
        with patch.object(runner, 'now_utc', return_value=base_now), \
             patch.object(runner, 'hub', side_effect=[[broken, healthy], claim_broken, {'ok': True, 'notAttempted': 2}]), \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=not_attempted):
            self.assertEqual(runner.run('live'), 'NOT_ATTEMPTED')
        self.assertTrue(self.marker.exists(), 'must immediately wake next run for waiting healthy task')

        # Run 2 (1 second later): broken is in 300s backoff, so runner skips broken and sends healthy!
        self.marker.unlink()
        broken_requeued = dict(
            broken,
            resultJson=json.dumps({'notAttempted': 2, 'lastPhase': 'precheck', 'at': base_now.isoformat()}),
        )
        claim_healthy = dict(healthy, status='CLAIMED', payloadJson=json.dumps(healthy['payload']), claimToken='tok-h1')
        done_report = dict(outcome='DONE', result={'phase': 'send_verified'}, error=None)
        with patch.object(runner, 'now_utc', return_value=base_now + dt.timedelta(seconds=1)), \
             patch.object(runner, 'hub', side_effect=[[broken_requeued, healthy], claim_healthy, {'ok': True}]) as hub, \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=done_report):
            self.assertEqual(runner.run('live'), 'DONE')
        self.assertEqual(hub.call_args_list[1].kwargs['task_id'], 'healthy-later')
        self.assertFalse(self.marker.exists())

        # Owner clicks send_mode="auto" / re-approves broken with a fresh approvedAt and cleared resultJson -> immediate!
        broken_reapproved = dict(broken, approvedAt='2026-11-30T21:00:10Z', resultJson=None)
        claim_reapproved = dict(broken_reapproved, status='CLAIMED', payloadJson=json.dumps(broken['payload']), claimToken='tok-b2')
        with patch.object(runner, 'now_utc', return_value=base_now + dt.timedelta(seconds=10)), \
             patch.object(runner, 'hub', side_effect=[[broken_reapproved], claim_reapproved, {'ok': True}]) as hub, \
             patch.object(runner, 'screen_free', return_value=True), \
             patch.object(sender, 'execute', return_value=done_report):
            self.assertEqual(runner.run('live'), 'DONE')
        self.assertEqual(hub.call_args_list[1].kwargs['task_id'], 'broken-early')

    def test_screen_busy_and_sender_busy_never_rearm_path_marker(self):
        t1 = make_task('task-1', deadline='2026-12-01T01:00:00Z')
        t2 = make_task('task-2', deadline='2026-12-01T02:00:00Z')

        # 1. Screen busy with multiple waiting tasks must NOT rearm marker (no path loop).
        with patch.object(runner, 'hub', return_value=[t1, t2]), \
             patch.object(runner, 'screen_free', return_value=False):
            self.assertEqual(runner.run('live'), 'screen_busy')
        self.assertFalse(self.marker.exists())
        self.assertTrue(self.marker.with_name(runner.SCREEN_WAIT_NAME).exists())

        # 2. Manual runner already holding runner.lock: second main() prints sender_busy, exits 0,
        #    does not call hub, and does NOT rearm marker (relies on 1-minute timer fallback).
        self.state_dir.mkdir(parents=True, exist_ok=True)
        with (self.state_dir / 'runner.lock').open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            out = io.StringIO()
            with patch.object(sys, 'argv', ['cs_reply_uia_runner.py']), \
                 patch.object(runner, 'hub', side_effect=AssertionError('must not contact hub while busy')), \
                 patch('sys.stdout', out):
                self.assertEqual(runner.main(), 0)
            self.assertEqual(out.getvalue().strip(), 'sender_busy')
            self.assertFalse(self.marker.exists(), 'sender_busy must not rearm PathExists marker into a loop')

    def test_release_during_wait_registration_rearms_exactly_once(self):
        task = make_task('waiting-for-screen')
        with patch.object(runner, 'hub', return_value=[task]) as hub, \
             patch.object(runner, 'screen_free', side_effect=[False, True]):
            self.assertEqual(runner.run('live'), 'screen_busy')
            hub.assert_called_once()
        self.assertTrue(self.marker.is_file())
        self.assertFalse(self.marker.with_name(runner.SCREEN_WAIT_NAME).exists())
        self.marker.unlink()
        with patch.object(runner, 'screen_free', side_effect=AssertionError('no outstanding wait')):
            self.assertFalse(runner.wake_after_screen_release())
        self.assertFalse(self.marker.exists())

    def test_receipt_check_has_its_own_signal_and_does_not_delay_next_send(self):
        with patch.object(runner.time, 'sleep', side_effect=AssertionError('unexpected wait')):
            runner.confirm_by_mail()
        self.assertTrue(self.marker.with_name(runner.MAIL_CHECK_NAME).exists())
        self.assertFalse(self.marker.exists())

    def test_unavailable_screen_status_keeps_wait_registered(self):
        waiting = self.marker.with_name(runner.SCREEN_WAIT_NAME)
        waiting.touch()
        with patch.object(runner, 'screen_free', side_effect=OSError('screen status unavailable')):
            self.assertFalse(runner.wake_after_screen_release())
        self.assertTrue(waiting.exists())
        self.assertFalse(self.marker.exists())


if __name__ == '__main__':
    unittest.main()
