"""Independent adversarial review regressions, November 18, 2026."""
import hashlib
import http.client
import json
import threading
import unittest
from pathlib import Path
from http.server import ThreadingHTTPServer
from test_dashboard_data_contract import Base, pen, cr, qrow, dd, NOW
from server import handler_factory


class ReviewFinance(Base):
    def test_repeated_credit_reference_counted_once_per_case(self):
        self.fx.store('salutem', pens=[pen('T1','10',case='A',credit_tx='C'),pen('T2','10',case='A',credit_tx='C')],creds=[cr('C','15')])
        s=self.fx.summary()['stores']['salutem']
        self.assertEqual(s['by_case'][0]['confirmed_credited_cents'],1500)
        self.assertTrue(all(t['confirmed_credited_cents'] is None for t in s['transactions']))

    def test_ambiguous_order_does_not_become_unique_after_filter(self):
        self.fx.store('salutem',pens=[pen('T1','10',case='A',carrier='UPS'),pen('T2','10',case='B',carrier='FEDEX')],creds=[cr('C','10',order='111-0000000-0000001')])
        s=self.fx.summary(filters={'carrier':'UPS'})
        self.assertEqual(self.tot(s)['confirmed_credited_cents'],0)
        self.assertIsNone(s['stores']['salutem']['by_case'][0]['confirmed_credited_cents'])

    def test_explicitly_ambiguous_order_not_counted_in_slice(self):
        self.fx.store('salutem',pens=[pen('T','10',case='A')],creds=[cr('C','10',order='111-0000000-0000001',matched_in='AMBIGUOUS')])
        self.assertEqual(self.tot(self.fx.summary(filters={'case_id':'A'}))['confirmed_credited_cents'],0)

    def test_order_link_is_visible_on_transaction(self):
        self.fx.store('salutem',pens=[pen('T','10',case='A')],creds=[cr('C','10',order='111-0000000-0000001')])
        t=self.fx.summary()['stores']['salutem']['transactions'][0]
        self.assertEqual(t['evidence'],'matched_order')
        self.assertEqual(t['confirmed_credited_cents'],1000)

    def test_approval_credit_consumed_once_for_multiple_approvals(self):
        self.fx.store('salutem',pens=[pen('T','10',case='A',credit_tx='C')],creds=[cr('C','10')])
        ap=self.fx.approvals(['salutem,A,10,2026-11-01,mail1','salutem,A,10,2026-11-02,mail2'])
        self.assertEqual(self.tot(self.fx.summary(approvals_path=ap))['approved_not_credited_cents'],1000)

    def test_shared_case_credit_not_used_to_settle_two_approvals(self):
        self.fx.store('salutem',pens=[pen('T','10',case='A|B',credit_tx='C')],creds=[cr('C','10')])
        ap=self.fx.approvals(['salutem,A,10,2026-11-01,mail1','salutem,B,10,2026-11-02,mail2'])
        self.assertEqual(self.tot(self.fx.summary(approvals_path=ap))['approved_not_credited_cents'],2000)

    def test_approvals_case_filter_and_unallocatable_carrier(self):
        self.fx.store('salutem',pens=[pen('T','10',case='A')],creds=[])
        ap=self.fx.approvals(['salutem,A,10,2026-11-01,mail1','salutem,B,20,2026-11-02,mail2'])
        self.assertEqual(self.tot(self.fx.summary(approvals_path=ap,filters={'case_id':'A'}))['approved_cents'],1000)
        self.assertIsNone(self.tot(self.fx.summary(approvals_path=ap,filters={'carrier':'FEDEX'}))['approved_cents'])

    def test_missing_credits_does_not_claim_known_pending(self):
        self.fx.store('salutem',pens=[pen('T','10',case='A')])
        ap=self.fx.approvals(['salutem,A,10,2026-11-01,mail'])
        self.assertIsNone(self.tot(self.fx.summary(approvals_path=ap))['approved_not_credited_cents'])

    def test_approval_without_evidence_is_not_money(self):
        self.fx.store('salutem',pens=[],creds=[])
        ap=self.fx.approvals(['salutem,A,10,2026-11-01,'])
        s=self.fx.summary(approvals_path=ap)
        self.assertIsNone(self.tot(s)['approved_cents'])
        self.assertEqual(s['sources'][0]['bad_rows'],1)

    def test_empty_and_truncated_transaction_ids_do_not_crash_or_count(self):
        d=self.fx.store('salutem',pens=[pen('','10',case='A'),pen('T','2')],creds=[])
        with (d/'penalties.csv').open('a') as f:f.write('TRUNCATED\n')
        s=self.fx.summary()
        self.assertEqual(self.tot(s)['accrued_cents'],200)
        self.assertEqual(next(x for x in s['sources'] if x['id']=='salutem/penalties.csv')['bad_rows'],2)

    def test_ids_normalized_before_credit_lookup(self):
        self.fx.store('salutem',pens=[pen(' T ','10',case='A',credit_tx='C')],creds=[cr(' C ','10')])
        self.assertEqual(self.fx.summary()['stores']['salutem']['by_case'][0]['confirmed_credited_cents'],1000)

    def test_unknown_status_is_other_and_denied_excludes_paid_skipped(self):
        self.fx.store('salutem',pens=[pen('T1','10',status='CREDITED'),pen('T2','10',status='SKIPPED'),pen('T3','2',status='DENIED_FINAL'),pen('T4','1',status='ALIEN_STATUS')],creds=[])
        s=self.fx.summary()
        self.assertEqual(self.tot(s)['denied_cents'],200)
        self.assertEqual(self.tot(s)['in_work_cents'],0)
        self.assertIn('OTHER',[r['name'] for r in s['stores']['salutem']['by_status']])

    def test_blank_class_filter_round_trip(self):
        self.fx.store('salutem',pens=[pen('T','10').replace('NO_BILLED_CHANGE','')],creds=[])
        self.assertEqual(self.tot(self.fx.summary(filters={'class':'не указан'}))['accrued_cents'],1000)

    def test_queue_money_is_never_summed_or_required_for_reference(self):
        self.fx.store('salutem',pens=[],creds=[],queue=[qrow('111-0000000-0000001','nonsense')])
        q=self.fx.summary()['stores']['salutem']['queue']
        self.assertEqual(q['order_rows'],1)
        self.assertIsNone(q['order_amount_cents'])

    def test_missing_root_is_unknown_not_zero(self):
        s=dd.build_summary(self.fx.root/'absent')
        self.assertIsNone(s['totals']['accrued_cents'])
        self.assertIsNone(s['totals']['confirmed_credited_cents'])
        self.assertTrue(s['totals']['accrued_incomplete'])

    def test_evidence_directory_not_a_store(self):
        self.fx.store('salutem',pens=[],creds=[])
        (self.fx.root/'cases'/'evidence').mkdir()
        self.assertEqual(list(self.fx.summary()['stores']),['salutem'])

    def test_scoped_credits_unknown_when_penalties_missing(self):
        self.fx.store('salutem',creds=[cr('C','10')])
        self.assertIsNone(self.tot(self.fx.summary(filters={'carrier':'UPS'}))['confirmed_credited_cents'])

    def test_scope_accounts_for_queue_aggregate_identifiers(self):
        self.fx.store('salutem',pens=[],creds=[],queue=[qrow('BATCH_30','999')])
        self.assertEqual(self.fx.summary()['stores']['salutem']['scope']['orders_only_queue'],1)



class ReviewHTTP(Base):
    def setUp(self):
        super().setUp()
        self.fx.store('salutem',pens=[pen('T','10',case='A')],creds=[cr('C','1')])
        self.http=ThreadingHTTPServer(('127.0.0.1',0),handler_factory(self.fx.root,None,48))
        self.thread=threading.Thread(target=self.http.serve_forever,daemon=True);self.thread.start()
        self.addCleanup(self.close_http)
    def close_http(self):
        self.http.shutdown();self.http.server_close();self.thread.join()
    def request(self,path='/',method='GET',headers=None):
        conn=http.client.HTTPConnection('127.0.0.1',self.http.server_port)
        conn.request(method,path,headers=headers or {})
        response=conn.getresponse();body=response.read();headers=dict(response.getheaders());status=response.status;conn.close()
        return status,headers,body
    def test_api_static_security_and_read_only(self):
        def hashes():return {str(p):(hashlib.sha256(p.read_bytes()).hexdigest(),p.stat().st_mtime_ns) for p in self.fx.root.rglob('*') if p.is_file()}
        before=hashes()
        for path in ['/','/static/app.js','/static/app.css','/api/summary','/api/cases','/api/transactions','/api/credits','/api/sources','/healthz']:
            status,headers,_=self.request(path);self.assertEqual(status,200,path)
            self.assertEqual(headers['Cache-Control'],'no-store');self.assertEqual(headers['X-Content-Type-Options'],'nosniff');self.assertIn("default-src 'self'",headers['Content-Security-Policy'])
        for _ in range(20):self.assertEqual(self.request('/api/summary')[0],200)
        self.assertEqual(before,hashes())
        self.assertEqual(self.request(headers={'Host':'evil.example'})[0],403)
        for method in ['POST','PUT','DELETE','PATCH','OPTIONS','TRACE','CONNECT','FROB','HEAD']:
            self.assertEqual(self.request(method=method)[0],405,method)
        for path in ['/static/../server.py','/static/%2e%2e/server.py','/unknown']:
            self.assertEqual(self.request(path)[0],404)
        for query in ['limit=501','limit=-1','offset=-1','sort=evil','store=../../etc','q=1&q=2','bogus=1']:
            self.assertEqual(self.request('/api/cases?'+query)[0],400,query)
        self.assertEqual(self.request('/api/summary?q='+'a'*2048)[0],414)
    def test_pagination_and_reread_missing_source(self):
        status,_,body=self.request('/api/transactions?limit=1&offset=0')
        self.assertEqual(status,200);self.assertEqual(json.loads(body)['total'],1)
        (self.fx.root/'cases/salutem/credits.csv').unlink()
        status,_,body=self.request('/api/summary')
        self.assertEqual(status,200)
        self.assertIsNone(json.loads(body)['totals']['confirmed_credited_cents'])
