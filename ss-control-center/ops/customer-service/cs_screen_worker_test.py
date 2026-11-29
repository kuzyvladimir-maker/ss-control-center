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
 def test_delivery_failure_is_persisted_not_silenced(self):
  import tempfile,json
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  with tempfile.TemporaryDirectory() as d,patch.object(w,'notify_once',side_effect=TimeoutError()):
   w.notify_failure('SLA unreadable',Path(d))
   saved=json.loads((Path(d)/'notification.json').read_text())
   self.assertEqual(saved['state'],'unconfirmed');self.assertEqual(saved['error'],'TimeoutError')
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
  with patch.object(w,'STATE',Path(d)),patch.object(w,'transport_owner',side_effect=owner),patch.object(w,'run',side_effect=run),patch.object(w,'hands',side_effect=hands),patch.object(w,'session_free',return_value='USERNAME'),patch.object(w,'collect',side_effect=ValueError('stop after transport')),patch.object(w,'post',return_value={}),patch.object(w,'notify_failure'),patch.object(w,'queue_task_running',side_effect=lambda o:o=='vpsq-018-run'),patch.object(w.time,'sleep'):
   self.assertEqual(w.main(),1)
  return calls,runs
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
 def _focus(self,frames,run_dialog=True):
  import tempfile
  from pathlib import Path
  from unittest.mock import patch
  import cs_screen_worker as w
  calls=[];frames=list(frames)
  def ocr(path,box,psm=6):
   if box==w.RUN_DIALOG_BOX:return 'Run Type the name of a program, folder' if run_dialog else 'Seller Central'
   if box==w.FOCUS_ACCOUNT_BOX:return 'Salutem Solutions | United States' if cur[0]=='default' else 'Sign in'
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
 def test_default_front_but_unreadable_retries_without_new_tab(self):
  shot,calls=self._focus(['unknown_default','default'])
  self.assertEqual(len([c for c in calls if c==('key','super+r')]),1)
  self.assertEqual(len([c for c in calls if c==('key','ctrl+0')]),2)
 def test_gives_up_after_attempts(self):
  err,_=self._focus(['tiktok','tiktok','tiktok'])
  self.assertIn('Default Chrome profile not focused',str(err))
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
            w.wake_uia_page()
        read.assert_called_once_with(own_rdp=True)

    def test_wake_read_is_refused_without_the_collectors_own_transport(self):
        from unittest.mock import patch
        import cs_screen_worker as w
        import cs_uia_reader as reader
        with patch.object(reader, 'require_live_hours'), patch.object(w, 'transport_owner', return_value='vpsq-017'), \
             patch.object(w, 'session_free') as free:
            with self.assertRaisesRegex(ValueError, 'own RDP transport'):
                reader._guarded_ps(object(), 'x', own_rdp=True)
            free.assert_not_called()
