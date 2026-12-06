"""Unit tests for TikTok Shop -> Veeqo importer & cancellation/tracking sync."""
import io
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import MagicMock, patch

import tiktok_veeqo_import as imp
import tiktok_veeqo_sync as sync


def sample_tiktok_order(oid="577739848470073678", status="AWAITING_SHIPMENT", rts_sla=1796803199):
    order = {
        "id": oid,
        "status": status,
        "fulfillment_type": "FULFILLMENT_BY_SELLER",
        "shipping_type": "SELLER",
        "delivery_option_id": "7129736060325594926",
        "delivery_sla_time": 1797321599,
        "buyer_email": "buyer@example.test",
        "payment": {"currency": "USD", "total_amount": "39", "shipping_fee": "0", "tax": "0"},
        "recipient_address": {
            "first_name": "Jane",
            "last_name": "Doe",
            "address_line1": "123 Secret Pine Ln",
            "address_line2": "Apt 2",
            "postal_code": "78148",
            "region_code": "US",
            "phone_number": "5551234567",
            "district_info": [
                {"address_level": "L0", "address_name": "United States", "iso_code": "US"},
                {"address_level": "L1", "address_name": "Texas", "iso_code": "TX"},
                {"address_level": "L3", "address_name": "Universal City"},
            ],
        },
        "line_items": [
            {
                "id": "577739848470139214",
                "seller_sku": "ADV-DETOX_001-1P",
                "product_name": "Advanced Detox Cleanse",
                "sku_name": "Default",
                "sale_price": "39",
                "display_status": status,
            }
        ],
    }
    if rts_sla is not None:
        order["rts_sla_time"] = rts_sla
    return order


class TikTokVeeqoSyncTests(unittest.TestCase):
    def test_import_dry_run_maps_sellable_and_deadlines_without_delivery_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}

            def fake_request(method, url, **kwargs):
                self.assertIs(kwargs.get("allow_redirects"), False)
                resp = MagicMock(status_code=200)
                if url.endswith("/orders"):
                    resp.json.return_value = []
                elif url.endswith("/products"):
                    resp.json.return_value = [
                        {"title": "Other Multi-Pack", "sellables": [{"id": 776304913, "sku_code": "ADV-DETOX_001-1P"}]},
                        {
                            "title": "Advanced Detox Cleanse",
                            "sellables": [{"id": 580855200, "sku_code": "ADV-DETOX_001-1P",
                                           "channel_sellables": [{"channel": {"id": imp.TIKTOK_CHANNEL_ID}}]}],
                        },
                    ]
                return resp

            session.request.side_effect = fake_request

            with patch.object(imp, "STATE_DIR", tmp), \
                 patch.object(imp.requests, "Session", return_value=session):
                res = imp.import_order(
                    "577739848470073678",
                    "veeqo-key",
                    dry_run=True,
                    call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [sample_tiktok_order()]}},
                )
                no_rts = imp.import_order(
                    "577739848470073678",
                    "veeqo-key",
                    dry_run=True,
                    call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [sample_tiktok_order(rts_sla=None)]}},
                )
            self.assertEqual(res["status"], "would_create")
            self.assertEqual(res["lines"][0]["sellable_id"], 580855200)
            self.assertEqual(res["dueDate"], res["dispatchDate"])
            # Missing rts_sla_time must NOT copy delivery_sla_time into due_date.
            self.assertIsNone(no_rts["dispatchDate"])
            self.assertIsNone(no_rts["dueDate"])

    def test_sku_search_paginates_and_holds_cross_page_ambiguity(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}

            def fake_request(method, url, **kwargs):
                resp = MagicMock(status_code=200)
                if url.endswith("/orders"):
                    resp.json.return_value = []
                elif url.endswith("/products"):
                    page = kwargs.get("params", {}).get("page", 1)
                    if page == 1:
                        filler = [{"title": f"Noise {i}", "sellables": [{"id": i, "sku_code": f"OTHER-{i}"}]} for i in range(99)]
                        resp.json.return_value = [
                            {"title": "Prod A", "sellables": [{"id": 1001, "sku_code": "DUP-SKU"}]},
                            *filler,
                        ]
                    else:
                        resp.json.return_value = [
                            {"title": "Prod B", "sellables": [{"id": 1002, "sku_code": "DUP-SKU"}]},
                        ]
                return resp

            session.request.side_effect = fake_request
            order = sample_tiktok_order()
            order["line_items"][0]["seller_sku"] = "DUP-SKU"
            order["line_items"][0]["product_name"] = "Unmatched Title"

            with patch.object(imp, "STATE_DIR", tmp), \
                 patch.object(imp.requests, "Session", return_value=session):
                with self.assertRaises(imp.ImportRefused) as ctx:
                    imp.import_order(
                        "577739848470073678",
                        "veeqo-key",
                        dry_run=True,
                        call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [order]}},
                    )
            self.assertEqual(ctx.exception.code, "SELLABLE_MISSING")

    def test_429_and_422_never_post_twice_and_never_leak_address(self):
        for status_code, expected_state, expected_exc in [
            (429, "posting", RuntimeError),
            (422, "rejected", imp.ImportRefused),
        ]:
            with self.subTest(status_code=status_code), tempfile.TemporaryDirectory() as tmp:
                session = MagicMock()
                session.__enter__.return_value = session
                session.headers = {}
                post_count = 0

                def fake_request(method, url, **kwargs):
                    nonlocal post_count
                    self.assertIs(kwargs.get("allow_redirects"), False)
                    resp = MagicMock(status_code=200, headers={"content-type": "application/json"})
                    if method == "GET" and url.endswith("/orders"):
                        resp.json.return_value = []
                    elif method == "GET" and url.endswith("/products"):
                        resp.json.return_value = [{
                            "title": "Advanced Detox Cleanse",
                            "sellables": [{"id": 580855200, "sku_code": "ADV-DETOX_001-1P"}],
                        }]
                    elif method == "GET" and url.endswith("/customers"):
                        resp.json.return_value = [{"id": 77, "email": "buyer@example.test"}]
                    elif method == "POST" and url.endswith("/orders"):
                        post_count += 1
                        resp.status_code = status_code
                        resp.json.return_value = {
                            "errors": {"deliver_to_attributes": ["123 Secret Pine Ln invalid"], "number": ["taken"]},
                        }
                    return resp

                session.request.side_effect = fake_request
                with patch.object(imp, "STATE_DIR", tmp), \
                     patch.object(imp.requests, "Session", return_value=session):
                    with self.assertRaises(expected_exc) as first_err:
                        imp.import_order(
                            "577739848470073678",
                            "veeqo-key",
                            dry_run=False,
                            call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [sample_tiktok_order()]}},
                        )
                    self.assertNotIn("Secret Pine", str(first_err.exception))
                    ledger = imp.read_ledger("577739848470073678")
                    self.assertEqual(ledger["state"], expected_state)

                    # Second run must NOT send a second POST.
                    with self.assertRaises(imp.ImportRefused):
                        imp.import_order(
                            "577739848470073678",
                            "veeqo-key",
                            dry_run=False,
                            call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [sample_tiktok_order()]}},
                        )
                self.assertEqual(post_count, 1)

    def test_cancellation_in_tiktok_cancels_veeqo_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9991,
                "number": "577739848470073678",
                "status": "awaiting_fulfillment",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [],
            }
            session.get.return_value = v_resp
            session.put.return_value = MagicMock(status_code=200)

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {"state": "created", "veeqoOrderId": 9991, "tiktokOrderId": "577739848470073678"})
                sync._sync_one(
                    session,
                    "577739848470073678",
                    dry_run=False,
                    call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [sample_tiktok_order(status="CANCELLED")]}},
                )
                ledger = imp.read_ledger("577739848470073678")
            session.put.assert_called_once_with(
                f"{imp.VEEQO}/orders/9991/cancel",
                timeout=(5, 40),
                allow_redirects=False,
            )
            self.assertEqual(ledger["state"], "cancelled")

    def test_multi_package_order_held_for_review_and_never_pushed(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9993,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [
                    {"shipment": {"created_at": "2026-12-01T12:00:00Z", "sub_carrier_id": "UPS", "tracking_number": {"tracking_number": "1ZAAA"}}},
                    {"shipment": {"created_at": "2026-12-01T12:05:00Z", "sub_carrier_id": "UPS", "tracking_number": {"tracking_number": "1ZBBB"}}},
                ],
            }
            session.get.return_value = v_resp
            tt_calls = []

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {"state": "created", "veeqoOrderId": 9993, "tiktokOrderId": "577739848470073678"})
                sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=lambda *a, **kw: tt_calls.append(a))
                ledger = imp.read_ledger("577739848470073678")
            self.assertEqual(tt_calls, [])
            self.assertTrue(ledger.get("multiPackageHold"))

    def test_tracking_timeout_persists_pending_and_reconciles_via_get_without_second_post(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9992,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-01T12:00:00Z",
                        "sub_carrier_id": "UPS",
                        "tracking_number": {"tracking_number": "1Z999TEST"},
                    }
                }],
            }
            session.get.return_value = v_resp
            post_calls = []
            phase = {"step": 1}

            def fake_tt(method, path, query=None, body=None):
                if path == "/order/202309/orders":
                    order = sample_tiktok_order(status="AWAITING_SHIPMENT" if phase["step"] == 1 else "AWAITING_COLLECTION")
                    if phase["step"] == 2:
                        order["line_items"][0]["tracking_number"] = "1Z999TEST"
                    return {"code": 0, "data": {"orders": [order]}}
                if "shipping_providers" in path:
                    return {"code": 0, "data": {"shipping_providers": [{"id": "7117859084333745966", "name": "UPS"}]}}
                post_calls.append((method, path, body))
                raise TimeoutError("simulated timeout after POST")

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {"state": "created", "veeqoOrderId": 9992, "tiktokOrderId": "577739848470073678"})
                with self.assertRaises(TimeoutError):
                    sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                ledger1 = imp.read_ledger("577739848470073678")
                self.assertEqual(ledger1["pushPendingTracking"], "1Z999TEST")

                # Next run reconciles via GET without sending a second POST.
                phase["step"] = 2
                sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                ledger2 = imp.read_ledger("577739848470073678")
            self.assertEqual(len(post_calls), 1)
            self.assertEqual(ledger2["pushedTracking"], "1Z999TEST")
            self.assertNotIn("pushPendingTracking", ledger2)

    def test_tracking_refusal_strips_pii_from_logs_and_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9994,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-01T12:00:00Z",
                        "sub_carrier_id": "UPS",
                        "tracking_number": {"tracking_number": "1Z999FAIL"},
                    }
                }],
            }
            session.get.return_value = v_resp

            def fake_tt(method, path, query=None, body=None):
                if path == "/order/202309/orders":
                    return {"code": 0, "data": {"orders": [sample_tiktok_order(status="AWAITING_SHIPMENT")]}}
                if "shipping_providers" in path:
                    return {"code": 0, "data": {"shipping_providers": [{"id": "7117859084333745966", "name": "UPS"}]}}
                return {"code": 21008025, "message": "Invalid recipient 123 Secret Pine Ln"}

            buf = io.StringIO()
            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), redirect_stdout(buf):
                imp.write_ledger("577739848470073678", {"state": "created", "veeqoOrderId": 9994, "tiktokOrderId": "577739848470073678"})
                sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                ledger = imp.read_ledger("577739848470073678")
            self.assertEqual(ledger["pushErrorCode"], "tiktok_21008025_package_rejected")
            self.assertNotIn("Secret Pine", str(ledger))
            self.assertNotIn("Secret Pine", buf.getvalue())

    def test_ambiguous_none_and_unverified_ack_retain_pending_marker_and_block_second_post(self):
        for post_return in (None, {"code": 0, "data": {"package_id": "pkg-1"}}, {"code": "LEAK_SYNTHETIC_99"}):
            with self.subTest(post_return=post_return), tempfile.TemporaryDirectory() as tmp:
                session = MagicMock()
                tracking_holder = {"tracking": "1ZFIRST"}

                def fake_get(*args, **kwargs):
                    resp = MagicMock(status_code=200)
                    resp.json.return_value = {
                        "id": 9995,
                        "number": "577739848470073678",
                        "status": "shipped",
                        "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                        "allocations": [{
                            "shipment": {
                                "created_at": "2026-12-01T12:00:00Z",
                                "sub_carrier_id": "UPS",
                                "tracking_number": {"tracking_number": tracking_holder["tracking"]},
                            }
                        }],
                    }
                    return resp

                session.get.side_effect = fake_get
                post_calls = []

                def fake_tt(method, path, query=None, body=None):
                    if path == "/order/202309/orders":
                        return {"code": 0, "data": {"orders": [sample_tiktok_order(status="AWAITING_SHIPMENT")]}}
                    if "shipping_providers" in path:
                        return {"code": 0, "data": {"shipping_providers": [{"id": "7117859084333745966", "name": "UPS"}]}}
                    post_calls.append((method, path, body))
                    return post_return

                buf = io.StringIO()
                with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), redirect_stdout(buf):
                    imp.write_ledger("577739848470073678", {"state": "created", "veeqoOrderId": 9995, "tiktokOrderId": "577739848470073678"})
                    sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                    ledger1 = imp.read_ledger("577739848470073678")
                    self.assertEqual(ledger1["pushPendingTracking"], "1ZFIRST")
                    self.assertEqual(ledger1["pushPendingLineIds"], ["577739848470139214"])
                    self.assertNotIn("LEAK_SYNTHETIC_99", str(ledger1))
                    self.assertNotIn("LEAK_SYNTHETIC_99", buf.getvalue())

                    # Even if the Veeqo label changes, pending marker blocks a second POST.
                    tracking_holder["tracking"] = "1ZSECOND"
                    sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                self.assertEqual(len(post_calls), 1)

    def test_duplicate_sku_rejects_mismatched_variant_even_with_single_tiktok_channel_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}

            def fake_request(method, url, **kwargs):
                resp = MagicMock(status_code=200)
                if url.endswith("/orders"):
                    resp.json.return_value = []
                elif url.endswith("/products"):
                    resp.json.return_value = [
                        {"title": "Advanced Detox Cleanse", "sellables": [{"id": 111, "sku_code": "ADV-DETOX_001-1P"}]},
                        {
                            "title": "Advanced Detox Cleanse",
                            "sellables": [{
                                "id": 580855200,
                                "sku_code": "ADV-DETOX_001-1P",
                                "channel_sellables": [{
                                    "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                                    "channel_product_remote_title": "Advanced Detox Cleanse",
                                    "remote_title": "1 Pack",
                                }],
                            }],
                        },
                    ]
                return resp

            session.request.side_effect = fake_request
            order = sample_tiktok_order()
            order["line_items"][0]["sku_name"] = "2 Pack"

            with patch.object(imp, "STATE_DIR", tmp), \
                 patch.object(imp.requests, "Session", return_value=session):
                with self.assertRaises(imp.ImportRefused) as ctx:
                    imp.import_order(
                        "577739848470073678",
                        "veeqo-key",
                        dry_run=True,
                        call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [order]}},
                    )
            self.assertEqual(ctx.exception.code, "SELLABLE_MISSING")

    def test_veeqo_rejection_strips_arbitrary_upstream_code_strings(self):
        self.assertEqual(imp._safe_veeqo_error_code({"code": "SYNTHETIC_ADDR_MARKER"}), "unknown")
        self.assertEqual(imp._safe_veeqo_error_code({"error_code": "record_invalid"}), "record_invalid")
        self.assertEqual(imp._safe_veeqo_error_code({"errors": {"number": ["taken"], "secret_field": ["x"]}}), "number")

    def test_tracking_reconciliation_does_not_confirm_when_one_pending_line_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9996,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-01T12:00:00Z",
                        "sub_carrier_id": "UPS",
                        "tracking_number": {"tracking_number": "1ZPARTIAL"},
                    }
                }],
            }
            session.get.return_value = v_resp

            partial_order = sample_tiktok_order(status="AWAITING_COLLECTION")
            # GET returns only 1 of the 2 pending line IDs with matching tracking.
            partial_order["line_items"] = [{
                "id": "LINE-1",
                "display_status": "AWAITING_COLLECTION",
                "tracking_number": "1ZPARTIAL",
            }]
            post_calls = []

            def fake_tt(method, path, query=None, body=None):
                if method == "POST":
                    post_calls.append((method, path, body))
                return {"code": 0, "data": {"orders": [partial_order]}}

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9996,
                    "tiktokOrderId": "577739848470073678",
                    "pushPendingTracking": "1ZPARTIAL",
                    "pushPendingLineIds": ["LINE-1", "LINE-2"],
                })
                sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                ledger = imp.read_ledger("577739848470073678")
            self.assertEqual(post_calls, [])
            self.assertEqual(ledger.get("pushPendingTracking"), "1ZPARTIAL")
            self.assertNotIn("pushedTracking", ledger)

            # Legacy pending entry without pushPendingLineIds must also stay pending.
            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9996,
                    "tiktokOrderId": "577739848470073678",
                    "pushPendingTracking": "1ZPARTIAL",
                })
                sync._sync_one(session, "577739848470073678", dry_run=False, call_fn=fake_tt)
                legacy_ledger = imp.read_ledger("577739848470073678")
            self.assertEqual(legacy_ledger.get("pushPendingTracking"), "1ZPARTIAL")
            self.assertNotIn("pushedTracking", legacy_ledger)

    def test_incomplete_awaiting_scan_raises_instead_of_returning_partial(self):
        counter = {"n": 0}

        def fake_call(method, path, query=None, body=None):
            counter["n"] += 1
            return {"code": 0, "data": {"orders": [{"id": f"100000{counter['n']}"}], "next_page_token": f"tok-{counter['n']}"}}

        with self.assertRaisesRegex(RuntimeError, "incomplete"):
            sync.list_awaiting_tiktok_orders(call_fn=fake_call, max_pages=3)


if __name__ == "__main__":
    unittest.main()
