"""vps_queue_dispatch.py: every executor prompt ends with ss_hands.sh down; cs-reply gets its own prompt."""
import json, unittest
from unittest.mock import patch, MagicMock
import vps_queue_dispatch as dq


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
    def run_main(self, task):
        calls, q, oc = fake(task)
        with patch.object(dq, 'q', side_effect=q), patch.object(dq, 'oc', side_effect=oc), \
                patch('builtins.open', MagicMock()), patch.object(dq.fcntl, 'flock'):
            dq.main()
        add = next(c for c in calls if c[0] == 'oc' and c[1] == 'add')
        args = list(add[1:])
        return args[args.index('--message') + 1], args[args.index('--timeout-seconds') + 1], args

    def test_regular_task_prompt_stops_transport_before_done(self):
        msg, timeout, _ = self.run_main({'id': '018-snap', 'kind': '', 'model': 'opus', 'topic': 'telegram:-1:topic:2',
                                         'file': '/q/018-snap.md'})
        self.assertIn('bash scripts/ss_hands.sh down', msg)
        self.assertLess(msg.index('ss_hands.sh down'), msg.index('vps_queue.py done|block'))
        self.assertEqual(timeout, '3600')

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
