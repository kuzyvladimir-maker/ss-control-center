"""vps_queue.py: own-transport stop before lease release, ordering, cs-reply lint.
No systemd, RDP or network: a fake `systemctl` and fake ss_hands.sh stand in."""
import hashlib, json, os, pathlib, subprocess, sys, tempfile, time, unittest

HERE = pathlib.Path(__file__).parent
QUEUE = str(HERE / 'vps_queue.py')
LEASE = str(HERE / 'ss_screen_lease.py')
BODY = '\n'.join(['# Цель', 'x', '# Контекст', 'x', '# Шаги', '1. сделать', '# Критерий готовности', 'x',
                  '# Запрещено', 'x', '# Как отчитаться', 'x', ''])


class Env:
    def __init__(self, d):
        self.d = pathlib.Path(d)
        self.q = self.d / 'tasks'; self.q.mkdir()
        self.lease = self.d / 'lease'; self.lease.mkdir()
        self.bin = self.d / 'bin'; self.bin.mkdir()
        self.rdp = self.d / 'rdp-owner'     # exists = transport active, content = owner
        self.calls = self.d / 'hands.log'
        (self.bin / 'systemctl').write_text(
            '#!/bin/sh\nif [ -f "$FAKE_RDP" ]; then echo ActiveState=active; '
            'echo "Environment=SS_SCREEN_OWNER=$(cat "$FAKE_RDP")"; else echo ActiveState=inactive; echo Environment=; fi\n')
        (self.bin / 'systemctl').chmod(0o755)
        self.hands = self.d / 'hands.sh'
        self.hands.write_text(
            '#!/bin/bash\necho "$1 $SS_SCREEN_OWNER" >> "$FAKE_HANDS_LOG"\n'
            'if [ "$1" = down ]; then python3 "$LEASE_SCRIPT" check --owner "$SS_SCREEN_OWNER" || exit 75; rm -f "$FAKE_RDP"; fi\n')
        self.env = {**os.environ, 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'VPS_QUEUE_DIR': str(self.q),
                    'SS_SCREEN_LEASE_DIR': str(self.lease), 'VPS_QUEUE_LEASE_SCRIPT': LEASE,
                    'VPS_QUEUE_HANDS': str(self.hands), 'FAKE_RDP': str(self.rdp), 'FAKE_HANDS_LOG': str(self.calls),
                    'LEASE_SCRIPT': LEASE, 'VPS_QUEUE_DESK_GLOB': str(self.d / 'media/*.png'), 'VPS_QUEUE_WS': str(self.d)}

    def task(self, tid, **fm):
        fm = {'id': tid, 'status': 'ready', 'priority': '1', 'attempts': '0', **fm}
        head = '\n'.join(f'{k}: {v}' for k, v in fm.items())
        p = self.q / f'{tid}.md'; p.write_text(f'---\n{head}\n---\n{BODY}'); return p

    def q_(self, *a):
        return subprocess.run([sys.executable, QUEUE, *a], env=self.env, capture_output=True, text=True)

    def lease_(self, *a):
        return subprocess.run([sys.executable, LEASE, *a], env=self.env, capture_output=True, text=True)

    def owner(self):
        r = self.lease_('status'); return (json.loads(r.stdout) or {}).get('owner')


class DoneStopsOwnTransportTest(unittest.TestCase):
    def test_done_and_block_stop_own_transport_then_release(self):
        for cmd in ('done', 'block'):
            with tempfile.TemporaryDirectory() as d:
                e = Env(d); e.task('017-x')
                self.assertEqual(e.q_('claim', '017-x').returncode, 0)
                e.rdp.write_text('vpsq-017-x')               # executor ran ss_hands.sh up
                r = e.q_(cmd, '017-x', 'итог')
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertIn('own transport stopped', r.stdout)
                self.assertFalse(e.rdp.exists())
                self.assertIsNone(e.owner())
                self.assertIn('down vpsq-017-x', e.calls.read_text())

    def test_foreign_transport_is_never_stopped(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('018-y')
            e.q_('claim', '018-y'); e.rdp.write_text('cs-screen-worker')
            r = e.q_('done', '018-y', 'ok')
            self.assertIn('no own transport', r.stdout)
            self.assertTrue(e.rdp.exists()); self.assertFalse(e.calls.exists())
            self.assertIsNone(e.owner())

    def test_expired_own_lease_is_renewed_for_down(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('019-z'); e.q_('claim', '019-z'); e.rdp.write_text('vpsq-019-z')
            p = e.lease / 'owner.json'; x = json.loads(p.read_text()); x['expiresAt'] = 0; p.write_text(json.dumps(x))
            r = e.q_('block', '019-z', 'timeout')
            self.assertIn('own transport stopped', r.stdout); self.assertIsNone(e.owner())

    def test_reap_dead_queue_lease_stops_its_transport(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); p = e.task('020-dead'); e.q_('claim', '020-dead'); e.rdp.write_text('vpsq-020-dead')
            p.write_text(p.read_text().replace('status: running', 'status: blocked'))
            lp = e.lease / 'owner.json'; x = json.loads(lp.read_text()); x['expiresAt'] = 0; lp.write_text(json.dumps(x))
            self.assertEqual(e.q_('next').stdout.strip(), '{}')   # no ready tasks left, but lane reaped
            self.assertFalse(e.rdp.exists()); self.assertIsNone(e.owner())

    def test_running_task_lease_is_not_reaped(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('021-live'); e.q_('claim', '021-live'); e.rdp.write_text('vpsq-021-live')
            lp = e.lease / 'owner.json'; x = json.loads(lp.read_text()); x['expiresAt'] = 0; lp.write_text(json.dumps(x))
            e.q_('next')
            self.assertTrue(e.rdp.exists()); self.assertEqual(e.owner(), 'vpsq-021-live')


class OrderingTest(unittest.TestCase):
    def test_priority_deadline_id_and_not_before(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d)
            e.task('001-old', priority='1', deadline='"2026-11-13"')
            e.task('002-later', priority='1', deadline='"2026-12-01T00:00:00Z"')
            e.task('003-nodeadline', priority='1')
            self.assertEqual(json.loads(e.q_('next').stdout)['id'], '001-old')
            e.task('009-urgent', priority='0', deadline='"2026-12-05"', not_before=f'"{time.strftime("%Y")}-12-31T00:00:00Z"')
            self.assertEqual(json.loads(e.q_('next').stdout)['id'], '001-old')  # not_before in future
            e.task('010-urgent', priority='0', deadline='"2026-12-05"')
            self.assertEqual(json.loads(e.q_('next').stdout)['id'], '010-urgent')

    def test_existing_tasks_without_new_fields_and_bad_priority(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('004-legacy', topic='"telegram:-1:topic:2"', model='sonnet', priority='x')
            out = json.loads(e.q_('next').stdout)
            self.assertEqual((out['id'], out['kind'], out['model']), ('004-legacy', '', 'sonnet'))

    def test_any_lease_or_running_blocks_dispatch(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('005-a')
            e.lease_('acquire', '--owner', 'cs-screen-worker', '--mode', 'worker', '--seconds', '60')
            self.assertEqual(e.q_('next').stdout.strip(), '{}')

    def test_fresh_screenshots_delay_only_non_cs_reply(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); (e.d / 'media').mkdir(); (e.d / 'media/x.png').write_text('png')
            e.task('006-snapshot', priority='1')
            self.assertEqual(e.q_('next').stdout.strip(), '{}')
            body = e.d / 'body.txt'; body.write_bytes('Hello'.encode())
            e.task('cs-abc', kind='cs-reply', priority='0', hub_task_id='abc', order_id='114-1234567-1234567',
                   body_sha256=hashlib.sha256(b'Hello').hexdigest(), body_file='body.txt', store_index='1')
            self.assertEqual(json.loads(e.q_('next').stdout)['id'], 'cs-abc')


class CsReplyLintTest(unittest.TestCase):
    def test_cs_reply_requires_fields_and_matching_body(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); body = e.d / 'body.txt'; body.write_bytes(b'Hello')
            good = dict(kind='cs-reply', hub_task_id='abc', order_id='114-1234567-1234567',
                        body_sha256=hashlib.sha256(b'Hello').hexdigest(), body_file='body.txt', store_index='1')
            e.task('cs-abc', **good)
            r = e.q_('lint'); self.assertIn('cs-abc.md ready ok', r.stdout)
            e.task('cs-bad', **{**good, 'hub_task_id': 'bad', 'body_sha256': '0' * 64})
            e.task('cs-nof', kind='cs-reply')
            r = e.q_('lint')
            self.assertIn('хеш body_file не совпадает', r.stdout); self.assertIn('нет полей', r.stdout)
            st = {p.name: p.read_text() for p in e.q.glob('*.md')}
            self.assertIn('status: needs-spec', st['cs-bad.md']); self.assertIn('status: needs-spec', st['cs-nof.md'])
            self.assertIn('status: ready', st['cs-abc.md'])

    def test_other_kinds_lint_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('007-tiktok', kind='tiktok')
            self.assertIn('007-tiktok.md ready ok', e.q_('lint').stdout)

    def test_exact_id_path_wins_over_prefix(self):
        with tempfile.TemporaryDirectory() as d:
            e = Env(d); e.task('cs-ab'); e.task('cs-abc')
            self.assertEqual(e.q_('owner', 'cs-ab').stdout.strip(), 'vpsq-cs-ab')


if __name__ == '__main__':
    unittest.main()
