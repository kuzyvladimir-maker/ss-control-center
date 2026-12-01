"""vps_queue_dispatch.py: every executor prompt ends with ss_hands.sh down; cs-reply gets its own prompt."""
import json, os, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch, MagicMock
import vps_queue_dispatch as dq
from vps_queue_test import Env, QUEUE


def fake(task):
    calls = []
    def q(*a):
        calls.append(('q',) + a)
        if a[0] == 'next': return MagicMock(returncode=0, stdout=json.dumps(task) + '\n', stderr='')
        return MagicMock(returncode=0, stdout='{}', stderr='')
    def oc(*a):
        calls.append(('oc',) + a)
        if a[0] == 'add': return MagicMock(returncode=0, stdout='{"id": "job1"}', stderr='')
        return MagicMock(returncode=0, stdout='job1', stderr='')
    return calls, q, oc


class DispatchPromptTest(unittest.TestCase):
    def test_release_wakes_waiting_customer_even_with_no_general_tasks(self):
        import cs_reply_uia_runner as runner
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            queue_dir = base / 'tasks'
            queue_dir.mkdir()
            marker = base / 'sender.pending'
            marker.with_name(runner.SCREEN_WAIT_NAME).touch()
            with patch.object(dq, 'QUEUE_DIR', queue_dir), patch.object(dq, 'PENDING', base / 'dispatcher.pending'), \
                    patch.object(dq, 'DISPATCH_LOCK', str(base / 'lock')), patch.object(dq, 'dispatch_one'), \
                    patch.object(runner, 'WAKE_MARKER', marker), patch.object(runner, 'screen_free', return_value=True):
                dq.main()
            self.assertTrue(marker.exists())
            self.assertFalse(marker.with_name(runner.SCREEN_WAIT_NAME).exists())

    def test_release_while_dispatch_is_selecting_runs_next_file_in_same_wake(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d)
            (e.d / '.state').mkdir()
            e.task('first')
            second = e.task('second')
            self.assertEqual(e.q_('claim', 'first').returncode, 0)
            selected = []
            def q(*args):
                response = e.q_(*args)
                if args[0] == 'next':
                    selected.append(json.loads(response.stdout))
                    if len(selected) == 1:
                        self.assertFalse(selected[0])
                        self.assertEqual(e.q_('done', 'first', 'fixture complete').returncode, 0)
                return response
            _, _, oc = fake({})
            with patch.dict(os.environ, e.env, clear=True), patch.object(dq, 'WS', d), \
                    patch.object(dq, 'q', side_effect=q) as queue, patch.object(dq, 'oc', side_effect=oc) as jobs, \
                    patch.object(dq, 'DISPATCH_LOCK', str(e.d / 'dispatcher.lock')):
                dq.main()
            self.assertEqual([x.get('id') for x in selected], [None, 'second', None])
            self.assertIn(unittest.mock.call('claim', 'second', str(second)), queue.mock_calls)
            self.assertEqual(sum(c.args[0] == 'add' for c in jobs.mock_calls), 1)

    def test_pending_wake_arriving_inside_dispatch_is_consumed_under_lock(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d)
            pending = e.q.parent / '.dispatch.pending'
            passes = []
            def dispatch():
                passes.append(pending.exists())
                if len(passes) == 1:
                    pending.touch()
            with patch.dict(os.environ, e.env, clear=True), patch.object(dq, 'dispatch_one', side_effect=dispatch), \
                    patch.object(dq, 'DISPATCH_LOCK', str(e.d / 'dispatcher.lock')):
                dq.main()
            self.assertEqual(passes, [False, False])
            self.assertFalse(pending.exists())

    def test_late_wake_stays_level_triggered_and_continuous_changes_cannot_spin(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d)
            pending = e.q.parent / '.dispatch.pending'
            with patch.dict(os.environ, e.env, clear=True), patch.object(dq, 'dispatch_one', side_effect=pending.touch) as dispatch, \
                    patch.object(dq, 'DISPATCH_LOCK', str(e.d / 'dispatcher.lock')):
                dq.main()
            self.assertTrue(pending.exists())
            self.assertEqual(dispatch.call_count, 4)
            here = Path(dq.__file__).parent
            self.assertIn('Unit=vps-queue-dispatch-wake.service', (here / 'vps-queue-dispatch.path').read_text())
            self.assertIn('PathExists=' + str(dq.PENDING), (here / 'vps-queue-dispatch-pending.path').read_text())
            self.assertIn('ExecStart=/usr/bin/touch ' + str(dq.PENDING), (here / 'vps-queue-dispatch-wake.service').read_text())
    def test_two_files_run_in_priority_order_without_duplicate_while_first_holds_screen(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d)
            (e.d / '.state').mkdir()
            log = e.d / 'scheduled'
            oc = e.bin / 'openclaw'
            oc.write_text(
                '#!/usr/bin/env python3\nimport json, os, sys\n'
                "if sys.argv[2] == 'add':\n"
                " with open(os.environ['SCHEDULE_LOG'], 'a') as f: f.write(json.dumps(sys.argv[3:]) + '\\n')\n"
                "print(json.dumps({'id': 'fixture-accepted'}))\n")
            oc.chmod(0o755)
            e.task('001-background', priority='5')
            e.task('002-priority', priority='0')
            with patch.dict(os.environ, {**e.env, 'SCHEDULE_LOG': str(log)}, clear=True), \
                    patch.object(dq, 'WS', d), patch.object(dq, 'Q', [sys.executable, QUEUE]), \
                    patch.object(dq, 'DISPATCH_LOCK', str(e.d / 'dispatcher.lock')):
                dq.main()
                dq.main()
                self.assertEqual(e.owner(), 'vpsq-002-priority')
                self.assertEqual(len(log.read_text().splitlines()), 1)
                self.assertEqual(e.q_('done', '002-priority', 'fixture complete').returncode, 0)
                dq.main()
            launches = [json.loads(row) for row in log.read_text().splitlines()]
            self.assertEqual([args[args.index('--name') + 1] for args in launches],
                             ['vpsq-exec-002-priority', 'vpsq-exec-001-background'])
            self.assertTrue(all(args[args.index('--at') + 1] == '3s' for args in launches))
    def run_main(self, task):
        calls, q, oc = fake(task)
        with patch.object(dq, 'q', side_effect=q), patch.object(dq, 'oc', side_effect=oc), \
                patch('builtins.open', MagicMock()), patch.object(dq.fcntl, 'flock'):
            dq.main()
        add = next(c for c in calls if c[0] == 'oc' and c[1] == 'add')
        args = list(add[1:])
        return args[args.index('--message') + 1], args[args.index('--timeout-seconds') + 1], args

    def test_regular_task_prompt_stops_transport_before_done(self):
        msg, timeout, args = self.run_main({'id': '018-snap', 'kind': '', 'model': 'opus', 'topic': 'telegram:-1:topic:2',
                                         'file': '/q/018-snap.md'})
        self.assertIn('bash scripts/ss_hands.sh down', msg)
        self.assertLess(msg.index('ss_hands.sh down'), msg.index('vps_queue.py done|block'))
        self.assertEqual(timeout, '3600')
        self.assertEqual(args[args.index('--at') + 1], '3s')

    def test_accepted_quick_job_is_never_released_by_a_failed_get(self):
        calls, q, oc = fake({'id': 'quick', 'file': '/q/quick.md'})
        def quick_oc(*args):
            return oc(*args) if args[0] == 'add' else MagicMock(returncode=1, stdout='', stderr='')
        with patch.object(dq, 'q', side_effect=q), patch.object(dq, 'oc', side_effect=quick_oc), \
                patch('builtins.open', MagicMock()), patch.object(dq.fcntl, 'flock'):
            dq.main()
        self.assertEqual([c[1] for c in calls if c[0] == 'q'], ['lint', 'next', 'claim'])
        self.assertIn(('q', 'lint', '--check'), calls)

    def test_cs_reply_prompt_uses_helper_only(self):
        msg, timeout, args = self.run_main({'id': 'cs-cmA1', 'kind': 'cs-reply', 'model': 'opus',
                                            'topic': 'telegram:-1003924739153:topic:42', 'file': '/q/cs-cmA1.md'})
        self.assertEqual(timeout, '1200')
        for step in ('preflight', 'focus', 'locate', 'precheck --thread-reviewed', 'fill', 'send', 'verify', 'report'):
            self.assertIn(f'scripts/cs_reply_exec.py cmA1 {step}', msg)
        self.assertIn('ss_hands.sh down', msg)
        self.assertEqual(args[args.index('--thread-id') + 1], '42')


if __name__ == '__main__':
    unittest.main()
