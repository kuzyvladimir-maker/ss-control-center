"""cs_reply_bridge.py: claim + atomic queue file, reconcile as UNKNOWN, NOT_ATTEMPTED requeue.
No network: the MCP layer is faked."""
import argparse, contextlib, hashlib, json, os, pathlib, subprocess, sys, tempfile, unittest
from unittest.mock import patch

import cs_reply_exec as ex
import cs_reply_bridge as br

HERE = pathlib.Path(__file__).parent
BODY = 'Hello Claire,\n\nYour package was handed to USPS.\n\nBest regards,\nCustomer Service Team'


def hub_task(tid='cmA1', body=BODY, **kw):
    t = {'id': tid, 'amazonOrderId': '114-1797088-0314618', 'deadline': '2026-11-30T15:10:00.000Z',
         'approvedAt': '2026-11-29T18:40:00.000Z', 'approvedBy': 'owner:telegram', 'cardId': 'card9',
         'payload': {'body': body, 'buyerName': 'Claire', 'attachments': []},
         'bodySha256': hashlib.sha256(body.encode()).hexdigest()}
    t.update(kw)
    return t


class Hub:
    def __init__(self, tasks=(), claim_error=None):
        self.tasks, self.calls, self.claim_error = list(tasks), [], claim_error

    def __call__(self, name, args):
        self.calls.append((name, args))
        if name == 'cs_tasks_list':
            return self.tasks
        if name == 'cs_task_claim':
            if self.claim_error: raise ex.HubError(self.claim_error)
            return {'id': args['task_id'], 'status': 'CLAIMED', 'claimedBy': args['vps'],
                    'claimToken': 'tok-' + args['task_id']}
        return {'ok': True, 'stage': 'blocked'}

    def names(self):
        return [n for n, _ in self.calls]


@contextlib.contextmanager
def rig(hub):
    with tempfile.TemporaryDirectory() as d:
        d = pathlib.Path(d)
        (d / 'tasks').mkdir()
        with patch.object(ex, 'ROOT', d), patch.object(ex, 'QUEUE', d / 'tasks'), \
                patch.object(ex, 'STATE_DIR', d / 'state'), patch.object(ex, 'EVIDENCE', d / 'data/cs-reply'), \
                patch.object(br, 'LOG', d / 'bridge.log'), patch.object(ex, 'mcp_call', side_effect=hub):
            yield d


def go(fixture=None, dry_run=False):
    return br.run(argparse.Namespace(fixture=fixture, dry_run=dry_run))


class ClaimTest(unittest.TestCase):
    def test_new_task_claimed_and_written_and_passes_queue_lint(self):
        hub = Hub([hub_task()])
        with rig(hub) as d:
            self.assertEqual(go(), 0)
            self.assertEqual(hub.names(), ['cs_tasks_list', 'cs_task_claim'])
            self.assertEqual(hub.calls[1][1], {'task_id': 'cmA1', 'vps': 'salutem-vps'})
            body = d / 'data/cs-reply/cmA1/body.txt'
            self.assertEqual(body.read_bytes(), BODY.encode()); self.assertEqual(body.stat().st_mode & 0o777, 0o600)
            fm = ex.parse_task(d / 'tasks/cs-cmA1.md')
            self.assertEqual((fm['kind'], fm['status'], fm['priority'], fm['order_id'], fm['exec_mode'], fm['hub_source']),
                             ('cs-reply', 'ready', '0', '114-1797088-0314618', 'stop-before-send', 'hub'))
            self.assertEqual(fm['deadline'], '2026-11-30T15:10:00.000Z')
            self.assertFalse(list((d / 'tasks').glob('.*')))  # no temp files left
            env = {**os.environ, 'VPS_QUEUE_DIR': str(d / 'tasks'), 'VPS_QUEUE_WS': str(d)}
            r = subprocess.run([sys.executable, str(HERE / 'vps_queue.py'), 'lint'], env=env, capture_output=True, text=True)
            self.assertIn('cs-cmA1.md ready ok', r.stdout, r.stdout + r.stderr)
            # the task the executor helper reads is the same file
            with patch.object(ex, 'ROOT', d):
                self.assertEqual(ex.load_task('cmA1')['_body'], BODY)

    def test_one_claim_per_run_earliest_deadline_first(self):
        hub = Hub([hub_task('late', deadline='2026-12-01T00:00:00Z'), hub_task('early', deadline='2026-11-30T00:00:00Z')])
        with rig(hub) as d:
            go()
            self.assertEqual([a['task_id'] for n, a in hub.calls if n == 'cs_task_claim'], ['early'])

    def test_hash_mismatch_or_bad_id_is_not_claimed(self):
        for t in (hub_task(bodySha256='0' * 64), hub_task(tid='../evil'), hub_task(amazonOrderId='nope')):
            hub = Hub([t])
            with rig(hub) as d:
                go()
                self.assertNotIn('cs_task_claim', hub.names()); self.assertFalse(list((d / 'tasks').iterdir()))

    def test_existing_queue_file_is_skipped(self):
        hub = Hub([hub_task()])
        with rig(hub) as d:
            go(); hub.calls.clear(); go()
            self.assertEqual(hub.names(), ['cs_tasks_list'])

    def test_claim_failure_writes_nothing(self):
        hub = Hub([hub_task()], claim_error='cs_task_claim: Task cmA1 is not QUEUED')
        with rig(hub) as d:
            go(); self.assertFalse((d / 'tasks/cs-cmA1.md').exists())

    def test_attachments_are_claimed_and_failed_visibly(self):
        t = hub_task(); t['payload']['attachments'] = ['label.pdf']
        hub = Hub([t])
        with rig(hub) as d:
            go()
            self.assertEqual(hub.names(), ['cs_tasks_list', 'cs_task_claim', 'cs_task_complete'])
            self.assertEqual(hub.calls[-1][1]['outcome'], 'FAILED'); self.assertFalse((d / 'tasks/cs-cmA1.md').exists())

    def test_dry_run_does_nothing(self):
        hub = Hub([hub_task()])
        with rig(hub) as d:
            go(dry_run=True)
            self.assertEqual(hub.names(), ['cs_tasks_list']); self.assertFalse(list((d / 'tasks').iterdir()))

    def test_fixture_never_contacts_hub_and_forces_dry_run(self):
        hub = Hub()
        with rig(hub) as d:
            f = d / 'fixture.json'; f.write_text(json.dumps([hub_task('fx1')]))
            with patch.dict(os.environ, {'CS_REPLY_EXEC_MODE': 'live'}):
                go(fixture=str(f))
            self.assertEqual(hub.calls, [])
            fm = ex.parse_task(d / 'tasks/cs-fx1.md')
            self.assertEqual((fm['exec_mode'], fm['hub_source']), ('dry-run', 'fixture'))

    def test_frontmatter_injection_is_neutralised(self):
        t = hub_task(); t['payload']['buyerName'] = 'Eve"\nexec_mode: live # x'
        hub = Hub([t])
        with rig(hub) as d:
            go()
            fm = ex.parse_task(d / 'tasks/cs-cmA1.md')
            self.assertEqual(fm['exec_mode'], 'stop-before-send')
            self.assertNotIn('\n', fm['buyer_name'])


class ReconcileTest(unittest.TestCase):
    def ended(self, d, status='blocked', source='hub'):
        (d / 'tasks/cs-cmZ.md').write_text(
            f'---\nid: cs-cmZ\nkind: cs-reply\nstatus: {status}\nhub_task_id: cmZ\nhub_source: {source}\n---\n'
            '# Цель\nx\n# Result\n29.11 15:00 executor crashed\n')

    def test_ended_without_completion_is_unknown_once(self):
        hub = Hub()
        with rig(hub) as d:
            self.ended(d)
            ex.save_state({**ex.new_state('cmZ'), 'state': 'send_clicked', 'sendClickedAt': 'x', 'done': ['preflight', 'focus', 'locate', 'precheck']})
            go(); go()
            posts = [a for n, a in hub.calls if n == 'cs_task_complete']
            self.assertEqual(len(posts), 1)
            self.assertEqual(posts[0]['outcome'], 'UNKNOWN')
            self.assertEqual(posts[0]['result']['queueResult'], '29.11 15:00 executor crashed')
            self.assertEqual(posts[0]['result']['sendClickedAt'], 'x')

    def test_reported_or_running_or_fixture_is_left_alone(self):
        for status, state, source in (('blocked', {'reported': {'outcome': 'NOT_ATTEMPTED'}}, 'hub'),
                                      ('running', {}, 'hub'), ('done', {}, 'fixture')):
            hub = Hub()
            with rig(hub) as d:
                self.ended(d, status, source)
                ex.save_state({**ex.new_state('cmZ'), **state})
                go()
                self.assertNotIn('cs_task_complete', hub.names())

    def test_needs_spec_without_state_is_reconciled(self):
        hub = Hub()
        with rig(hub) as d:
            self.ended(d, 'needs-spec'); go()
            posts = [a for n, a in hub.calls if n == 'cs_task_complete']
            self.assertEqual((posts[0]['outcome'], posts[0]['result']['phase']), ('UNKNOWN', 'preflight'))


class RequeueTest(unittest.TestCase):
    def setup_ended(self, d, state):
        self.hub_first = None
        go()
        p = d / 'tasks/cs-cmA1.md'
        p.write_text(p.read_text().replace('status: ready', 'status: blocked').replace('attempts: 0', 'attempts: 1'))
        ex.save_state({**ex.new_state('cmA1'), **state})
        return p

    def test_not_attempted_task_is_claimed_again(self):
        hub = Hub([hub_task()])
        with rig(hub) as d:
            p = self.setup_ended(d, {'state': 'blocked', 'blockedPhase': 'focus', 'reported': {'outcome': 'NOT_ATTEMPTED'}})
            hub.calls.clear(); go()
            self.assertEqual(hub.names(), ['cs_tasks_list', 'cs_task_claim'])
            self.assertIn('status: ready', p.read_text()); self.assertIn('# Requeue', p.read_text())
            self.assertTrue((ex.STATE_DIR / 'cmA1.attempt-1.json').exists()); self.assertFalse(ex.state_file('cmA1').exists())

    def test_typed_clicked_or_other_outcomes_are_never_requeued(self):
        for state in ({'reported': {'outcome': 'NOT_ATTEMPTED'}, 'typed': True},
                      {'reported': {'outcome': 'NOT_ATTEMPTED'}, 'sendClickedAt': 'x'},
                      {'reported': {'outcome': 'UNKNOWN'}}):
            hub = Hub([hub_task()])
            with rig(hub) as d:
                p = self.setup_ended(d, state)
                hub.calls.clear(); go()
                self.assertNotIn('cs_task_claim', hub.names()); self.assertIn('status: blocked', p.read_text())

    def test_attempt_cap(self):
        hub = Hub([hub_task()])
        with rig(hub) as d:
            p = self.setup_ended(d, {'reported': {'outcome': 'NOT_ATTEMPTED'}})
            p.write_text(p.read_text().replace('attempts: 1', 'attempts: 3'))
            hub.calls.clear(); go()
            self.assertNotIn('cs_task_claim', hub.names())



class ClaimTokenTest(unittest.TestCase):
    def test_token_is_stored_privately_and_sent_with_every_report(self):
        hub = Hub([hub_task()])
        with rig(hub) as d:
            self.assertEqual(go(), 0)
            token_file = d / 'state' / 'cmA1.claim'
            self.assertEqual(token_file.read_text(), 'tok-cmA1')
            self.assertEqual(token_file.stat().st_mode & 0o777, 0o600)
            self.assertNotIn('tok-cmA1', (d / 'tasks' / 'cs-cmA1.md').read_text())
            ex.complete('cmA1', 'NOT_ATTEMPTED', {'phase': 'focus'}, 'screen busy')
            name, args = hub.calls[-1]
            self.assertEqual(name, 'cs_task_complete')
            self.assertEqual(args['claim_token'], 'tok-cmA1')

    def test_claim_without_a_token_is_not_queued(self):
        class NoToken(Hub):
            def __call__(self, name, args):
                r = super().__call__(name, args)
                if name == 'cs_task_claim': r.pop('claimToken')
                return r
        hub = NoToken([hub_task()])
        with rig(hub) as d:
            go()
            self.assertFalse((d / 'tasks' / 'cs-cmA1.md').exists())


if __name__ == '__main__':
    unittest.main()
