"""cs_reply_exec.py state machine against a fake Seller Central screen (no RDP, no network)."""
import contextlib, fcntl, hashlib, io, json, pathlib, tempfile, unittest
from unittest.mock import patch, MagicMock

import cs_reply_exec as ex

ORDER = '114-8686665-2821053'
BODY = 'Hello Sharon,\n\nThank you for your message. Each box holds 16 twin packs.\n\nBest regards,\nCustomer Service Team'
SEND = (1073, 649)
WRITE = (620, 643)
FIELD = (SEND[0] + ex.FIELD_FROM_SEND[0], SEND[1] + ex.FIELD_FROM_SEND[1])


class FakeScreen:
    """Just enough of the inbox: search, one thread, Write Message editor, clipboard."""

    def __init__(self, buyer='Sharon', order=ORDER, thread_extra='', mangle_paste=False, crlf=False,
                 send_shows_text=True, click_error_on_send=False):
        self.buyer, self.order, self.thread_extra = buyer, order, thread_extra
        self.mangle_paste, self.crlf, self.send_shows_text = mangle_paste, crlf, send_shows_text
        self.click_error_on_send = click_error_on_send
        self.clip = ''; self.focus = 'page'; self.field = ''; self.selection = ''
        self.editor = False; self.thread_open = False; self.sent = []; self.calls = []
        self.state_at_send_click = None

    def page(self):
        msgs = ['Nov 18, 2026 6:39 PM', 'Received only one box of 32.'] + [m for m in self.sent] + (
            [self.thread_extra] if self.thread_extra else [])
        return '\n'.join(['Salutem Solutions', 'United States', 'Messages', 'Search Results',
                          f'{self.buyer}', 'See all communication with this buyer', *msgs,
                          'Order ID', self.order, 'Refund Order'])

    def hands(self, *a):
        a = tuple(str(x) for x in a); self.calls.append(a)
        cmd = a[0]
        if cmd == 'shot':
            pathlib.Path(a[1]).write_bytes(b'png')
        elif cmd == 'click':
            pt = (int(a[1]), int(a[2]))
            if pt == ex.SEARCH_AT: self.focus = 'search'
            elif pt == ex.RESULT_AT: self.thread_open = True; self.focus = 'page'
            elif pt == WRITE: self.editor = True
            elif pt == FIELD and self.editor: self.focus = 'field'
            elif pt == SEND and self.editor:
                self.state_at_send_click = json.loads(ex.state_file(HUB).read_text())
                if self.click_error_on_send: raise ex.subprocess.CalledProcessError(1, 'xdotool')
                if self.send_shows_text: self.sent.append(self.field)
                self.field = ''; self.editor = False
            else: self.focus = 'page'
            self.selection = ''
        elif cmd == 'key':
            k = a[1]
            if k == 'ctrl+a': self.selection = self.field if self.focus == 'field' else (self.page() if self.focus == 'page' and self.thread_open else '')
            elif k == 'ctrl+c':
                if self.selection: self.clip = self.selection.replace('\n', '\r\n') if self.crlf else self.selection
            elif k == 'ctrl+v' and self.focus == 'field':
                self.field = self.clip.replace('Sharon', 'Sharron') if self.mangle_paste else self.clip
            elif k == 'Delete' and self.focus == 'field' and self.selection: self.field = ''
            elif k == 'ctrl+r': self.editor = False; self.thread_open = False
        return ''

    def clip_set(self, t): self.clip = t
    def clip_get(self): return self.clip

    def ocr_words(self, shot, region):
        words = []
        def add(text, x, y, w=40): words.append({'text': text, 'x': x - w // 2, 'y': y - 6, 'w': w, 'h': 12})
        if region == ex.SEARCH_BOX: add('Enter', 120, 224); add('Order', 160, 224); add('ID', 190, 224)
        if self.thread_open: add('communication', 560, 436, 90)
        if self.thread_open and not self.editor: add('Write', WRITE[0] - 22, WRITE[1]); add('Message', WRITE[0] + 22, WRITE[1])
        if self.editor: add('Send', SEND[0], SEND[1], 30); add('Resolve', 1000, 649); add('Case', 1030, 649, 20)
        x0, y0, x1, y1 = region
        return [w for w in words if x0 <= w['x'] + w['w'] // 2 <= x1 and y0 <= w['y'] + 6 <= y1]


HUB = 'cmtask123'


class ZoomedScreen(FakeScreen):
    """125% page zoom: search field and result row are elsewhere; found by their labels."""
    SEARCH, ROW = (262, 259), (225, 583)

    def hands(self, *a):
        if a[0] == 'click':
            x, y = int(a[1]), int(a[2]); self.raw.append((x, y))
            if 130 <= x <= 400 and 245 <= y <= 275: a = ('click', *ex.SEARCH_AT)    # zoomed search input
            elif 190 <= x <= 470 and 560 <= y <= 610: a = ('click', *ex.RESULT_AT)  # zoomed first row
            elif (x, y) in (ex.SEARCH_AT, ex.RESULT_AT): a = ('click', 1, 1)       # 100% points miss
        return super().hands(*a)

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw); self.raw = []

    def ocr_words(self, shot, region):
        words = [w for w in super().ocr_words(shot, region) if region != ex.SEARCH_BOX]
        def add(text, x, y, w=40): words.append({'text': text, 'x': x - w // 2, 'y': y - 6, 'w': w, 'h': 12})
        if region == ex.SEARCH_REGION: add('Enter', 220, 259); add('Order', 262, 259); add('ID', 300, 259, 20)
        if region == ex.LIST_REGION: add(self.buyer, 225, 583, 50)
        return words


class Rig(contextlib.ExitStack):
    def __init__(self, screen=None, exec_mode='live', body=BODY, buyer='Sharon', owner_active=False,
                 source='hub', tamper=False):
        super().__init__()
        self.screen = screen or FakeScreen()
        self.exec_mode, self.body, self.buyer, self.owner_active = exec_mode, body, buyer, owner_active
        self.source, self.tamper = source, tamper
        self.posts = []; self.queue = []; self.transport = None

    def __enter__(self):
        super().__enter__()
        d = pathlib.Path(self.enter_context(tempfile.TemporaryDirectory()))
        for name, val in [('ROOT', d), ('QUEUE', d / 'tasks'), ('STATE_DIR', d / 'state'), ('EVIDENCE', d / 'ev')]:
            self.enter_context(patch.object(ex, name, val))
        (d / 'tasks').mkdir(); (d / 'ev').mkdir()
        (d / 'body.txt').write_bytes(self.body.encode())
        sha = hashlib.sha256(self.body.encode()).hexdigest()
        if self.tamper: (d / 'body.txt').write_bytes((self.body + ' extra').encode())
        mode = f'exec_mode: {self.exec_mode}\n' if self.exec_mode else ''
        (d / 'tasks' / f'cs-{HUB}.md').write_text(
            f'---\nid: cs-{HUB}\nkind: cs-reply\nstatus: running\nhub_task_id: {HUB}\nhub_source: {self.source}\n'
            f'store_index: 1\norder_id: {ORDER}\nbuyer_name: "{self.buyer}"\nbody_sha256: {sha}\n'
            f'body_file: body.txt\n{mode}claimed_at: "2026-11-29T19:00:00Z"\n---\n# Цель\n')
        s = self.screen
        def session_free():
            if self.owner_active: raise ValueError('Windows session active or quser unavailable; no takeover')
            return 'USERNAME SESSIONNAME ID STATE\nadministrator 2 Disc'
        def hands(*a):
            if a[0] == 'up': self.transport = ex.OWNER
            if a[0] == 'down': self.transport = None
            return s.hands(*a)
        def focus(folder):
            p = folder / 'focus-0.png'; p.write_bytes(b'png'); return p
        for name, fn in [('hands', hands), ('clip_set', s.clip_set), ('clip_get', s.clip_get), ('ocr_words', s.ocr_words),
                         ('sleep', lambda x: None), ('session_free', session_free), ('lease_ok', lambda: True),
                         ('transport_owner', lambda: self.transport), ('direct_preflight', lambda: '{}'),
                         ('focus_window', focus), ('queue_task_running', lambda o: False),
                         ('mcp_call', lambda n, a: self.posts.append((n, a)) or {'ok': True, 'stage': 'x'}),
                         ('finish_queue', lambda ok, summary: self.queue.append((ok, summary)) or 'closed')]:
            self.enter_context(patch.object(ex, name, side_effect=fn))
        return self

    def step(self, *args):
        out = io.StringIO()
        with patch('sys.stdout', out):
            code = ex.main([HUB, *args])
        return code, json.loads(out.getvalue())

    def run_until(self, last, **extra):
        seq = ['preflight', 'focus', 'locate', 'precheck', 'fill', 'send', 'verify', 'report']
        res = []
        for s in seq[:seq.index(last) + 1]:
            args = [s] + (['--thread-reviewed'] if s == 'precheck' else []) + extra.get(s, [])
            res.append(self.step(*args))
        return res

    def journal(self):
        return json.loads(ex.state_file(HUB).read_text())


class SendDisabledBuildTest(unittest.TestCase):
    def test_default_build_never_clicks_send_even_in_live_mode(self):
        self.assertFalse(ex.SEND_ENABLED)
        with Rig() as r:
            r.run_until('fill')
            code, out = r.step('send')
            self.assertEqual(code, 3); self.assertIn('disabled', out['refused']); self.assertEqual(r.screen.sent, [])

    def test_no_caller_supplied_click_points(self):
        for flag in ('--field-at', '--write-at', '--send-at', '--search-at', '--result-at', '--neutral-at'):
            with self.assertRaises(SystemExit):
                ex.parse_args([HUB, 'fill', flag, '10,10'])

    def test_reported_attempt_cannot_send(self):
        with patch.object(ex, 'SEND_ENABLED', True), Rig() as r:
            r.run_until('fill')
            st = ex.load_state(HUB); st['report'] = {'outcome': 'FAILED'}; ex.save_state(st)
            code, out = r.step('send')
            self.assertEqual(code, 3); self.assertIn('already reported', out['refused']); self.assertEqual(r.screen.sent, [])


class LiveSendTest(unittest.TestCase):
    def setUp(self):
        p = patch.object(ex, 'SEND_ENABLED', True); p.start(); self.addCleanup(p.stop)

    def test_full_live_path_sends_once_and_reports_done(self):
        with Rig() as r:
            res = r.run_until('report')
            self.assertEqual([c for c, _ in res], [0] * 8, res)
            self.assertEqual(r.screen.sent, [BODY])
            self.assertTrue(r.screen.state_at_send_click['sendClickedAt'])  # durable BEFORE the click
            self.assertEqual(r.screen.state_at_send_click['state'], 'send_clicked')
            name, args = r.posts[-1]
            self.assertEqual((name, args['outcome']), ('cs_task_complete', 'DONE'))
            v = args['result']['sentVerification']
            self.assertEqual({k: v[k] for k in ('source', 'method', 'storeIndex', 'orderId', 'bodySha256',
                                                'sellerMessageVisible', 'processingResponse', 'afterReload')},
                             {'source': 'seller_central_screen', 'method': 'clipboard_read', 'storeIndex': 1,
                              'orderId': ORDER, 'bodySha256': hashlib.sha256(BODY.encode()).hexdigest(),
                              'sellerMessageVisible': True, 'processingResponse': False, 'afterReload': True})
            self.assertTrue(v['observedAt'].endswith('Z') and v['evidenceRef'])
            self.assertEqual(args['result']['phase'], 'verify')
            self.assertEqual(r.queue, [(True, r.queue[0][1])])
            self.assertFalse(any(c[0] == 'type' for c in r.screen.calls))  # paste only, never typed

    def test_send_is_refused_forever_after_click(self):
        with Rig() as r:
            r.run_until('send')
            code, out = r.step('send')
            self.assertEqual(code, 3); self.assertIn('never twice', out['refused'])
            st = r.journal(); st['state'] = 'filled'; st.pop('sendClickedAt'); ex.save_state(st)
            archived = ex.STATE_DIR / f'{HUB}.attempt-1.json'
            archived.write_text(json.dumps({'sendClickedAt': '2026-11-29T19:01:00Z'}))
            self.assertEqual(r.step('send')[0], 3)
            self.assertEqual(len(r.screen.sent), 1)

    def test_click_error_after_record_is_unknown_never_retried(self):
        with Rig(FakeScreen(click_error_on_send=True)) as r:
            res = r.run_until('send')
            self.assertEqual(res[-1][0], 4); self.assertIn('never send again', res[-1][1]['unknown'])
            self.assertEqual(r.step('send')[0], 3)
            r.step('report')
            self.assertEqual(r.posts[-1][1]['outcome'], 'UNKNOWN')

    def test_unverified_send_reports_unknown(self):
        with Rig(FakeScreen(send_shows_text=False)) as r:
            res = r.run_until('verify')
            self.assertEqual(res[-1][0], 2)
            r.step('report')
            self.assertEqual(r.posts[-1][1]['outcome'], 'UNKNOWN'); self.assertEqual(r.queue[-1][0], False)

    def test_crlf_clipboard_readback_matches(self):
        with Rig(FakeScreen(crlf=True)) as r:
            self.assertEqual(r.run_until('fill')[-1][0], 0)
            self.assertEqual(r.journal()['state'], 'filled')

    def test_out_of_order_steps_are_refused(self):
        with Rig() as r:
            self.assertEqual(r.step('focus')[0], 3)
            self.assertEqual(r.step('fill')[0], 3)
            self.assertEqual(r.step('send')[0], 3)
            self.assertEqual(r.step('verify')[0], 3)

    def test_concurrent_step_is_refused(self):
        with Rig() as r:
            ex.STATE_DIR.mkdir(parents=True, exist_ok=True)
            with open(ex.STATE_DIR / f'{HUB}.lock', 'a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                self.assertEqual(r.step('preflight')[0], 3)


class ModesTest(unittest.TestCase):
    def test_missing_exec_mode_is_dry_run_fill_then_clear(self):
        with Rig(exec_mode='', source='fixture') as r:
            res = r.run_until('fill')
            self.assertEqual(res[-1][0], 0); self.assertTrue(res[-1][1]['cleared'])
            self.assertEqual(r.journal()['state'], 'dry_run_complete'); self.assertEqual(r.screen.field, '')
            code, out = r.step('send'); self.assertEqual(code, 3)
            r.step('report')
            self.assertEqual(r.posts, []); self.assertEqual(r.queue[-1][0], True)  # fixture: hub not contacted
            self.assertEqual(r.screen.sent, [])

    def test_cli_dry_run_blocks_send_on_a_live_task(self):
        with patch.object(ex, 'SEND_ENABLED', True), Rig() as r:
            r.run_until('precheck')
            r.step('fill', '--dry-run')
            self.assertEqual(r.step('send')[0], 3)
            with Rig() as r2:
                r2.run_until('fill')
                code, out = r2.step('send', '--dry-run')
                self.assertEqual(code, 3); self.assertIn('dry-run', out['refused']); self.assertEqual(r2.screen.sent, [])

    def test_preflight_mode_sticks_for_later_steps(self):
        with Rig() as r:
            r.step('preflight', '--stop-before-send')
            for s in ('focus', 'locate'): r.step(s)
            r.step('precheck', '--thread-reviewed')
            self.assertTrue(r.step('fill')[1]['held'])
            self.assertEqual(r.step('send')[0], 3)

    def test_stop_before_send_holds_text_and_reports_failed_held(self):
        with Rig(exec_mode='stop-before-send') as r:
            res = r.run_until('fill')
            self.assertTrue(res[-1][1]['held']); self.assertEqual(r.screen.field, BODY)
            self.assertEqual(r.step('send')[0], 3)
            r.step('report')
            o = r.posts[-1][1]; self.assertEqual((o['outcome'], o['result']['phase'], o['result']['held']), ('FAILED', 'fill', True))


class SafeStopsTest(unittest.TestCase):
    def test_readback_mismatch_clears_field_and_blocks(self):
        with Rig(FakeScreen(mangle_paste=True)) as r:
            code, out = r.run_until('fill')[-1]
            self.assertEqual(code, 2); self.assertEqual(r.screen.field, '')
            self.assertEqual(r.journal()['state'], 'fill_failed')
            self.assertEqual(r.step('send')[0], 3)
            r.step('report'); o = r.posts[-1][1]
            self.assertEqual((o['outcome'], o['result']['phase']), ('FAILED', 'fill'))

    def test_wrong_buyer_or_order_blocks_locate_not_attempted(self):
        for screen in (FakeScreen(buyer='Mary'), FakeScreen(order='113-2368331-6725010'),
                       FakeScreen(thread_extra='Also order 113-2368331-6725010')):
            with Rig(screen) as r:
                code, out = r.run_until('locate')[-1]
                self.assertEqual(code, 2, out); self.assertIn('identity', out['blocked'])
                self.assertEqual(r.step('fill')[0], 3)
                r.step('report'); o = r.posts[-1][1]
                self.assertEqual((o['outcome'], o['result']['phase']), ('NOT_ATTEMPTED', 'locate'))
                self.assertFalse(any(c[0] == 'key' and c[1] == 'ctrl+v' and r.screen.focus == 'field' for c in r.screen.calls))

    def test_zoomed_layout_found_by_labels(self):
        with Rig(ZoomedScreen()) as r:
            code, out = r.run_until('locate')[-1]
            self.assertEqual(code, 0, out)
            self.assertNotIn(ex.SEARCH_AT, r.screen.raw); self.assertNotIn(ex.RESULT_AT, r.screen.raw)

    def test_first_name_match_is_accepted(self):
        with Rig(FakeScreen(buyer='Sharon'), buyer='Sharon Miller') as r:
            code, out = r.run_until('locate')[-1]
            self.assertEqual(code, 0); self.assertEqual(out['identity']['buyerMatch'], 'first-name')

    def test_already_present_text_is_never_sent_again(self):
        with Rig(FakeScreen(thread_extra=BODY)) as r:
            res = r.run_until('precheck')
            self.assertTrue(res[-1][1]['alreadySent'])
            self.assertEqual(r.step('fill')[0], 3); self.assertEqual(r.step('send')[0], 3)
            self.assertEqual(r.step('verify')[0], 0)
            r.step('report'); o = r.posts[-1][1]
            self.assertEqual(o['outcome'], 'FAILED'); self.assertTrue(o['result']['alreadyPresent'])
            self.assertEqual(r.screen.sent, [])

    def test_precheck_requires_thread_review(self):
        with Rig() as r:
            r.run_until('locate')
            code, out = r.step('precheck'); self.assertEqual(code, 2)
            self.assertIn('--thread-reviewed', out['blocked'])
            self.assertEqual(r.step('precheck', '--thread-reviewed')[0], 0)  # retry allowed before typing

    def test_owner_session_active_blocks_preflight_without_transport(self):
        with Rig(owner_active=True) as r:
            code, out = r.step('preflight'); self.assertEqual(code, 2)
            self.assertNotIn(('up',), r.screen.calls)
            r.step('report'); self.assertEqual(r.posts[-1][1]['outcome'], 'NOT_ATTEMPTED')
            self.assertEqual(r.posts[-1][1]['result']['phase'], 'preflight')

    def test_orphan_transport_stopped_running_one_refused(self):
        with Rig() as r:
            r.transport = 'vpsq-017-old'
            self.assertEqual(r.step('preflight')[0], 0)
            self.assertEqual([c[0] for c in r.screen.calls][:2], ['down', 'up'])
        with Rig() as r:
            r.transport = 'vpsq-018-live'
            with patch.object(ex, 'queue_task_running', side_effect=lambda o: True):
                code, out = r.step('preflight')
            self.assertEqual(code, 2); self.assertIn('no takeover', out['blocked']); self.assertEqual(r.screen.calls, [])

    def test_tampered_body_file_is_rejected(self):
        with Rig(tamper=True) as r:
            code, out = r.step('preflight'); self.assertEqual(code, 2)
            self.assertIn('not the approved one', out['blocked'])

    def test_phase_retry_limit(self):
        with Rig(FakeScreen(buyer='Mary')) as r:
            r.run_until('focus')
            codes = [r.step('locate')[0] for _ in range(4)]
            self.assertEqual(codes, [2, 2, 2, 3])


class HubClientTest(unittest.TestCase):
    def _resp(self, payload, sse=False, status=200):
        m = MagicMock(status_code=status)
        m.headers = {'content-type': 'text/event-stream' if sse else 'application/json'}
        m.json.return_value = payload
        m.text = 'event: message\ndata: ' + json.dumps(payload) + '\n\n'
        return m

    def test_parses_json_and_sse_and_errors_without_token(self):
        ok = {'jsonrpc': '2.0', 'id': 1, 'result': {'content': [{'type': 'text', 'text': '[{"id": "t1"}]'}], 'isError': False}}
        bad = {'jsonrpc': '2.0', 'id': 1, 'result': {'content': [{'type': 'text', 'text': 'Tool error: not QUEUED'}], 'isError': True}}
        with patch.object(ex, 'hub_token', return_value='SECRET-TOKEN'):
            for sse in (False, True):
                with patch.object(ex, 'http_post', return_value=self._resp(ok, sse)) as post:
                    self.assertEqual(ex.mcp_call('cs_tasks_list', {'store_index': 1, 'kind': 'SEND'}), [{'id': 't1'}])
                    kw = post.call_args.kwargs
                    self.assertEqual(kw['headers']['Accept'], 'application/json, text/event-stream')
                    self.assertEqual(kw['json']['method'], 'tools/call')
            for resp in (self._resp(bad), self._resp(ok, status=401)):
                with patch.object(ex, 'http_post', return_value=resp):
                    with self.assertRaises(ex.HubError) as e:
                        ex.mcp_call('cs_task_claim', {'task_id': 't1', 'vps': 'salutem-vps'})
                    self.assertNotIn('SECRET', str(e.exception))


if __name__ == '__main__':
    unittest.main()
