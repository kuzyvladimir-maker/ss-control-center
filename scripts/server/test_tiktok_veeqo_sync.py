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

    def test_one_business_day_ship_by_uses_paid_time_and_respects_stricter_rts_sla(self):
        import datetime as dt
        # Sun Dec 6, 2026 18:00 UTC (10:00 PT) -> Mon Dec 7 23:59:59 PT = 2026-12-08T07:59:59Z
        sun_paid = int(dt.datetime(2026, 12, 6, 18, 0, 0, tzinfo=dt.timezone.utc).timestamp())
        self.assertEqual(imp._one_business_day_ship_by_iso(sun_paid), "2026-12-08T07:59:59Z")
        # Wed Nov 25, 2026 -> skips Thanksgiving Thu Nov 26 -> Fri Nov 27 23:59:59 PT = 2026-11-28T07:59:59Z
        wed_before_tg = int(dt.datetime(2026, 11, 25, 18, 0, 0, tzinfo=dt.timezone.utc).timestamp())
        self.assertEqual(imp._one_business_day_ship_by_iso(wed_before_tg), "2026-11-28T07:59:59Z")
        # Thu Dec 31, 2026 -> skips New Year's Day (Fri Jan 1) + Sat/Sun -> Mon Jan 4, 2027 PT
        nye = int(dt.datetime(2026, 12, 31, 18, 0, 0, tzinfo=dt.timezone.utc).timestamp())
        self.assertEqual(imp._one_business_day_ship_by_iso(nye), "2027-01-05T07:59:59Z")

        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}

            def fake_request(method, url, **kwargs):
                resp = MagicMock(status_code=200)
                resp.json.return_value = [] if url.endswith("/orders") else [
                    {"title": "Advanced Detox Cleanse", "sellables": [{"id": 580855200, "sku_code": "ADV-DETOX_001-1P"}]}
                ]
                return resp

            session.request.side_effect = fake_request
            order = sample_tiktok_order(rts_sla=1796889599)  # Tue Dec 8 23:59:59 PT = 2026-12-09T07:59:59Z
            order["paid_time"] = sun_paid
            with patch.object(imp, "STATE_DIR", tmp), \
                 patch.object(imp.requests, "Session", return_value=session):
                res = imp.import_order(
                    "577739848470073678",
                    "veeqo-key",
                    dry_run=True,
                    call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [order]}},
                )
            # Tightened from Dec 8 PT (2-day TikTok SLA) to Dec 7 PT (1 business day from paid_time)
            self.assertEqual(res["dueDate"], "2026-12-08T07:59:59Z")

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

    def test_reseller_nested_carrier_and_amazon_shipping_detected_and_mismatch_held(self):
        # Real Veeqo reseller shape: sub_carrier_id/carrier_name are None, carrier lives in shipment.carrier.
        ups_order = {
            "status": "shipped",
            "allocations": [{
                "shipment": {
                    "created_at": "2026-11-10T19:18:01Z",
                    "sub_carrier_id": None,
                    "service_carrier_name": None,
                    "carrier_name": None,
                    "carrier": {"slug": "ups", "name": "UPS", "provider_type": "ups_reseller"},
                    "tracking_url": "https://www.ups.com/track?trackingNumber=1ZK11711YN30422287",
                    "tracking_number": {"tracking_number": "1ZK11711YN30422287"},
                }
            }],
        }
        kind, info = sync._inspect_shipments(ups_order)
        self.assertEqual(kind, "single")
        self.assertEqual(info[0], "1ZK11711YN30422287")
        self.assertEqual(info[1], "UPS")

        # Amazon Shipping reseller buying USPS label (even without sub_carrier_id) must resolve to USPS.
        amz_usps_order = {
            "status": "shipped",
            "allocations": [{
                "shipment": {
                    "created_at": "2026-12-06T19:00:00Z",
                    "sub_carrier_id": None,
                    "carrier": {"slug": "amazon_shipping_v2", "name": "Amazon Shipping"},
                    "tracking_number": {"tracking_number": "9300110990513382386384"},
                }
            }],
        }
        kind2, info2 = sync._inspect_shipments(amz_usps_order)
        self.assertEqual(kind2, "single")
        self.assertEqual(info2[1], "USPS")

        # Query param mentioning another carrier must not override FedEx or trigger false mismatch.
        fedex_query_order = {
            "status": "shipped",
            "allocations": [{
                "shipment": {
                    "created_at": "2026-12-06T19:00:00Z",
                    "sub_carrier_id": "FEDEX",
                    "tracking_url": "https://www.fedex.com/fedextrack/?ref=UPS_TEST",
                    "tracking_number": {"tracking_number": "383515760690"},
                }
            }],
        }
        kind_fq, info_fq = sync._inspect_shipments(fedex_query_order)
        self.assertEqual(kind_fq, "single")
        self.assertEqual(info_fq[1], "FEDEX")

        # Concrete conflicting tracking URL hostname must be held as carrier_mismatch.
        host_conflict_order = {
            "status": "shipped",
            "allocations": [{
                "shipment": {
                    "created_at": "2026-12-06T19:00:00Z",
                    "sub_carrier_id": "FEDEX",
                    "tracking_url": "https://www.ups.com/track?tracknum=383515760690",
                    "tracking_number": {"tracking_number": "383515760690"},
                }
            }],
        }
        kind_hc, info_hc = sync._inspect_shipments(host_conflict_order)
        self.assertEqual(kind_hc, "carrier_mismatch")
        self.assertIsNone(info_hc)

        # Carrier metadata conflicting with tracking format must be held (never burn TikTok 1-edit limit).
        mismatch_order = {
            "status": "shipped",
            "allocations": [{
                "shipment": {
                    "created_at": "2026-12-06T19:00:00Z",
                    "sub_carrier_id": "USPS",
                    "tracking_number": {"tracking_number": "1ZK11711YN30422287"},
                }
            }],
        }
        kind3, info3 = sync._inspect_shipments(mismatch_order)
        self.assertEqual(kind3, "carrier_mismatch")
        self.assertIsNone(info3)

        # Direct nested Amazon Logistics conflicting with explicit FEDEX must also be held.
        amz_logistics_conflict = {
            "status": "shipped",
            "allocations": [{
                "shipment": {
                    "created_at": "2026-12-06T19:00:00Z",
                    "sub_carrier_id": "FEDEX",
                    "carrier": {"name": "Amazon Logistics", "slug": "amazon_logistics"},
                    "tracking_number": {"tracking_number": "383515760690"},
                }
            }],
        }
        kind4, info4 = sync._inspect_shipments(amz_logistics_conflict)
        self.assertEqual(kind4, "carrier_mismatch")
        self.assertIsNone(info4)

    def test_reconciliation_preserves_original_pending_carrier_even_if_relabel_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            v_resp = MagicMock(status_code=200)
            # Veeqo was relabeled with conflicting carrier metadata while original UPS push was pending.
            v_resp.json.return_value = {
                "id": 9998,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-06T12:00:00Z",
                        "sub_carrier_id": "USPS",
                        "tracking_number": {"tracking_number": "1ZOTHER99999999999"},
                    }
                }],
            }
            session.get.return_value = v_resp
            session.put.return_value = MagicMock(status_code=200)

            tt_order = sample_tiktok_order(status="AWAITING_COLLECTION")
            tt_order["line_items"][0]["tracking_number"] = "1ZK11711YN30422287"

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9998,
                    "tiktokOrderId": "577739848470073678",
                    "pushPendingTracking": "1ZK11711YN30422287",
                    "pushPendingCarrier": "UPS",
                    "pushPendingLineIds": ["577739848470139214"],
                })
                outcome = sync._sync_one(
                    session,
                    "577739848470073678",
                    dry_run=False,
                    call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [tt_order]}},
                )
                ledger = imp.read_ledger("577739848470073678")
            self.assertEqual(outcome, "synced")
            self.assertEqual(ledger["pushedTracking"], "1ZK11711YN30422287")
            self.assertEqual(ledger["pushedCarrier"], "UPS")
            self.assertIn("UPS 1ZK11711YN30422287", str(session.put.call_args))

    def test_verify_get_timeout_keeps_pending_marker_and_raises_502_on_api_push(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9997,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-01T12:00:00Z",
                        "carrier": {"slug": "ups", "name": "UPS", "provider_type": "ups_reseller"},
                        "tracking_number": {"tracking_number": "1ZK11711YN30422287"},
                    }
                }],
            }
            session.get.return_value = v_resp
            get_count = {"n": 0}

            def fake_tt(method, path, query=None, body=None):
                if path == "/order/202309/orders":
                    get_count["n"] += 1
                    if get_count["n"] == 1:
                        return {"code": 0, "data": {"orders": [sample_tiktok_order(status="AWAITING_SHIPMENT")]}}
                    raise TimeoutError("verification GET timed out")
                if "shipping_providers" in path:
                    return {"code": 0, "data": {"shipping_providers": [{"id": "7117859084333745966", "name": "UPS"}]}}
                return {"code": 0, "data": {"package_id": "pkg-99"}}

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), \
                 patch.object(sync.requests, "Session", return_value=session):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9997,
                    "tiktokOrderId": "577739848470073678",
                })
                with self.assertRaises(RuntimeError):
                    sync.sync_order_status("veeqo-key", "577739848470073678", push=True, ignore_grace=True, call_fn=fake_tt)
                ledger = imp.read_ledger("577739848470073678")
            self.assertEqual(ledger.get("pushPendingTracking"), "1ZK11711YN30422287")
            self.assertEqual(ledger.get("pushPendingCarrier"), "UPS")
            self.assertIn("pushAcknowledgedAt", ledger)

    def test_sync_order_status_validates_booleans_blocks_cancel_and_propagates_503(self):
        with self.assertRaises(ValueError):
            sync.sync_order_status("veeqo-key", "577739848470073678", push="false")
        with self.assertRaises(ValueError):
            sync.sync_order_status("veeqo-key", "577739848470073678", push=False, ignore_grace="false")

        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}
            # 1) Veeqo 503 must raise RuntimeError (so HTTP bridge returns 502, not stale 200).
            session.get.return_value = MagicMock(status_code=503)
            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), \
                 patch.object(sync.requests, "Session", return_value=session):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9999,
                    "tiktokOrderId": "577739848470073678",
                })
                with self.assertRaises(RuntimeError):
                    sync.sync_order_status("veeqo-key", "577739848470073678", push=True)

            # 2) Unshipped Veeqo copy with cancelled TikTok order must NOT cancel via tracking endpoint.
            v_ok = MagicMock(status_code=200)
            v_ok.json.return_value = {
                "id": 9999,
                "number": "577739848470073678",
                "status": "awaiting_fulfillment",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [],
            }
            session.get.return_value = v_ok
            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), \
                 patch.object(sync.requests, "Session", return_value=session):
                st = sync.sync_order_status(
                    "veeqo-key",
                    "577739848470073678",
                    push=True,
                    call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [sample_tiktok_order(status="CANCELLED")]}},
                )
            session.put.assert_not_called()
            self.assertEqual(st["outcome"], "not_shipped")

    def test_sync_order_status_ignores_grace_when_requested_and_writes_veeqo_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}
            now_iso = sync.datetime.datetime.now(sync.datetime.timezone.utc).isoformat().replace("+00:00", "Z")
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9997,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": now_iso,
                        "carrier": {"slug": "ups", "name": "UPS", "provider_type": "ups_reseller"},
                        "tracking_number": {"tracking_number": "1ZK11711YN30422287"},
                    }
                }],
            }
            session.get.return_value = v_resp
            session.put.return_value = MagicMock(status_code=200)
            pushed = {"done": False}

            def fake_tt(method, path, query=None, body=None):
                if path == "/order/202309/orders":
                    o = sample_tiktok_order(status="AWAITING_COLLECTION" if pushed["done"] else "AWAITING_SHIPMENT")
                    if pushed["done"]:
                        o["line_items"][0]["tracking_number"] = "1ZK11711YN30422287"
                    return {"code": 0, "data": {"orders": [o]}}
                if "shipping_providers" in path:
                    return {"code": 0, "data": {"shipping_providers": [{"id": "7117859084333745966", "name": "UPS"}]}}
                pushed["done"] = True
                return {"code": 0, "data": {"package_id": "pkg-99"}}

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), \
                 patch.object(sync.requests, "Session", return_value=session):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9997,
                    "tiktokOrderId": "577739848470073678",
                })
                st = sync.sync_order_status("veeqo-key", "577739848470073678", push=True, ignore_grace=True, call_fn=fake_tt)
            self.assertEqual(st["pushedTracking"], "1ZK11711YN30422287")
            self.assertEqual(st["pushedCarrier"], "UPS")
            session.put.assert_called_once()
            self.assertIn("TikTok Shop tracking synced", str(session.put.call_args))

    def test_incomplete_awaiting_scan_raises_instead_of_returning_partial(self):
        counter = {"n": 0}

        def fake_call(method, path, query=None, body=None):
            counter["n"] += 1
            return {"code": 0, "data": {"orders": [{"id": f"100000{counter['n']}"}], "next_page_token": f"tok-{counter['n']}"}}

        with self.assertRaisesRegex(RuntimeError, "incomplete"):
            sync.list_awaiting_tiktok_orders(call_fn=fake_call, max_pages=3)

    def test_sync_order_status_verify_live_reads_tiktok_status_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp):
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9997,
                    "tiktokOrderId": "577739848470073678",
                })
                st_ok = sync.sync_order_status(
                    "veeqo-key",
                    "577739848470073678",
                    push=False,
                    verify_live=True,
                    call_fn=lambda m, p, query=None, body=None: {
                        "code": 0,
                        "data": {"orders": [sample_tiktok_order(status="AWAITING_SHIPMENT")]},
                    },
                )
                self.assertEqual(st_ok["outcome"], "live_checked")
                self.assertEqual(st_ok["liveOrderStatus"], "AWAITING_SHIPMENT")
                self.assertFalse(st_ok["liveHasTracking"])

                cancelled = sample_tiktok_order(status="CANCELLED")
                st_cancel = sync.sync_order_status(
                    "veeqo-key",
                    "577739848470073678",
                    push=False,
                    verify_live=True,
                    call_fn=lambda m, p, query=None, body=None: {
                        "code": 0,
                        "data": {"orders": [cancelled]},
                    },
                )
                self.assertEqual(st_cancel["liveOrderStatus"], "CANCELLED")
                self.assertFalse(st_cancel["liveHasTracking"])

                with_trk = sample_tiktok_order(status="AWAITING_COLLECTION")
                with_trk["line_items"][0]["tracking_number"] = "1ZLIVE999"
                st_trk = sync.sync_order_status(
                    "veeqo-key",
                    "577739848470073678",
                    push=False,
                    verify_live=True,
                    call_fn=lambda m, p, query=None, body=None: {
                        "code": 0,
                        "data": {"orders": [with_trk]},
                    },
                )
                self.assertEqual(st_trk["liveOrderStatus"], "AWAITING_COLLECTION")
                self.assertTrue(st_trk["liveHasTracking"])

                with self.assertRaises(RuntimeError):
                    sync.sync_order_status(
                        "veeqo-key",
                        "577739848470073678",
                        push=False,
                        verify_live=True,
                        call_fn=lambda m, p, query=None, body=None: {"code": 500, "data": None},
                    )

                with self.assertRaises(ValueError):
                    sync.sync_order_status("veeqo-key", "577739848470073678", verify_live="false")
                with self.assertRaises(ValueError):
                    sync.sync_order_status("veeqo-key", "577739848470073678", push=False, ignore_grace=True)

    def test_reconcile_only_confirms_pending_via_get_and_never_posts_when_pending_cleared(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = MagicMock()
            session.__enter__.return_value = session
            session.headers = {}
            v_resp = MagicMock(status_code=200)
            v_resp.json.return_value = {
                "id": 9998,
                "number": "577739848470073678",
                "status": "shipped",
                "channel": {"id": imp.TIKTOK_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-01T12:00:00Z",
                        "sub_carrier_id": "UPS",
                        "tracking_number": {"tracking_number": "1ZNEWLABEL12345678"},
                    }
                }],
            }
            session.get.return_value = v_resp
            session.put.return_value = MagicMock(status_code=200)
            calls = []

            def fake_tt(method, path, query=None, body=None):
                calls.append((method, path))
                if path == "/order/202309/orders":
                    o = sample_tiktok_order(status="AWAITING_COLLECTION")
                    o["line_items"][0]["tracking_number"] = "1ZPEND123456789012"
                    return {"code": 0, "data": {"orders": [o]}}
                raise AssertionError(f"Unexpected mutating call: {method} {path}")

            with patch.object(imp, "STATE_DIR", tmp), patch.object(sync, "STATE_DIR", tmp), \
                 patch.object(sync.requests, "Session", return_value=session):
                # 1) Pending marker present -> reconciles via GET only, zero POST.
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9998,
                    "tiktokOrderId": "577739848470073678",
                    "pushPendingTracking": "1ZPEND123456789012",
                    "pushPendingLineIds": ["577739848470139214"],
                    "pushPendingCarrier": "UPS",
                    "pushErrorCode": "unknown",
                })
                st1 = sync.sync_order_status(
                    "veeqo-key",
                    "577739848470073678",
                    reconcile_only=True,
                    call_fn=fake_tt,
                )
                self.assertEqual(st1["outcome"], "synced")
                self.assertEqual(st1["pushedTracking"], "1ZPEND123456789012")
                self.assertIsNone(st1["pushPendingTracking"])

                # 2) Pending already cleared AND Veeqo has a brand-new label -> ZERO TikTok POST!
                calls.clear()
                imp.write_ledger("577739848470073678", {
                    "state": "created",
                    "veeqoOrderId": 9998,
                    "tiktokOrderId": "577739848470073678",
                })
                st2 = sync.sync_order_status(
                    "veeqo-key",
                    "577739848470073678",
                    reconcile_only=True,
                    call_fn=fake_tt,
                )
                self.assertEqual(st2["outcome"], "not_pending")
                self.assertEqual(calls, [])

                with self.assertRaises(ValueError):
                    sync.sync_order_status("veeqo-key", "577739848470073678", push=True, reconcile_only=True)
                with self.assertRaises(ValueError):
                    sync.sync_order_status("veeqo-key", "577739848470073678", verify_live=True, reconcile_only=True)


if __name__ == "__main__":
    unittest.main()
