"""Shared screen arbitration uses certified Hub candidates; all I/O here is synthetic."""
import fcntl
import json
from contextlib import ExitStack
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import vps_queue_priority as prio
import cs_reply_uia_runner as runner


def task(tid, due):
    return dict(id=tid, kind='SEND', storeIndex=1, amazonOrderId='114-1234567-1234567',
                deadline=due, approvedAt='2026-12-01T01:00:00Z', bodySha256=runner.sender.sha('Approved'),
                payload=dict(buyerName='Fixture', body='Approved'))


class PriorityTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.journals = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(runner.sender, 'STATE', self.journals))
        stack.enter_context(patch.object(prio, 'sender_state', return_value=(False, '0', '0')))

    def test_new_activation_invalidates_negative_cache_after_consuming_approval_marker(self):
        state = {}
        with patch.object(prio, 'first_eligible', side_effect=[None, 'approved']) as lookup:
            self.assertFalse(prio.decide(state, 12, None, (False, '0', '0')))
            self.assertTrue(prio.decide(state, 12.1, None, (True, '12100000', '0')))
            self.assertEqual(lookup.call_count, 2)

    def test_rechecks_sender_activation_during_hub_lookup_even_when_marker_is_gone(self):
        with patch.object(prio, 'first_eligible', side_effect=[None, 'approved']) as lookup, \
                patch.object(prio, 'marker_revision', return_value=None), \
                patch.object(prio, 'sender_state', side_effect=[(False, '0', '0'), (True, '100', '0')]):
            self.assertTrue(prio.check_before_lease({}))
            self.assertEqual(lookup.call_count, 2)

    def test_live_claim_gets_screen_even_after_it_has_left_the_hub_queue(self):
        active = (True, '100', '0')
        receipt = self.journals / 'case.json'
        receipt.write_text(json.dumps({'claimToken': 'fixture'}))
        with patch.object(prio, 'first_eligible', return_value=None) as lookup:
            self.assertTrue(prio.decide({}, 10, None, active))
            lookup.assert_not_called()
            receipt.write_text(json.dumps({'claimToken': 'fixture', 'report': {'outcome': 'NOT_ATTEMPTED'}}))
            self.assertFalse(prio.decide({}, 10, None, active))

    def test_held_task_lock_covers_hub_claim_before_its_receipt_is_written(self):
        with (self.journals / 'case.lock').open('w') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertTrue(prio.sender_claim_in_progress())
        self.assertFalse(prio.sender_claim_in_progress())

    def test_runner_admission_lock_during_mail_confirmation_leaves_screen_available(self):
        with (self.journals / 'runner.lock').open('w') as held, \
                patch.object(prio, 'sender_state', return_value=(True, '1000000', '0')), \
                patch.object(prio.time, 'monotonic', return_value=90), patch.object(prio.time, 'sleep') as sleep, \
                patch.object(prio, 'marker_revision', return_value=None), patch.object(prio, 'first_eligible', return_value=None):
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertFalse(prio.check_before_lease({}))
            sleep.assert_not_called()

    def test_fresh_service_has_a_bounded_turn_to_publish_its_claim(self):
        def claim(_seconds):
            (self.journals / 'case.json').write_text(json.dumps({'claimToken': 'fixture'}))
        with patch.object(prio, 'sender_state', return_value=(True, '10000000', '0')), \
                patch.object(prio, 'marker_revision', return_value=None), patch.object(prio, 'first_eligible', return_value=None), \
                patch.object(prio.time, 'monotonic', return_value=11), patch.object(prio.time, 'sleep', side_effect=claim) as sleep:
            self.assertTrue(prio.check_before_lease({}))
            sleep.assert_called_once_with(2)
    def test_uses_earliest_eligible_candidate_and_skips_journaled_attempts(self):
        later = task('later', '2026-12-01T03:00:00Z')
        first = task('first', '2026-12-01T02:00:00Z')
        invalid = dict(first, id='invalid', bodySha256='0' * 64)
        with tempfile.TemporaryDirectory() as d, patch.object(runner.sender, 'STATE', Path(d)), \
                patch.object(runner, 'list_tasks', return_value=[later, invalid, first]) as listed:
            key = prio.first_eligible()
            for receipt in ({'sendIntent': 'stamp'}, {'draftPossible': True}, {'completed': 'UNKNOWN'},
                            {'completed': 'DONE'}, {'claimToken': 'test'}):
                (Path(d) / 'first.json').write_text(json.dumps(receipt))
                self.assertNotEqual(prio.first_eligible(), key)
            (Path(d) / 'later.json').write_text(json.dumps({'sendIntent': 'stamp'}))
            self.assertIsNone(prio.first_eligible())
            first.update(status='QUEUED', approvedBy='owner via hub:fixture')
            first['payload']['sendMode'] = 'auto'
            old = {'claimToken': 'old', 'claimedApprovedAt': '2026-12-01T00:00:00Z', 'phase': 'precheck'}
            (Path(d) / 'first.json').write_text(json.dumps(old))
            self.assertEqual(prio.first_eligible(), key)
            (Path(d) / 'first.json').write_text(json.dumps(dict(old, permitRequested=True)))
            self.assertIsNone(prio.first_eligible())
            listed.assert_called_with()

    def test_new_approval_breaks_cache_and_failed_candidate_does_not_starve_other_work(self):
        state = {}
        with patch.object(prio, 'first_eligible', side_effect=[None, 'key1', 'key1', 'key2']) as lookup, \
                patch.object(prio, 'sender_state', return_value=(False, '0', '0')), \
                patch.object(prio, 'start_sender', return_value=True) as wake:
            self.assertFalse(prio.decide(state, 10, None))
            self.assertFalse(prio.decide(state, 10.1, None))
            self.assertTrue(prio.decide(state, 10.2, [1, 1]))
            self.assertTrue(prio.decide(state, 10.3, [1, 1]))
            self.assertFalse(prio.decide(state, 13, None))
            self.assertTrue(prio.decide(state, 14, [1, 2]))
            self.assertEqual(wake.call_count, 2)
            self.assertEqual(lookup.call_count, 4)

    def test_work_waiting_behind_an_active_sender_gets_its_own_turn(self):
        state = {}
        with patch.object(prio, 'first_eligible', return_value='next'), \
                patch.object(prio, 'sender_state', side_effect=[(True, '100', '0'), (False, '100', '120')]), \
                patch.object(prio, 'start_sender', return_value=True) as wake:
            self.assertTrue(prio.decide(state, 10, None))
            self.assertTrue(prio.decide(state, 12, None))
            wake.assert_called_once()

    def test_unavailable_sender_and_blocked_or_disabled_queue_leave_file_work_eligible(self):
        with patch.object(prio, 'first_eligible', return_value='key'), \
                patch.object(prio, 'sender_state', return_value=(False, '0', '0')), patch.object(prio, 'start_sender', return_value=False):
            self.assertFalse(prio.decide({}, 10, None))
        with patch.object(prio, 'first_eligible', side_effect=RuntimeError('unavailable')), patch.object(prio, 'start_sender') as wake:
            self.assertFalse(prio.decide({}, 10, None))
            wake.assert_not_called()
        with patch.object(prio, 'sender_mode', return_value='off'), patch.object(prio, 'first_eligible') as lookup:
            self.assertFalse(prio.yield_to_customer_replies())
            lookup.assert_not_called()

    def test_busy_screen_does_not_query_hub(self):
        with patch.object(prio, 'sender_mode', return_value='live'), \
                patch.object(prio.lease, 'locked'), patch.object(prio.lease, 'read', return_value={'owner': 'current-task'}), \
                patch.object(prio, 'first_eligible') as lookup:
            self.assertFalse(prio.yield_to_customer_replies())
            lookup.assert_not_called()

    def test_active_reply_defers_screen_scan_without_querying_the_hub(self):
        held = {'owner': 'cs-reply-uia-test', 'mode': 'worker', 'expiresAt': 1000}
        with patch.object(prio, 'sender_mode', return_value='live'), patch.object(prio.lease, 'locked'), \
                patch.object(prio.lease, 'read', return_value=held), patch.object(prio.time, 'time', return_value=100), \
                patch.object(prio, 'first_eligible') as lookup:
            self.assertTrue(prio.yield_to_customer_replies())
            held['expiresAt'] = 99
            self.assertFalse(prio.yield_to_customer_replies())
            lookup.assert_not_called()

    def test_new_wake_during_remote_lookup_is_checked_before_lower_priority_lease(self):
        with tempfile.TemporaryDirectory() as d, patch.object(prio, 'STATE', Path(d) / 'priority'), \
                patch.object(prio, 'sender_mode', return_value='live'), patch.object(prio.lease, 'locked'), \
                patch.object(prio.lease, 'read', return_value=None), \
                patch.object(prio, 'marker_revision', side_effect=[None, [1, 5]]), \
                patch.object(prio, 'first_eligible', side_effect=[None, 'new']), \
                patch.object(prio, 'sender_state', return_value=(False, '0', '0')), patch.object(prio, 'start_sender', return_value=True) as wake:
            self.assertTrue(prio.yield_to_customer_replies())
            wake.assert_called_once()

    def test_file_fallback_coinciding_with_sender_retries_does_not_starve(self):
        state = {}
        with patch.object(prio, 'first_eligible', return_value='stale'), \
                patch.object(prio, 'sender_state', side_effect=[(False, '0', '0'), (True, '100', '0'), (True, '6100', '120')]), \
                patch.object(prio, 'start_sender', return_value=True) as wake:
            self.assertTrue(prio.decide(state, 10, None))
            self.assertTrue(prio.decide(state, 10.2, None))
            self.assertFalse(prio.decide(state, 71, None))
            wake.assert_called_once()
        state = {}
        with patch.object(prio, 'first_eligible', return_value='stale'), \
                patch.object(prio, 'sender_state', side_effect=[(True, '100', '0'), (True, '6100', '120'), (True, '13100', '6200')]), \
                patch.object(prio, 'start_sender') as wake:
            self.assertTrue(prio.decide(state, 10, None))
            self.assertTrue(prio.decide(state, 71, None))
            self.assertFalse(prio.decide(state, 132, None))
            wake.assert_not_called()


if __name__ == '__main__':
    unittest.main()
