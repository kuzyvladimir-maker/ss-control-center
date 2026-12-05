import unittest
from cs_screen_worker import parse_metrics,parse_thread
class ScreenReadTest(unittest.TestCase):
 def test_metrics_not_summed(self):
  self.assertEqual(parse_metrics('Salutem Solutions | United States','Cases requiring attention 3 Response needed 2 Reported unresolved 1'),(2,1))
 def test_unknown_not_zero(self):
  for a,t in [('Salutem Solutions | United States','Response needed'),('Other shop','Response needed 0 Reported unresolved 0')]:
   with self.assertRaises(ValueError):parse_metrics(a,t)
 def test_full_identity_and_sla(self):
  t=parse_thread('Mary © See all communication with this buyer','Order ID 113-2368331-6725010','© Due: 44 mins')
  self.assertEqual(t['buyer'],'Mary');self.assertFalse(t['overSla'])
  self.assertTrue(parse_thread('Mary © See all communication','Order ID 113-2368331-6725010','Over SLA')['overSla'])
  for order,sla in [('113-2368331-67...','Due: 4 mins')]:
   with self.assertRaises(ValueError):parse_thread('Mary',order,sla)
class BadgeRegressionTest(unittest.TestCase):
 def test_both_formats_and_ocr_fallback(self):
  from cs_screen_worker import parse_sla,aggregate_sla
  self.assertTrue(parse_sla('© Over SLA'));self.assertFalse(parse_sla('© Due: 10 hrs'))
  self.assertFalse(parse_sla('© Due: 10 brs'));self.assertFalse(parse_sla('© Due: 9 brs'))
  self.assertIsNone(parse_sla('Due: unreadable'));self.assertIsNone(parse_sla('9 hrs'))
  row=parse_thread('Sharon © See all communication','114-8686665-2821053','© Due: 10 brs','Inquiry ... © Due: 10 hrs')
  self.assertFalse(row['overSla']);self.assertEqual(aggregate_sla([{'overSla':True},row],2),1)
 def test_unreadable_or_conflicting_sla_is_unknown_not_fatal(self):
  from cs_screen_worker import aggregate_sla
  for a,b in [('Open','???'),('Over SLA','Due: 10 hrs')]:
   row=parse_thread('Sharon','114-8686665-2821053',a,b)
   self.assertIsNone(row['overSla']);self.assertIsNone(aggregate_sla([{'overSla':True},row],2))
  self.assertIsNone(aggregate_sla([{'overSla':True}],2))
class PartialCycleTest(unittest.TestCase):
 def test_bad_identity_does_not_discard_second_branch(self):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch,MagicMock
  import cs_screen_worker as w
  def read(path,box,psm=6):
   if box[0]==190:return 'Salutem Solutions | United States'
   if box[0]==15:return 'Response needed 2 Reported unresolved 1'
   if box[0]==368:
    if path.name=='thread-0.png':raise ValueError('Bad first identity')
    return 'Sharon © See all communication'
   if box[0]==1110:return '114-8686665-2821053'
   return 'Due: 10 hrs'
  with tempfile.TemporaryDirectory() as d,patch.object(w,'hands'),patch.object(w.time,'sleep'),patch.dict('sys.modules',{'PIL':MagicMock()}),patch.object(w,'ocr',side_effect=read),patch.object(w,'run',return_value='top\ttext\n54\t2026\n345\t2026\n'),patch.object(w,'focus_default_profile'),patch.object(w,'frame_profile',return_value='default'):
   result=w.collect(Path(d));self.assertEqual(len(result['threads']),1)
   self.assertEqual(result['threads'][0]['buyer'],'Sharon');self.assertEqual(result['metrics']['responseNeeded'],2)
   self.assertIsNone(result['metrics']['overSla']);self.assertEqual(result['threadErrors'][0]['row'],0)

class NotificationTest(unittest.TestCase):
 def test_failed_screen_read_is_recorded_and_never_sent_to_the_owner(self):
  import tempfile,json
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  with tempfile.TemporaryDirectory() as d,patch.object(w,'notify_once') as send:
   w.notify_failure('SLA unreadable',Path(d))
   saved=json.loads((Path(d)/'notification.json').read_text())
   self.assertEqual(saved,{'state':'recorded','reason':'SLA unreadable'});send.assert_not_called()
 def test_new_episode_only_after_absence(self):
  from cs_screen_worker import arrival_keys
  k,s=arrival_keys(['order'],{});self.assertEqual(k['order'],'arrival:order')
  k,s=arrival_keys(['order'],s);self.assertEqual(k['order'],'arrival:order')
  _,s=arrival_keys([],s);k,s=arrival_keys(['order'],s)
  self.assertEqual(k['order'],'arrival:order:2')
 def test_ambiguous_publication_is_not_retried(self):
  import tempfile,json
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  with tempfile.TemporaryDirectory() as d, patch.object(w,'STATE',Path(d)), patch.object(w,'run',side_effect=TimeoutError()) as send:
   with self.assertRaises(TimeoutError):w.notify_once('arrival:order','card')
   w.notify_once('arrival:order','card')
   self.assertEqual(send.call_count,1)
   self.assertEqual(json.loads((Path(d)/'notifications.json').read_text())['arrival:order']['status'],'pending')
 def test_failure_same_reason_throttled(self):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  with tempfile.TemporaryDirectory() as d,patch.object(w,'STATE',Path(d)),patch.object(w,'run',return_value='{"ok":true,"messageId":"123"}') as send:
   w.notify_once('failure:a','error',7200);w.notify_once('failure:a','error',7200)
   w.notify_once('failure:b','other error',7200)
   self.assertEqual(send.call_count,2)

class TransportOwnershipTest(unittest.TestCase):
 def test_owner_from_unit_environment(self):
  from unittest.mock import patch,MagicMock
  import cs_screen_worker as w
  def show(out):return patch.object(w.subprocess,'run',return_value=MagicMock(stdout=out))
  with show('ActiveState=active\nEnvironment=SS_SCREEN_OWNER=vpsq-017-tiktok HOME=/root\n'):self.assertEqual(w.transport_owner(),'vpsq-017-tiktok')
  with show('ActiveState=inactive\nEnvironment=\n'):self.assertIsNone(w.transport_owner())
  with show('ActiveState=active\nEnvironment=\n'):self.assertEqual(w.transport_owner(),'')
 def test_orphan_rule(self):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  with tempfile.TemporaryDirectory() as d,patch.object(w,'QUEUE',Path(d)):
   Path(d,'017-x.md').write_text('---\nid: 017-x\nstatus: blocked\n---\n')
   Path(d,'018-y.md').write_text('---\nid: 018-y\nstatus: running\n---\n')
   self.assertEqual(w.transport_decision(None),'none')
   self.assertEqual(w.transport_decision('cs-screen-worker'),'stop-own')
   self.assertEqual(w.transport_decision('vpsq-017-x'),'stop-orphan')
   self.assertEqual(w.transport_decision('vpsq-404-gone'),'stop-orphan')
   self.assertEqual(w.transport_decision('adhoc-agent'),'stop-orphan')
   self.assertEqual(w.transport_decision('vpsq-018-y'),'refuse')
   self.assertEqual(w.transport_decision(''),'refuse')
 def _main(self,owners,down_stops=True):
  """Run main() with a scripted transport owner sequence; return (hands calls, run calls)."""
  import tempfile
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  seq=list(owners);calls=[];runs=[]
  def owner():return seq.pop(0) if len(seq)>1 else seq[0]
  def run(args,**kw):runs.append([str(a) for a in args]);return '{}'
  def hands(*a):
   calls.append(a)
   if a[0]=='down' and down_stops:seq[:]=[None]
   return ''
  d=tempfile.mkdtemp()
  with patch('vps_queue_priority.yield_to_customer_replies', return_value=False), patch.object(w,'STATE',Path(d)),patch.object(w,'transport_owner',side_effect=owner),patch.object(w,'run',side_effect=run),patch.object(w,'hands',side_effect=hands),patch.object(w,'session_free',return_value='USERNAME'),patch.object(w,'collect',side_effect=ValueError('stop after transport')),patch.object(w,'post',return_value={}),patch.object(w,'notify_failure'),patch.object(w,'queue_task_running',side_effect=lambda o:o=='vpsq-018-run'),patch.object(w.time,'sleep'):
   self.assertEqual(w.main(),1)
  return calls,runs
 def test_approved_reply_defers_scan_before_acquiring_the_screen(self):
  from unittest.mock import patch
  import cs_screen_worker as w
  with patch('vps_queue_priority.yield_to_customer_replies', return_value=True), patch.object(w,'run') as run:
   self.assertEqual(w.main(), 0)
   run.assert_not_called()
 def released(self,runs):return any('release' in r for r in runs)
 def test_own_leftover_and_orphan_are_stopped_then_cycle_continues(self):
  for leftover in ('cs-screen-worker','vpsq-017-blocked'):
   calls,runs=self._main([leftover])
   self.assertEqual(calls[0],('down',));self.assertIn(('up',),calls);self.assertTrue(self.released(runs))
 def test_foreign_running_transport_refused_and_lease_released(self):
  calls,runs=self._main(['vpsq-018-run'])
  self.assertEqual(calls,[]);self.assertTrue(self.released(runs))
 def test_own_transport_still_up_keeps_lease_for_next_cycle(self):
  calls,runs=self._main([None,'cs-screen-worker'],down_stops=False)
  self.assertIn(('up',),calls);self.assertIn(('down',),calls);self.assertFalse(self.released(runs))
class ProfileFocusTest(unittest.TestCase):
 def _focus(self,frames,run_dialog=True,address='sellercentral.amazon.com/messaging/inbox?fi=responseNeeded'):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  calls=[];frames=list(frames)
  def ocr(path,box,psm=6):
   if box==w.RUN_DIALOG_BOX:return 'Run Type the name of a program, folder' if run_dialog else 'Seller Central'
   if box==w.FOCUS_ACCOUNT_BOX:return 'Salutem Solutions | United States' if cur[0]=='default' else 'Sign in'
   if box==w.URL_BAR_BOX:return address
   return 'Sign in Enter mobile number' if cur[0]=='signin' else ''
  cur=['x']
  def frame(p):
   f=frames.pop(0);cur[0]=f;return 'default' if f in('default','signin','unknown_default') else f
  with tempfile.TemporaryDirectory() as d,patch.object(w,'ocr',side_effect=ocr),patch.object(w,'frame_profile',side_effect=frame),patch.object(w.time,'sleep'):
   try:return w.focus_default_profile(Path(d),hands_fn=lambda *a:calls.append(a)),calls
   except ValueError as e:return e,calls
 def test_tiktok_in_front_then_default_after_run_command(self):
  shot,calls=self._focus(['tiktok','default'])
  self.assertTrue(str(shot).endswith('focus-1.png'))
  typed=[c for c in calls if c[0]=='type']
  self.assertEqual(typed[0][1],'chrome --profile-directory=Default '+__import__('cs_screen_worker').URL)
  self.assertFalse(any('pass' in str(c).lower() for c in calls))
 def test_no_run_dialog_never_types_uses_alt_tab(self):
  shot,calls=self._focus(['tiktok','default'],run_dialog=False)
  self.assertFalse(any(c[0]=='type' for c in calls));self.assertIn(('key','alt+Tab'),calls)
 def test_signed_out_default_profile_fails_without_typing_credentials(self):
  err,calls=self._focus(['signin'])
  self.assertIsInstance(err,ValueError);self.assertIn('credentials are never typed',str(err))
  self.assertEqual([c for c in calls if c[0]=='type'],[('type','chrome --profile-directory=Default '+__import__('cs_screen_worker').URL)])
 def test_unopened_default_tab_with_unreadable_address_cannot_pass(self):
  err,calls=self._focus(['default']*3,run_dialog=False,address='')
  self.assertIsInstance(err,ValueError)
  self.assertFalse(any(c[0]=='type' for c in calls))
 def test_default_front_but_unreadable_retries_without_new_tab(self):
  shot,calls=self._focus(['unknown_default','default'])
  self.assertEqual(len([c for c in calls if c==('key','super+r')]),1)
  self.assertEqual(len([c for c in calls if c==('key','ctrl+0')]),2)
 def test_gives_up_after_attempts(self):
  err,_=self._focus(['tiktok','tiktok','tiktok'])
  self.assertIn('Default Chrome profile not focused',str(err))
 def test_focus_account_box_covers_left_shifted_header(self):
  import cs_screen_worker as w
  self.assertLessEqual(w.FOCUS_ACCOUNT_BOX[0],100)
 def test_blank_initial_run_ocr_reprobes_and_unopened_case_lobby_retries_run(self):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  calls=[];run_probes=['','Run Type the name of a program']
  def ocr(path,box,psm=6):
   if box==w.RUN_DIALOG_BOX:return run_probes.pop(0) if run_probes else 'Run Type the name of a program'
   if box==w.FOCUS_ACCOUNT_BOX:return 'Salutem Solutions | United States'
   if box==w.URL_BAR_BOX:return 'sellercentral.amazon.com/messaging/inbox?fi=responseNeeded'
   return ''
  with tempfile.TemporaryDirectory() as d,patch.object(w,'TAB_OPENED',False),patch.object(w,'ocr',side_effect=ocr),patch.object(w,'frame_profile',return_value='default'),patch.object(w.time,'sleep'):
   shot=w.focus_default_profile(Path(d),hands_fn=lambda *a:calls.append(a))
   self.assertTrue(w.TAB_OPENED);self.assertTrue(str(shot).endswith('focus-0.png'))
  self.assertEqual([c for c in calls if c[0]=='type'],[('type','chrome --profile-directory=Default '+w.URL)])
  # If Run stays blank on attempt 0 and Default is sitting on /cu/case-lobby, attempt 1 must open Run instead of accepting /cu/case-lobby.
  calls=[];run_probes=['','','Run Type the name of a program']
  urls=['sellercentral.amazon.com/cu/case-lobby','sellercentral.amazon.com/messaging/inbox?fi=responseNeeded']
  def ocr_lobby(path,box,psm=6):
   if box==w.RUN_DIALOG_BOX:return run_probes.pop(0)
   if box==w.FOCUS_ACCOUNT_BOX:return 'Salutem Solutions | United States'
   if box==w.URL_BAR_BOX:return urls.pop(0)
   return ''
  with tempfile.TemporaryDirectory() as d,patch.object(w,'TAB_OPENED',False),patch.object(w,'ocr',side_effect=ocr_lobby),patch.object(w,'frame_profile',return_value='default'),patch.object(w.time,'sleep'):
   shot=w.focus_default_profile(Path(d),hands_fn=lambda *a:calls.append(a))
   self.assertTrue(w.TAB_OPENED);self.assertTrue(str(shot).endswith('focus-1.png'))
  self.assertEqual(len([c for c in calls if c==('key','super+r')]),2)
 def test_frame_colour(self):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch,MagicMock
  import cs_screen_worker as w
  def img(rgb):
   m=MagicMock();m.convert.return_value.getpixel.return_value=rgb;return m
  for rgb,want in [((214,231,255),'default'),((255,222,239),'tiktok'),((240,240,240),'unknown')]:
   pil=MagicMock();pil.Image.open.return_value=img(rgb)
   with patch.dict('sys.modules',{'PIL':pil,'PIL.Image':pil.Image}):self.assertEqual(w.frame_profile('x.png'),want)
if __name__=='__main__':unittest.main()


class UiaCollectorTest(unittest.TestCase):
    def collect(self, folder, inboxes, thread_results):
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader

        def focus(folder, *, normalize_zoom):
            self.assertFalse(normalize_zoom)
            w.TAB_OPENED = True
            return folder/'focus.png'

        def close_tab(**kwargs):
            w.TAB_OPENED = False
            return True

        with patch.dict(w.os.environ, CS_SCREEN_READER='uia'), patch.object(w, 'TAB_OPENED', False), \
             patch.object(w, 'focus_default_profile', side_effect=focus), \
             patch.object(w, 'hands') as self.hands, patch.object(w, 'close_own_tab', side_effect=close_tab) as self.close_tab, \
             patch.object(w, 'start_uia_rdp') as self.start_rdp, patch.object(w, 'stop_uia_rdp') as self.stop_rdp, \
             patch.object(w, 'verify_uia_screen'), patch.object(w, 'transport_owner', return_value=None), \
             patch.object(w, 'wake_uia_page') as self.wake, \
             patch.object(reader, 'read_inbox', side_effect=inboxes), \
             patch.object(reader, 'read_thread', side_effect=thread_results) as self.read_thread, \
             patch.object(w.time, 'sleep'):
            return w.collect(folder)

    def fixture(self, count=5, active=0):
        import copy
        from cs_uia_reader_test import INBOX, ROW, THREAD
        inbox = copy.deepcopy(INBOX)
        inbox['counters'].update(attention=count, responseNeeded=count)
        inbox['rows'] = []
        threads = []
        for i in range(count):
            row = copy.deepcopy(ROW)
            row.update(buyer=f'Buyer {i}', active=(i == active), overSla=(i % 2 == 0))
            row['rect'].update(y=400+50*i)
            inbox['rows'].append(row)
            threads.append(dict(THREAD, buyer=row['buyer'], order=f'000-0000000-{i:07}'))
        return inbox, threads

    def test_all_five_rows_and_existing_snapshot_contract(self):
        import json
        import tempfile
        from pathlib import Path
        from unittest.mock import call

        inboxes = [self.fixture()[0]]
        for i in range(5):
            if i:
                inboxes.append(self.fixture(active=i)[0])  # Active selection after row click.
            inboxes.append(self.fixture(active=i)[0])  # Stability confirmation after reading.
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            result = self.collect(folder, inboxes, self.fixture()[1])
            self.assertEqual(result, json.loads((folder/'snapshot.json').read_text()))
        self.assertEqual(result['metrics'], dict(unread=None, responseNeeded=5, overSla=3, reportedUnresolved=0))
        self.assertEqual(len(result['threads']), 5)
        self.assertEqual(result['threadErrors'], [])
        clicks = [invocation for invocation in self.hands.call_args_list if invocation.args[0] == 'click']
        self.assertEqual(clicks, [call('click', '250', str(y)) for y in (470, 520, 570, 620)])
        self.close_tab.assert_called_once()

    def test_zero_is_a_complete_snapshot_with_no_thread_clicks(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as directory:
            result = self.collect(Path(directory), [self.fixture(count=0)[0]], [])
        self.assertEqual(result['metrics']['responseNeeded'], 0)
        self.assertEqual(result['threads'], [])
        self.read_thread.assert_not_called()
        self.hands.assert_not_called()

    def test_no_snapshot_if_row_coverage_unproven(self):
        import tempfile
        from pathlib import Path

        for message, change in (
            ('count', lambda inbox: inbox['rows'].pop()),
            ('pagination', lambda inbox: inbox['pagination'].update(hasNext=True)),
            ('visible hit target', lambda inbox: inbox['rows'][-1]['rect'].update(offscreen=True, centerHitsRow=False)),
            ('ambiguous', lambda inbox: inbox['rows'][1].update(inbox['rows'][0])),
        ):
            inbox, threads = self.fixture()
            change(inbox)
            with self.subTest(reason=message), tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                with self.assertRaisesRegex(ValueError, message):
                    self.collect(folder, [inbox], threads)
                self.assertFalse((folder/'snapshot.json').exists())
                self.read_thread.assert_not_called()
                self.hands.assert_not_called()
                self.close_tab.assert_called_once()

    def test_no_snapshot_on_wrong_buyer_duplicate_order_or_stale_selection(self):
        import tempfile
        from pathlib import Path

        for message in ('buyer does not match', 'Duplicate UIA order', 'did not become active', 'row changed'):
            inbox, threads = self.fixture(count=2)
            selected, _ = self.fixture(count=2, active=1)
            inboxes = [inbox, inbox, selected, selected]
            if message == 'buyer does not match':
                threads[0]['buyer'] = 'Other buyer'
            elif message == 'Duplicate UIA order':
                threads[1]['order'] = threads[0]['order']
            elif message == 'did not become active':
                inboxes[2] = inbox
            else:
                inboxes[1] = selected
            with self.subTest(reason=message), tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                with self.assertRaisesRegex(ValueError, message):
                    self.collect(folder, inboxes, threads)
                self.assertFalse((folder/'snapshot.json').exists())
                self.close_tab.assert_called_once()


class UiaWakeTest(unittest.TestCase):
    def test_wake_read_uses_own_rdp_and_never_fails_the_cycle(self):
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader
        with patch.object(reader, 'read_inbox', side_effect=ValueError('UIA refused: seller_document')) as read:
            self.assertEqual(w.wake_uia_page(), 'UIA refused: seller_document')
        # The first request may only build Chrome's tree: exactly one more read, both connected.
        self.assertEqual([c.kwargs for c in read.call_args_list], [dict(own_rdp=True)] * 2)

    def test_wake_outcome_is_recorded_without_page_text(self):
        import json
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader
        for effect, want in ((None, 'read'), (ValueError('UIA refused: page_layout'), 'UIA refused: page_layout'),
                             (ValueError('UIA result invalid: row text Buyer Name'), 'failed')):
            with self.subTest(want=want), tempfile.TemporaryDirectory() as directory, \
                 patch.object(reader, 'read_inbox', side_effect=effect, return_value={'rows': []}):
                self.assertEqual(w.wake_uia_page(Path(directory)), want)
                self.assertEqual(json.loads((Path(directory)/'uia-wake.json').read_text())['outcome'], want)


class UiaZoomFitTest(unittest.TestCase):
    """Live 2026-11-29: at the calibrated 75% zoom rows 4-5 of 5 were offscreen, so no cycle could
    click them. The connected wake reads zoom the browser out until every row centre hits."""

    def inbox(self, clickable):
        from cs_uia_reader_test import ROW
        import copy
        rows = []
        for i in range(5):
            row = copy.deepcopy(ROW)
            row.update(buyer=f'Buyer {i}', active=(i == 0))
            hit = i < clickable or i == 0
            row['rect'].update(offscreen=not hit, centerHitsRow=hit)
            rows.append(row)
        return {'rows': rows}

    def run_wake(self, inboxes, in_front=True):
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader
        with tempfile.TemporaryDirectory() as directory, patch.object(w, 'ZOOM_CHANGED', False), \
             patch.object(reader, 'read_inbox', side_effect=inboxes) as read, \
             patch.object(w, 'hands') as hands, patch.object(w.time, 'sleep'), \
             patch.object(w, 'activate_own_window', side_effect=lambda f, label: (f/label) if in_front else None):
            import json
            outcome = w.wake_uia_page(Path(directory))
            record = json.loads((Path(directory)/'uia-wake.json').read_text())
            return outcome, record, [c.args for c in hands.call_args_list if c.args[0] == 'key'], \
                read.call_count, w.ZOOM_CHANGED

    def test_zooms_out_one_step_at_a_time_until_every_row_is_clickable(self):
        outcome, record, keys, reads, changed = self.run_wake([self.inbox(3), self.inbox(4), self.inbox(5)])
        self.assertEqual((outcome, reads, changed), ('read', 3, True))
        self.assertEqual(keys, [('key', 'ctrl+minus')] * 2)
        self.assertEqual([a['clickable'] for a in record['attempts']], [False, False, True])
        self.assertNotIn('Buyer', json_dump(record))

    def test_no_zoom_when_rows_already_fit_or_read_refused(self):
        outcome, _, keys, reads, changed = self.run_wake([self.inbox(5)])
        self.assertEqual((outcome, keys, reads, changed), ('read', [], 1, False))
        outcome, _, keys, reads, changed = self.run_wake([ValueError('UIA refused: counters')] * 2)
        self.assertEqual((outcome, keys, reads, changed), ('UIA refused: counters', [], 2, False))

    def test_zoom_is_bounded_and_needs_our_tab_in_front(self):
        import cs_screen_worker as w
        _, _, keys, reads, _ = self.run_wake([self.inbox(1)] * 10)
        self.assertEqual((len(keys), reads), (w.UIA_ZOOM_OUT_MAX, w.UIA_ZOOM_OUT_MAX + 1))
        _, _, keys, reads, changed = self.run_wake([self.inbox(1)], in_front=False)
        self.assertEqual((keys, reads, changed), ([], 1, False))

    def test_close_restores_calibrated_zoom_before_closing_only_our_tab(self):
        from pathlib import Path
        from unittest.mock import patch
        import cs_screen_worker as w
        for in_front, want in ((True, [('key', 'ctrl+0')] + [('key', 'ctrl+minus')] * 3 + [('key', 'ctrl+w')]),
                               (False, [])):
            with self.subTest(in_front=in_front), patch.object(w, 'TAB_OPENED', True), \
                 patch.object(w, 'ZOOM_CHANGED', True), patch.object(w, 'hands') as hands, \
                 patch.object(w.time, 'sleep'), patch.object(w, 'own_tab_in_front', return_value=in_front), \
                 patch.object(w, 'activate_own_window', return_value=Path('/x.png') if in_front else None):
                self.assertEqual(w.close_own_tab(folder=Path('/nonexistent')), in_front)
                self.assertEqual([c.args for c in hands.call_args_list if c.args[0] == 'key'], want)
                self.assertEqual(w.ZOOM_CHANGED, not in_front)

    def test_collector_takes_a_new_screen_baseline_after_zooming(self):
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader

        def wake(folder):
            w.ZOOM_CHANGED = True
            return 'read'
        seen = []
        tests = UiaCollectorTest()
        inboxes = [tests.fixture(count=2)[0], tests.fixture(count=2)[0],
                   tests.fixture(count=2, active=1)[0], tests.fixture(count=2, active=1)[0]]
        with tempfile.TemporaryDirectory() as directory, patch.object(w, 'ZOOM_CHANGED', False), \
             patch.object(w, 'TAB_OPENED', False), \
             patch.object(w, 'focus_default_profile', side_effect=lambda f, **k: (setattr(w, 'TAB_OPENED', True), f/'focus.png')[1]), \
             patch.object(w, 'hands'), patch.object(w, 'close_own_tab', return_value=True), \
             patch.object(w, 'activate_own_window', side_effect=lambda f, label: f/(label+'-active.png')), \
             patch.object(w, 'start_uia_rdp'), patch.object(w, 'stop_uia_rdp'), patch.object(w, 'transport_owner', return_value=None), \
             patch.object(w, 'verify_uia_screen', side_effect=lambda before, now: seen.append(before.name)), \
             patch.object(w, 'wake_uia_page', side_effect=wake), patch.object(reader, 'read_inbox', side_effect=inboxes), \
             patch.object(reader, 'read_thread', side_effect=tests.fixture(count=2)[1]), patch.object(w.time, 'sleep'):
            w.collect_uia(Path(directory))
        self.assertEqual(seen, ['uia-zoomed-active.png'])


class UiaActivateTest(unittest.TestCase):
    """Live 2026-11-29: after a connected read the reader task's console had taken the foreground."""

    def run_activate(self, shots, gap_empty=True, url='sellercentral.amazon.com/messaging/inbox?fi=x', frame='unknown'):
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import cs_screen_worker as w
        with tempfile.TemporaryDirectory() as directory, patch.object(w, 'hands') as hands, \
             patch.object(w.time, 'sleep'), patch.object(w, 'own_tab_in_front', side_effect=shots), \
             patch.object(w, 'tab_strip_gap_empty', return_value=gap_empty), \
             patch.object(w, 'frame_profile', return_value=frame), patch.object(w, 'ocr', return_value=url):
            result = w.activate_own_window(Path(directory), 'probe')
            return None if result is None else result.name, [c.args for c in hands.call_args_list if c.args[0] == 'click']

    def test_active_window_needs_no_click(self):
        self.assertEqual(self.run_activate([True]), ('probe.png', []))

    def test_inactive_window_is_activated_on_the_empty_tab_strip_only(self):
        self.assertEqual(self.run_activate([False, True]), ('probe-active.png', [('click', '1210', '20')]))
        self.assertEqual(self.run_activate([False, False]), (None, [('click', '1210', '20')]))
        for kwargs in (dict(gap_empty=False), dict(url='sellercentral.amazon.com/home'), dict(frame='tiktok')):
            with self.subTest(**kwargs):
                self.assertEqual(self.run_activate([False], **kwargs), (None, []))

    def test_gap_check_rejects_a_tab_in_the_drag_area(self):
        import tempfile
        from pathlib import Path
        import cs_screen_worker as w
        try:
            from PIL import Image, ImageDraw
        except ImportError:
            self.skipTest('Pillow unavailable')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'s.png'
            image = Image.new('RGB', (1366, 768), (223, 231, 245))
            image.save(path)
            self.assertTrue(w.tab_strip_gap_empty(path))
            ImageDraw.Draw(image).text((1185, 12), 'Am', fill='black')
            image.save(path)
            self.assertFalse(w.tab_strip_gap_empty(path))


def json_dump(value):
    import json
    return json.dumps(value)


class ReviewCardTest(unittest.TestCase):
    def test_cards_go_to_the_hub_only_never_to_telegram_or_the_retired_receipt(self):
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import cs_screen_worker as w
        payload = {'observedAt': 'now', 'evidenceRef': 'ref', 'threads': [
            {'order': '000-0000000-0000001', 'buyer': 'A', 'overSla': True},
            {'order': '000-0000000-0000002', 'buyer': 'B', 'overSla': None}]}
        keys = {'000-0000000-0000001': 'arrival:1', '000-0000000-0000002': 'arrival:2:2'}
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(w, 'post', side_effect=lambda body, endpoint: {'cardId': body['requestId']}) as post, \
             patch.object(w, 'notify_once') as notify, patch.object(w, 'run') as run:
            w.post_review_cards(payload, keys, Path(directory))
            self.assertEqual(len(list(Path(directory).glob('card-*.json'))), 2)
        self.assertEqual([(c.args[0]['requestId'], c.args[1]) for c in post.call_args_list],
                         [('arrival:1', 'screen-review'), ('arrival:2:2', 'screen-review')])
        self.assertEqual(post.call_args_list[1].args[0]['facts'][1]['value'], 'Не проверено')
        notify.assert_not_called()
        run.assert_not_called()
        self.assertFalse(hasattr(w, 'mark_published'))


class UiaScreenCompareTest(unittest.TestCase):
    def test_reconnect_waits_for_the_original_image_without_clicking(self):
        from unittest.mock import call, patch
        import cs_screen_worker as w
        mismatch = ValueError('UIA screen changed during RDP reconnect')
        with patch.object(w, 'hands') as hands, patch.object(w, 'transport_owner', return_value=w.OWNER), \
                patch.object(w.time, 'sleep'), patch.object(w, 'verify_uia_screen', side_effect=[mismatch, None]) as verify:
            w.wait_for_reconnected_screen('original', 'reconnected')
            self.assertEqual(verify.call_args_list, [call('original', 'reconnected')] * 2)
            self.assertEqual(hands.call_args_list, [call('shot', 'reconnected')] * 2)

    def test_reconnect_refuses_a_persistently_different_screen_or_lost_transport(self):
        from unittest.mock import patch
        import cs_screen_worker as w
        for owner, expected, shots in [(w.OWNER, 'screen changed', 5), ('other', 'lost its RDP', 1)]:
            with self.subTest(owner=owner), patch.object(w, 'hands') as hands, \
                    patch.object(w, 'transport_owner', return_value=owner), patch.object(w.time, 'sleep'), \
                    patch.object(w, 'verify_uia_screen', side_effect=ValueError('UIA screen changed during RDP reconnect')):
                with self.assertRaisesRegex(ValueError, expected):
                    w.wait_for_reconnected_screen('original', 'reconnected')
                self.assertEqual(hands.call_count, shots)
                self.assertTrue(all(c.args == ('shot', 'reconnected') for c in hands.call_args_list))

    def shots(self, directory, *changes):
        from PIL import Image, ImageDraw
        before, after = directory/'before.png', directory/'after.png'
        Image.new('RGB', (1366, 768), 'white').save(before)
        image = Image.new('RGB', (1366, 768), 'white')
        for change in changes:
            ImageDraw.Draw(image).rectangle(change, fill='black')
        image.save(after)
        return before, after

    def test_taskbar_clock_change_is_ignored_page_change_is_not(self):
        import tempfile
        from pathlib import Path
        import cs_screen_worker as w
        try:
            import PIL  # noqa: F401
        except ImportError:
            self.skipTest('Pillow unavailable')
        with tempfile.TemporaryDirectory() as directory:
            w.verify_uia_screen(*self.shots(Path(directory), (1280, 735, 1330, 760)))  # tray clock
            with self.assertRaisesRegex(ValueError, 'screen changed'):
                w.verify_uia_screen(*self.shots(Path(directory), (200, 700, 220, 727)))  # page bottom edge
            w.verify_uia_screen(*self.shots(Path(directory), (1189, 185, 1198, 194)))  # animated indicator dot
            # Live pair 2026-11-29: the dot plus two 2-pixel flickers far apart.
            w.verify_uia_screen(*self.shots(Path(directory), (1189, 185, 1198, 194), (1325, 355, 1326, 355),
                                            (1325, 415, 1326, 415)))
            for changes in (((140, 340, 240, 420),), ((1189, 185, 1189, 215),), ((10, 10, 40, 20),),
                            ((100, 100, 110, 110), (112, 100, 122, 110), (124, 100, 134, 110)),  # one wide spot
                            tuple((30 * i, 300, 30 * i + 9, 309) for i in range(10))):  # too many pixels
                with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, 'screen changed'):
                    w.verify_uia_screen(*self.shots(Path(directory), *changes))
        self.assertEqual(sorted(w.screen_change_clusters([(0, 0), (3, 3), (20, 20)])), [(0, 0, 4, 4), (20, 20, 21, 21)])

    def test_wake_read_is_refused_without_the_collectors_own_transport(self):
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader
        with patch.object(w, 'transport_owner', return_value='vpsq-017'), \
             patch.object(w, 'session_free') as free:
            with self.assertRaisesRegex(ValueError, 'own RDP transport'):
                reader._guarded_ps(object(), 'x', own_rdp=True)
            free.assert_not_called()
