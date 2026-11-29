import base64
import importlib.util
from pathlib import Path
import unittest
s=importlib.util.spec_from_file_location('source',Path(__file__).with_name('cs_mail_unanswered.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
ORDER='112-0621311-3138660'
def msg(role='buyer',order=ORDER,date='2026-11-14T14:00:00+00:00',thread='abcd0011',id='one'):
    return dict(id=id,thread=thread,date=date,sender=role,buyer='Buyer',subject='Question',order=order,text='Message text')
class HistoryTest(unittest.TestCase):
    def test_exact_order_association_not_buyer_name(self):
        rows=m.build_threads('account',[msg(),msg('seller',order='111-1111111-1111111',id='two')],set())
        self.assertEqual(len(rows),2);self.assertEqual(next(r for r in rows if r['order']==ORDER)['status'],'awaiting_reply')
    def test_reply_and_followup_preserve_history(self):
        messages=[msg(),msg('seller',date='2026-11-14T15:00:00+00:00',thread='abcd0022',id='two')]
        row=m.build_threads('account',messages,set())[0]
        self.assertEqual(row['status'],'sent');self.assertEqual(len(row['messages']),2)
        messages.append(msg(date='2026-11-14T16:00:00+00:00',thread='abcd0033',id='three'))
        self.assertEqual(m.build_threads('account',messages,{'abcd0011'})[0]['status'],'awaiting_reply')
        self.assertEqual(m.build_threads('account',messages,{'abcd0033'})[0]['status'],'resolved')
    def test_old_missing_reply_is_review_not_new_queue(self):
        row=m.build_threads('account',[msg()],set(),'2026-11-15T00:00:00+00:00')[0]
        self.assertEqual(row['status'],'needs_review');self.assertEqual(row['lastSender'],'buyer')
    def test_html_reply_and_plain_buyer_order_and_body(self):
        for mime,body in [('text/html',f'<style>hide me</style>Order ID: {ORDER}<br>--- Begin message ---<p>Hello buyer</p>--- End message --- tracking-token'),('text/plain',f'# {ORDER}\n--- Message: ---\nActual customer words\n--- End message ---')]:
            payload={'mimeType':mime,'body':{'data':base64.urlsafe_b64encode(body.encode()).decode()},'headers':[{'name':'From','value':'Amazon <donotreply@amazon.com>' if mime=='text/html' else 'Buyer <abc@marketplace.amazon.com>'},{'name':'Subject','value':'Your e-mail to Buyer' if mime=='text/html' else 'Question'}]}
            parsed=m.parse_message({'id':'one','internalDate':'1794668859000','payload':payload},'abcd0011')
            self.assertEqual(parsed['order'],ORDER);self.assertNotIn('hide me',parsed['text']);self.assertNotIn('tracking-token',parsed['text']);self.assertNotIn('End message',parsed['text'])
    def test_seller_confirmation_without_recipient_name(self):
        body=f'Order: {ORDER} --- Begin message --- Final answer --- End message ---'
        payload={'mimeType':'text/plain','body':{'data':base64.urlsafe_b64encode(body.encode()).decode()},'headers':[{'name':'From','value':'Amazon <donotreply@amazon.com>'},{'name':'Subject','value':'Your e-mail to'}]}
        parsed=m.parse_message({'id':'reply','internalDate':'1794668859000','payload':payload},'abcd0022')
        self.assertIsNotNone(parsed);self.assertEqual(parsed['sender'],'seller');self.assertEqual(parsed['order'],ORDER)
        row=m.build_threads('a',[msg(),parsed],set())[0]
        self.assertEqual(row['buyer'],'Buyer');self.assertEqual(row['status'],'sent')
    def test_missing_order_never_joins_different_threads_by_name(self):
        rows=m.build_threads('a',[msg(order=None),msg('seller',order=None,thread='abcd0022',id='two')],set())
        self.assertEqual(len(rows),2)
    def test_ignore_decision_does_not_cover_a_later_buyer_message(self):
        from datetime import datetime, timezone
        seen=msg(thread='abcd0033',date='2026-11-14T10:00:00+00:00')
        later=msg(thread='abcd0033',date='2026-11-20T10:00:00+00:00',id='later')
        cutoff={'abcd0033':datetime(2026,11,15,tzinfo=timezone.utc)}
        self.assertEqual(m.build_threads('account',[seen],cutoff)[0]['status'],'resolved')
        self.assertEqual(m.build_threads('account',[seen,later],cutoff)[0]['status'],'awaiting_reply')

    def test_ignore_file_lines_carry_a_cutoff(self):
        import os, tempfile
        from datetime import datetime, timezone
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'ignore.txt'
            path.write_text('# comment\nabcd0011 2026-11-15T14:25:17Z # Diane\nabcd0022 # legacy line\n')
            os.utime(path,(1700000000,1700000000))
            got=m.read_ignore(path)
            self.assertEqual(got['abcd0011'],datetime(2026,11,15,14,25,17,tzinfo=timezone.utc))
            self.assertEqual(got['abcd0022'],datetime.fromtimestamp(1700000000,timezone.utc))
            self.assertEqual(m.read_ignore(Path(d)/'missing.txt'),{})

if __name__=='__main__':unittest.main()
