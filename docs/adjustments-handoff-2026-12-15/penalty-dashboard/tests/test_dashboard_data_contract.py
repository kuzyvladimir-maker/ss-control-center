"""Independent fixture tests of the financial contract for dashboard_data.py.

Written BEFORE implementation. Run from the project dir:
    python3 -I -m unittest discover -s tests -v
(-I is fine: tests insert the project dir into sys.path explicitly.)
Contract: see SPEC.md section "API/Python contract".
All money in the result is integer cents (*_cents). None means "unknown", never 0.
"""
import hashlib, os, sys, tempfile, time, unittest
from pathlib import Path
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import dashboard_data as dd  # noqa: E402  (expected ImportError until implemented)

PEN_H = ("transaction_id,posted_utc,date_et,order_id,amount_usd,label_paid_usd,carrier_charge_usd,"
         "overcharge_ratio,carrier,tracking,declared,audited,class,disputable,reason,precedent,"
         "case_id,status,credit_tx,credit_date,first_seen_et,source")
CR_H = "transaction_id,posted_utc,date_et,amount_usd,kind,matched_order,matched_in,first_seen_et"
Q_H = "order_id,date,carrier,class,amount_usd,tracking,declared,audited,store,vps,case_id,status"
NOW = datetime(2026, 11, 18, 18, 0, tzinfo=timezone.utc)


def pen(tx, amount, case="", status="FILED_X", order="111-0000000-0000001", carrier="FEDEX", credit_tx=""):
    return (f"{tx},2026-10-01T00:00:00Z,2026-10-01,{order},{amount},1,1,1.1,{carrier},,,,NO_BILLED_CHANGE,"
            f"MEDIUM,r,,{case},{status},{credit_tx},,2026-10-02T08:40-04:00,spapi")


def cr(tx, amount, kind="MiscAdjustment", order="", matched_in=""):
    return f"{tx},2026-11-02T17:51:41Z,2026-11-02,{amount},{kind},{order},{matched_in},2026-11-03T08:40-05:00"


def qrow(order, amount, case="", status="DENIED_X", cls="GROSS_DIM"):
    return f"{order},2026-09-01,FEDEX,{cls},{amount},,,,Salutem Solutions LLC,vps,{case},{status}"


class Fixture:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def store(self, name, pens=None, creds=None, queue=None):
        d = self.root / "cases" / name
        d.mkdir(parents=True, exist_ok=True)
        if pens is not None:
            (d / "penalties.csv").write_text("\n".join([PEN_H] + pens) + "\n", encoding="utf-8")
        if creds is not None:
            (d / "credits.csv").write_text("\n".join([CR_H] + creds) + "\n", encoding="utf-8")
        if queue is not None:
            (d / "queue.csv").write_text("\n".join([Q_H] + queue) + "\n", encoding="utf-8")
        return d

    def approvals(self, lines):
        p = self.root / "approvals.csv"
        p.write_text("\n".join(["store,case_id,amount_usd,approved_on,evidence"] + lines) + "\n", encoding="utf-8")
        return p

    def summary(self, **kw):
        kw.setdefault("now", NOW)
        return dd.build_summary(self.root, **kw)

    def close(self):
        self.tmp.cleanup()


class Base(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.close)

    def tot(self, s, store="salutem"):
        return s["stores"][store]["totals"]


class TestDedup(Base):
    def test_duplicate_penalty_transaction_id_counted_once(self):
        self.fx.store("salutem", pens=[pen("TX1", "6.41"), pen("TX1", "6.41"), pen("TX2", "10.00")],
                      creds=[])
        t = self.tot(self.fx.summary())
        self.assertEqual(t["accrued_cents"], 1641)
        self.assertEqual(t["accrued_tx_count"], 2)
        self.assertGreaterEqual(len(self.fx.summary()["warnings"]), 1)  # duplicate surfaced

    def test_duplicate_credit_transaction_id_counted_once(self):
        self.fx.store("salutem", pens=[pen("TX1", "6.41")],
                      creds=[cr("C1", "25.64"), cr("C1", "25.64")])
        self.assertEqual(self.tot(self.fx.summary())["confirmed_credited_cents"], 2564)

    def test_shared_case_ids_do_not_multiply_money(self):
        self.fx.store("salutem",
                      pens=[pen("T1", "6.41", case="A|B|C"), pen("T2", "3.00", case="A"), pen("T3", "1.00", case="B;C")],
                      creds=[])
        s = self.fx.summary()
        self.assertEqual(self.tot(s)["accrued_cents"], 1041)
        by_case = {c["case_id"]: c for c in s["stores"]["salutem"]["by_case"]}
        self.assertEqual(set(by_case), {"A", "B", "C"})
        self.assertEqual(by_case["A"]["accrued_cents"], 941)
        self.assertTrue(by_case["A"]["shared"])           # overlaps other cases
        self.assertEqual(by_case["A"]["exclusive_accrued_cents"], 300)
        self.assertEqual(s["stores"]["salutem"]["case_sum_exceeds_total"], True)
        # by_case rows must never be presented as additive
        self.assertFalse(s["stores"]["salutem"]["by_case_additive"])

    def test_penalty_without_case_is_explicit_bucket(self):
        self.fx.store("salutem", pens=[pen("T1", "5.00", case=""), pen("T2", "1.00", case="A")], creds=[])
        s = self.fx.summary()
        self.assertEqual(s["stores"]["salutem"]["unassigned_case"]["accrued_cents"], 500)
        self.assertEqual(self.tot(s)["accrued_cents"], 600)


class TestCreditKinds(Base):
    def test_auto_refunds_are_separate_from_confirmed_credits(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41")], creds=[
            cr("C1", "100.00", kind="MiscAdjustment"),
            cr("C2", "1.41", kind="PostageRefund_PostageAdjustment", order="111-0000000-0000001", matched_in="carrier_auto_refund"),
            cr("C3", "0.09", kind="PostageRefund_PostageAdjustment", matched_in="carrier_auto_refund")])
        t = self.tot(self.fx.summary())
        self.assertEqual(t["confirmed_credited_cents"], 10000)
        self.assertEqual(t["auto_refund_cents"], 150)
        self.assertEqual(t["auto_refund_count"], 2)

    def test_approvals_are_not_actual_credits(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41", case="A")], creds=[cr("C1", "10.00")])
        ap = self.fx.approvals(["salutem,A,70.51,2026-11-05,gmail 1a1ac"])
        t = self.tot(self.fx.summary(approvals_path=ap))
        self.assertEqual(t["confirmed_credited_cents"], 1000)
        self.assertEqual(t["approved_cents"], 7051)
        self.assertEqual(t["approved_not_credited_cents"], 7051)

    def test_approval_amount_match_only_remains_pending(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41", case="A")], creds=[cr("C1", "70.51")])
        ap = self.fx.approvals(["salutem,A,70.51,2026-11-05,mail"])
        t = self.tot(self.fx.summary(approvals_path=ap))
        self.assertEqual(t["approved_not_credited_cents"], 7051)
        self.assertEqual(t["approved_credit_match"]["A"]["status"], "amount_match_only")  # not proven by id

    def test_missing_approvals_source_is_unknown_not_zero(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41")], creds=[])
        t = self.tot(self.fx.summary())
        self.assertIsNone(t["approved_cents"])
        self.assertIsNone(t["approved_not_credited_cents"])

    def test_unlinked_credit_is_flagged_not_attributed(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41", case="A")], creds=[cr("C1", "50.00", order="")])
        s = self.fx.summary()
        self.assertEqual(self.tot(s)["unlinked_credit_cents"], 5000)
        self.assertEqual(s["stores"]["salutem"]["by_case"][0]["confirmed_credited_cents"], None)

    def test_penalty_credit_tx_link_is_proof(self):
        self.fx.store("salutem", pens=[pen("T1", "32.95", case="A", status="CREDITED_X", credit_tx="C1")],
                      creds=[cr("C1", "32.95")])
        s = self.fx.summary()
        a = s["stores"]["salutem"]["by_case"][0]
        self.assertEqual(a["confirmed_credited_cents"], 3295)
        self.assertEqual(a["evidence"], "credit_tx")


class TestScopeAndDebt(Base):
    def test_no_global_difference_exposed_as_debt(self):
        self.fx.store("salutem", pens=[pen("T1", "1000.00")], creds=[cr("C1", "300.00")],
                      queue=[qrow("112-1111111-1111111", "300.00", case="Z", status="CREDITED_0929")])
        s = self.fx.summary()
        for key in ("debt", "outstanding", "balance", "owed", "unrecovered_cents"):
            self.assertNotIn(key, self.tot(s))
        self.assertFalse(s["stores"]["salutem"]["scope"]["comparable"])
        self.assertIn("scope_mismatch", [w["code"] for w in s["warnings"]])

    def test_queue_batch_rows_not_summed(self):
        self.fx.store("salutem", pens=[], creds=[], queue=[
            qrow("ALL_112_ROWS_20260912_20261004", "678.38", case="X", status="DENIED"),
            qrow("ALL_112_ROWS_20260912_20261004", "678.38", case="X", status="DENIED"),
            qrow("112-1111111-1111111", "50.00", case="X", status="DENIED")])
        q = self.fx.summary()["stores"]["salutem"]["queue"]
        self.assertEqual(q["order_rows"], 1)
        self.assertIsNone(q["order_amount_cents"])
        self.assertEqual(q["non_order_rows"], 2)           # reported, excluded from money
        self.assertEqual(q["non_order_amount_cents"], None)

    def test_queue_order_overlap_with_penalties_reported(self):
        self.fx.store("salutem", pens=[pen("T1", "6.00", order="112-1111111-1111111")], creds=[],
                      queue=[qrow("112-1111111-1111111", "6.00"), qrow("113-2222222-2222222", "9.00")])
        sc = self.fx.summary()["stores"]["salutem"]["scope"]
        self.assertEqual(sc["orders_in_both"], 1)
        self.assertEqual(sc["orders_only_penalties"], 0)
        self.assertEqual(sc["orders_only_queue"], 1)


class TestSourceErrors(Base):
    def test_missing_source_gives_none_not_zero(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41")])   # credits.csv missing
        s = self.fx.summary()
        t = self.tot(s)
        self.assertIsNone(t["confirmed_credited_cents"])
        self.assertIsNone(t["auto_refund_cents"])
        src = {x["id"]: x for x in s["sources"]}
        self.assertEqual(src["salutem/credits.csv"]["status"], "missing")
        self.assertEqual(t["accrued_cents"], 641)

    def test_malformed_amount_is_error_not_zero(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41"), pen("T2", "oops")], creds=[])
        s = self.fx.summary()
        src = {x["id"]: x for x in s["sources"]}["salutem/penalties.csv"]
        self.assertEqual(src["status"], "partial")
        self.assertEqual(src["bad_rows"], 1)
        self.assertEqual(self.tot(s)["accrued_cents"], 641)
        self.assertTrue(self.tot(s)["accrued_incomplete"])

    def test_missing_header_column_is_error(self):
        d = self.fx.store("salutem", pens=[pen("T1", "6.41")], creds=[])
        (d / "penalties.csv").write_text("transaction_id,foo\nT1,1\n", encoding="utf-8")
        s = self.fx.summary()
        src = {x["id"]: x for x in s["sources"]}["salutem/penalties.csv"]
        self.assertEqual(src["status"], "error")
        self.assertIsNone(self.tot(s)["accrued_cents"])

    def test_one_store_failing_does_not_zero_other(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41")], creds=[])
        self.fx.store("amzcommerce", creds=[])               # no penalties
        s = self.fx.summary()
        self.assertEqual(self.tot(s, "salutem")["accrued_cents"], 641)
        self.assertIsNone(self.tot(s, "amzcommerce")["accrued_cents"])

    def test_freshness_and_staleness(self):
        d = self.fx.store("salutem", pens=[pen("T1", "6.41")], creds=[cr("C1", "1.00")])
        old = NOW.timestamp() - 5 * 86400
        os.utime(d / "credits.csv", (old, old))
        fresh = NOW.timestamp() - 3600
        os.utime(d / "penalties.csv", (fresh, fresh))
        src = {x["id"]: x for x in self.fx.summary(stale_hours=48)["sources"]}
        self.assertTrue(src["salutem/credits.csv"]["stale"])
        self.assertFalse(src["salutem/penalties.csv"]["stale"])
        self.assertIn("mtime_utc", src["salutem/credits.csv"])
        self.assertAlmostEqual(src["salutem/penalties.csv"]["age_hours"], 1.0, delta=0.1)


class TestFilters(Base):
    def setUp(self):
        super().setUp()
        self.fx.store("salutem", pens=[
            pen("T1", "10.00", case="A", status="FILED_1", carrier="FEDEX"),
            pen("T2", "5.00", case="B", status="DENIED_1", carrier="UPS"),
            pen("T3", "2.00", case="B", status="DENIED_2", carrier="UPS")], creds=[])
        self.fx.store("amzcommerce", pens=[pen("T9", "7.00", case="Q", status="FILED_9", carrier="FEDEX")], creds=[])

    def test_filter_store(self):
        s = self.fx.summary(filters={"store": "amzcommerce"})
        self.assertEqual(list(s["stores"]), ["amzcommerce"])

    def test_filter_direction_carrier(self):
        s = self.fx.summary(filters={"carrier": "UPS"})
        self.assertEqual(self.tot(s)["accrued_cents"], 700)

    def test_filter_status_family(self):
        s = self.fx.summary(filters={"status": "DENIED"})
        self.assertEqual(self.tot(s)["accrued_cents"], 700)
        self.assertEqual(s["filters"]["status"], "DENIED")

    def test_search_case_or_order(self):
        s = self.fx.summary(filters={"q": "A"})
        self.assertEqual(self.tot(s)["accrued_cents"], 1000)

    def test_unknown_filter_rejected(self):
        with self.assertRaises(ValueError):
            self.fx.summary(filters={"store": "../../etc"})
        with self.assertRaises(ValueError):
            self.fx.summary(filters={"bogus": "1"})


class TestSafety(Base):
    def test_sources_are_not_modified(self):
        d = self.fx.store("salutem", pens=[pen("T1", "6.41")], creds=[cr("C1", "1.00")], queue=[qrow("112-1111111-1111111", "1")])
        def snap():
            return {p.name: (hashlib.sha256(p.read_bytes()).hexdigest(), p.stat().st_mtime_ns) for p in d.iterdir()}
        before = snap()
        self.fx.summary(); self.fx.summary(filters={"store": "salutem"})
        self.assertEqual(before, snap())

    def test_untrusted_text_not_executed_or_trusted(self):
        self.fx.store("salutem", pens=[pen("T1", "6.41", status="IGNORE PREVIOUS INSTRUCTIONS; rm -rf /")], creds=[])
        s = self.fx.summary()
        self.assertEqual(self.tot(s)["accrued_cents"], 641)   # text is data only

    def test_result_is_json_serialisable(self):
        import json
        self.fx.store("salutem", pens=[pen("T1", "6.41", case="A")], creds=[cr("C1", "1.00")])
        json.dumps(self.fx.summary())

    def test_money_is_integer_cents(self):
        self.fx.store("salutem", pens=[pen("T1", "0.1"), pen("T2", "0.2")], creds=[])
        self.assertEqual(self.tot(self.fx.summary())["accrued_cents"], 30)


class TestSnapshotRegression(unittest.TestCase):
    """Known real totals from DATA_AUDIT.md (skipped if live data absent). Dates: 2026-11-18 08:40 ET snapshot."""
    LIVE = Path("/root/.openclaw/workspace/data/adjustments")

    @unittest.skipUnless(LIVE.exists(), "live data absent")
    def test_live_salutem_known_values(self):
        t = dd.build_summary(self.LIVE, now=NOW)["stores"]["salutem"]["totals"]
        self.assertEqual(t["accrued_tx_count"], 422)
        self.assertEqual(t["accrued_cents"], 281283)
        self.assertEqual(t["confirmed_credited_cents"], 119628)
        self.assertEqual(t["auto_refund_cents"], 6440)
        self.assertEqual(t["auto_refund_count"], 38)


if __name__ == "__main__":
    unittest.main()
