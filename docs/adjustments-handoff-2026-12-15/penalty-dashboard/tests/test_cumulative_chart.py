"""Cumulative receipts must reconcile to the canonical deduplicated credit KPI."""
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from test_dashboard_data_contract import Fixture, pen, cr


class TestCumulativeChart(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.close)

    def test_daily_plateaus_dedup_and_exclusions(self):
        self.fx.store('salutem', pens=[pen('P1', '8.00', case='A', credit_tx='C1')], creds=[
            cr('C1', '10.00'), cr('C1', '10.00'),
            cr('C2', '5.00', kind='PostageRefund_PostageAdjustment'),
            cr('C3', '3.00')])
        # Move only C3 two days later; approvals do not affect the line.
        file = self.fx.root / 'cases/salutem/credits.csv'
        file.write_text(file.read_text().replace('C3,2026-11-02', 'C3,2026-11-04').replace('C3,2026-11-04T17:51:41Z,2026-11-02', 'C3,2026-11-04T17:51:41Z,2026-11-04'))
        ap = self.fx.approvals(['salutem,A,100.00,2026-11-05,mail'])
        s = self.fx.summary(approvals_path=ap)
        points = s['cumulative_chart']['points']
        self.assertEqual([(p['date'], p['received_cents'], p['cumulative_cents']) for p in points], [
            ('2026-11-02', 1000, 1000), ('2026-11-03', 0, 1000), ('2026-11-04', 300, 1300)])
        self.assertEqual(points[-1]['cumulative_cents'], s['totals']['confirmed_credited_cents'])
        self.assertEqual(s['totals']['auto_refund_cents'], 500)
        self.assertTrue(s['cumulative_chart']['complete'])

    def test_filtered_and_single_point(self):
        self.fx.store('salutem', pens=[pen('P1','1.00',case='A',credit_tx='C1'),pen('P2','1.00',case='B')],
                      creds=[cr('C1','2.00'),cr('C2','3.00')])
        all_data=self.fx.summary()
        self.assertEqual(len(all_data['cumulative_chart']['points']),1)
        self.assertEqual(all_data['cumulative_chart']['points'][-1]['cumulative_cents'],500)
        selected=self.fx.summary(filters={'case_id':'A'})
        self.assertEqual(selected['cumulative_chart']['points'][-1]['cumulative_cents'],200)
        self.assertEqual(selected['totals']['confirmed_credited_cents'],200)
        empty=self.fx.summary(filters={'case_id':'B'})
        self.assertEqual(empty['cumulative_chart']['points'],[])
        self.assertEqual(empty['totals']['confirmed_credited_cents'],0)
        self.assertTrue(empty['cumulative_chart']['complete'])

    def test_missing_source_not_zero(self):
        self.fx.store('salutem',pens=[],creds=None)
        s=self.fx.summary()
        self.assertIsNone(s['totals']['confirmed_credited_cents'])
        self.assertFalse(s['cumulative_chart']['complete'])
        self.assertEqual(s['cumulative_chart']['points'],[])
