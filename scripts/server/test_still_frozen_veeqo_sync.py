"""Unit tests for Still Frozen Veeqo -> Shopify fulfillment synchronization."""
import json
import os
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch

import still_frozen_veeqo_sync as sync


class SyncCancellationTests(unittest.TestCase):
    shop = {
        "SHOPIFY_STORE": "a3de02-41.myshopify.com",
        "SHOPIFY_API_VERSION": "2026-07",
        "SHOPIFY_ACCESS_TOKEN": "fixture",
    }

    def test_missing_fulfillment_scope_on_shipped_order_does_not_block_later_cancellation(self):
        ledgers = [
            ("#1005", {"state": "created", "shopifyOrderId": "5005", "veeqoOrderId": 1005}),
            ("#1006", {"state": "created", "shopifyOrderId": "5006", "veeqoOrderId": 1006}),
        ]
        veeqo_orders = {
            f"{sync.VEEQO}/orders/1005": {
                "id": 1005,
                "number": "#1005",
                "status": "shipped",
                "channel": {"id": sync.DIRECT_CHANNEL_ID},
                "allocations": [{
                    "shipment": {
                        "created_at": "2026-12-01T12:00:00Z",
                        "sub_carrier_id": "UPS",
                        "tracking_number": {"tracking_number": "1Z999"},
                    },
                }],
            },
            f"{sync.VEEQO}/orders/1006": {
                "id": 1006,
                "number": "#1006",
                "status": "awaiting_fulfillment",
                "channel": {"id": sync.DIRECT_CHANNEL_ID},
                "allocations": [],
            },
        }
        cancelled_urls = []
        written_ledgers = []

        def fake_get(url, params=None, timeout=None, allow_redirects=False):
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_orders[url]
            return resp

        def fake_put(url, timeout=None, **kwargs):
            cancelled_urls.append(url)
            return MagicMock(status_code=200)

        def fake_shopify(_shop, query, variables, **kwargs):
            if query == sync.FULFILLMENT_STATE:
                raise PermissionError("Shopify app lacks the fulfillment permission")
            if variables["id"].endswith("/5005"):
                return {"order": {
                    "id": variables["id"], "name": "#1005",
                    "cancelledAt": None, "displayFinancialStatus": "PAID",
                }}
            return {"order": {
                "id": variables["id"], "name": "#1006",
                "cancelledAt": "2026-12-03T02:39:17Z", "displayFinancialStatus": "PAID",
            }}

        session = MagicMock()
        session.headers = {}
        session.get.side_effect = fake_get
        session.put.side_effect = fake_put

        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.object(sync, "_ledgers", return_value=ledgers), \
             patch.object(sync, "read_ledger", side_effect=lambda n: dict(ledgers)[n]), \
             patch.object(sync.requests, "Session", return_value=session), \
             patch.object(sync, "shopify", side_effect=fake_shopify), \
             patch.object(sync, "write_ledger", side_effect=lambda num, data: written_ledgers.append((num, data))), \
             patch.object(sync, "_maybe_send_alert") as alert_mock:
            with self.assertRaises(PermissionError):
                sync.push_tracking(self.shop, "veeqo-key", dry_run=False)
            health = sync.read_sync_health()
            self.assertFalse(health["ok"])
            self.assertTrue(health["permissionBlocked"])
            self.assertIn("#1005", health["staleUnfulfilledOrders"])
            alert_mock.assert_called_once()

        self.assertEqual(cancelled_urls, [f"{sync.VEEQO}/orders/1006/cancel"])
        self.assertEqual(len(written_ledgers), 1)
        self.assertEqual(written_ledgers[0][0], "#1006")
        self.assertEqual(written_ledgers[0][1]["state"], "cancelled")

    def test_refunded_order_with_label_does_not_push_fulfillment_to_shopify(self):
        ledgers = [
            ("#1009", {"state": "created", "shopifyOrderId": "5009", "veeqoOrderId": 1009}),
        ]
        veeqo_order = {
            "id": 1009,
            "number": "#1009",
            "status": "shipped",
            "channel": {"id": sync.DIRECT_CHANNEL_ID},
            "allocations": [{
                "shipment": {
                    "created_at": "2026-12-01T12:00:00Z",
                    "sub_carrier_id": "UPS",
                    "tracking_number": {"tracking_number": "1Z888"},
                },
            }],
        }
        queries = []

        def fake_get(_url, params=None, timeout=None, allow_redirects=False):
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_order
            return resp

        def fake_shopify(_shop, query, variables, **kwargs):
            queries.append(query)
            return {"order": {
                "id": variables["id"], "name": "#1009",
                "cancelledAt": None, "displayFinancialStatus": "REFUNDED",
            }}

        session = MagicMock()
        session.headers = {}
        session.get.side_effect = fake_get

        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.object(sync, "_ledgers", return_value=ledgers), \
             patch.object(sync, "read_ledger", return_value=ledgers[0][1]), \
             patch.object(sync.requests, "Session", return_value=session), \
             patch.object(sync, "shopify", side_effect=fake_shopify), \
             patch.object(sync, "_maybe_send_alert"):
            sync.push_tracking(self.shop, "veeqo-key", dry_run=False)

        self.assertEqual(queries, [sync.ORDER_STATE])


class FulfillmentSyncHardeningTests(unittest.TestCase):
    shop = {
        "SHOPIFY_STORE": "a3de02-41.myshopify.com",
        "SHOPIFY_API_VERSION": "2026-07",
        "SHOPIFY_ACCESS_TOKEN": "fixture",
    }

    def _veeqo_shipped(self, oid, number, tracking, *, channel_id=None, created_at="2026-12-08T12:00:00Z", carrier="UPS"):
        return {
            "id": oid,
            "number": number,
            "status": "shipped",
            "channel": {"id": channel_id or sync.DIRECT_CHANNEL_ID},
            "allocations": [{
                "shipment": {
                    "created_at": created_at,
                    "sub_carrier_id": carrier,
                    "tracking_url": f"https://www.ups.com/track?tracknum={tracking}",
                    "tracking_number": {"tracking_number": tracking},
                },
            }],
        }

    def test_ambiguous_fulfillment_create_sets_pending_and_reconciles_via_get_only(self):
        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.object(sync.still_frozen_veeqo_import_mod if hasattr(sync, "still_frozen_veeqo_import_mod") else sync, "STATE_DIR", tmpdir):
            import still_frozen_veeqo_import as imp
            with patch.object(imp, "STATE_DIR", tmpdir):
                imp.write_ledger("#1008", {
                    "state": "created",
                    "shopifyOrderId": "7008",
                    "veeqoOrderId": 2008,
                })
                veeqo_order = self._veeqo_shipped(2008, "#1008", "1Z29K3E40200001008")
                session = MagicMock()
                session.headers = {}
                resp = MagicMock(status_code=200)
                resp.json.return_value = veeqo_order
                session.get.return_value = resp
                session.__enter__.return_value = session
                session.__exit__.return_value = False

                calls = []

                def shopify_ambiguous(_shop, query, variables, is_mutation=False):
                    calls.append((query, is_mutation))
                    if query == sync.ORDER_STATE:
                        return {"order": {
                            "id": variables["id"], "name": "#1008",
                            "cancelledAt": None, "displayFinancialStatus": "PAID",
                            "displayFulfillmentStatus": "UNFULFILLED",
                        }}
                    if query == sync.FULFILLMENT_STATE:
                        return {"order": {
                            "id": variables["id"], "name": "#1008",
                            "cancelledAt": None, "displayFinancialStatus": "PAID",
                            "displayFulfillmentStatus": "UNFULFILLED",
                            "fulfillments": [],
                            "fulfillmentOrders": {"nodes": [{
                                "id": "gid://shopify/FulfillmentOrder/9008",
                                "status": "OPEN",
                                "supportedActions": [{"action": "CREATE_FULFILLMENT"}],
                            }]},
                        }}
                    if query == sync.FULFILL:
                        raise RuntimeError("Shopify call network error")
                    raise AssertionError(f"Unexpected query {query}")

                with patch.object(sync.requests, "Session", return_value=session), \
                     patch.object(sync, "shopify", side_effect=shopify_ambiguous):
                    res = sync.sync_order_status(
                        self.shop, "vk", "#1008", push=True, ignore_grace=True,
                    )

                self.assertEqual(res["outcome"], "pending")
                self.assertEqual(res["pushPendingTracking"], "1Z29K3E40200001008")
                self.assertEqual(res["pushErrorCode"], "unknown")
                self.assertIsNone(res["pushedTracking"])

                # Next call with push=True OR reconcile_only=True must NOT resend FULFILL!
                calls.clear()

                def shopify_confirmed(_shop, query, variables, is_mutation=False):
                    calls.append((query, is_mutation))
                    if is_mutation:
                        raise AssertionError("Must NEVER mutate while pushPendingTracking is set!")
                    if query == sync.ORDER_STATE:
                        return {"order": {
                            "id": variables["id"], "name": "#1008",
                            "cancelledAt": None, "displayFinancialStatus": "PAID",
                            "displayFulfillmentStatus": "FULFILLED",
                        }}
                    if query == sync.FULFILLMENT_STATE:
                        return {"order": {
                            "id": variables["id"], "name": "#1008",
                            "cancelledAt": None, "displayFinancialStatus": "PAID",
                            "displayFulfillmentStatus": "FULFILLED",
                            "fulfillments": [{
                                "id": "gid://shopify/Fulfillment/5555",
                                "status": "SUCCESS",
                                "trackingInfo": [{"number": "1Z29K3E40200001008", "company": "UPS"}],
                            }],
                            "fulfillmentOrders": {"nodes": []},
                        }}
                    raise AssertionError(f"Unexpected query {query}")

                with patch.object(sync.requests, "Session", return_value=session), \
                     patch.object(sync, "shopify", side_effect=shopify_confirmed):
                    res2 = sync.sync_order_status(
                        self.shop, "vk", "#1008", reconcile_only=True,
                    )

                self.assertEqual(res2["outcome"], "synced")
                self.assertEqual(res2["pushedTracking"], "1Z29K3E40200001008")
                self.assertEqual(res2["fulfillmentId"], "gid://shopify/Fulfillment/5555")
                self.assertIsNone(res2["pushPendingTracking"])
                self.assertTrue(all(not is_mut for _, is_mut in calls))

    def test_already_fulfilled_in_shopify_marks_synced_without_mutating(self):
        import still_frozen_veeqo_import as imp
        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.object(imp, "STATE_DIR", tmpdir):
            imp.write_ledger("#1007", {
                "state": "created",
                "shopifyOrderId": "7358909055220",
                "veeqoOrderId": 2351884719,
            })
            veeqo_order = self._veeqo_shipped(2351884719, "#1007", "1Z29K3E40212091091")
            session = MagicMock()
            session.headers = {}
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_order
            session.get.return_value = resp
            session.__enter__.return_value = session
            session.__exit__.return_value = False

            def fake_shopify(_shop, query, variables, is_mutation=False):
                if is_mutation:
                    raise AssertionError("Should not create duplicate fulfillment")
                if query == sync.ORDER_STATE:
                    return {"order": {
                        "id": variables["id"], "name": "#1007",
                        "cancelledAt": None, "displayFinancialStatus": "PAID",
                        "displayFulfillmentStatus": "FULFILLED",
                    }}
                return {"order": {
                    "id": variables["id"], "name": "#1007",
                    "cancelledAt": None, "displayFinancialStatus": "PAID",
                    "displayFulfillmentStatus": "FULFILLED",
                    "fulfillments": [{
                        "id": "gid://shopify/Fulfillment/9991",
                        "status": "SUCCESS",
                        "trackingInfo": [{"number": "1Z29K3E40212091091", "company": "UPS"}],
                    }],
                    "fulfillmentOrders": {"nodes": []},
                }}

            with patch.object(sync.requests, "Session", return_value=session), \
                 patch.object(sync, "shopify", side_effect=fake_shopify):
                res = sync.sync_order_status(self.shop, "vk", "1007", push=True, ignore_grace=True)

            self.assertEqual(res["orderNumber"], "#1007")
            self.assertEqual(res["outcome"], "synced")
            self.assertEqual(res["pushedTracking"], "1Z29K3E40212091091")
            self.assertEqual(res["fulfillmentId"], "gid://shopify/Fulfillment/9991")

    def test_multi_package_order_is_held_safely(self):
        import still_frozen_veeqo_import as imp
        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.object(imp, "STATE_DIR", tmpdir):
            imp.write_ledger("#1010", {
                "state": "created",
                "shopifyOrderId": "7010",
                "veeqoOrderId": 2010,
            })
            veeqo_order = {
                "id": 2010,
                "number": "#1010",
                "status": "shipped",
                "channel": {"id": sync.DIRECT_CHANNEL_ID},
                "allocations": [
                    {"shipment": {"created_at": "2026-12-08T12:00:00Z", "sub_carrier_id": "UPS",
                                  "tracking_number": {"tracking_number": "1Z0000000000000001"}}},
                    {"shipment": {"created_at": "2026-12-08T12:01:00Z", "sub_carrier_id": "UPS",
                                  "tracking_number": {"tracking_number": "1Z0000000000000002"}}},
                ],
            }
            session = MagicMock()
            session.headers = {}
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_order
            session.get.return_value = resp
            session.__enter__.return_value = session
            session.__exit__.return_value = False

            with patch.object(sync.requests, "Session", return_value=session):
                res = sync.sync_order_status(self.shop, "vk", "#1010", push=True, ignore_grace=True)

            self.assertEqual(res["outcome"], "held_multi_package")
            self.assertTrue(res["multiPackageHold"])

    def test_throttled_mutation_clears_pending_marker_for_retry(self):
        import still_frozen_veeqo_import as imp
        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.object(imp, "STATE_DIR", tmpdir):
            imp.write_ledger("#1011", {
                "state": "created",
                "shopifyOrderId": "7011",
                "veeqoOrderId": 2011,
            })
            veeqo_order = self._veeqo_shipped(2011, "#1011", "1Z29K3E40200001011")
            session = MagicMock()
            session.headers = {}
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_order
            session.get.return_value = resp
            session.__enter__.return_value = session
            session.__exit__.return_value = False

            def shopify_throttled(_shop, query, variables, is_mutation=False):
                if query == sync.ORDER_STATE:
                    return {"order": {
                        "id": variables["id"], "name": "#1011",
                        "cancelledAt": None, "displayFinancialStatus": "PAID",
                        "displayFulfillmentStatus": "UNFULFILLED",
                    }}
                if query == sync.FULFILLMENT_STATE:
                    return {"order": {
                        "id": variables["id"], "name": "#1011",
                        "cancelledAt": None, "displayFinancialStatus": "PAID",
                        "displayFulfillmentStatus": "UNFULFILLED",
                        "fulfillments": [],
                        "fulfillmentOrders": {"nodes": [{
                            "id": "gid://shopify/FulfillmentOrder/9011",
                            "status": "OPEN",
                            "supportedActions": [{"action": "CREATE_FULFILLMENT"}],
                        }]},
                    }}
                if query == sync.FULFILL:
                    raise sync._ThrottledError("Shopify throttled fulfillment mutation (not executed)")
                raise AssertionError(f"Unexpected query {query}")

            with patch.object(sync.requests, "Session", return_value=session), \
                 patch.object(sync, "shopify", side_effect=shopify_throttled):
                res = sync.sync_order_status(self.shop, "vk", "#1011", push=True, ignore_grace=True)

            self.assertEqual(res["outcome"], "throttled")
            self.assertIsNone(res["pushPendingTracking"])

    def test_flag_validation_and_order_number_normalization(self):
        self.assertEqual(sync.normalize_order_number("1007"), "#1007")
        self.assertEqual(sync.normalize_order_number(" #1007 "), "#1007")
        with self.assertRaises(ValueError):
            sync.normalize_order_number("bad-order")
        with self.assertRaises(ValueError):
            sync.sync_order_status(self.shop, "vk", "#1007", push=False, ignore_grace=True)
        with self.assertRaises(ValueError):
            sync.sync_order_status(self.shop, "vk", "#1007", push=True, reconcile_only=True)

    def test_alert_deduplication_and_recovery(self):
        with tempfile.TemporaryDirectory() as tmpdir, \
             patch.object(sync, "STATE_DIR", tmpdir), \
             patch.dict(os.environ, {"STILL_FROZEN_DISABLE_ALERTS": "0"}):
            sent = []
            health_bad = {
                "ok": False,
                "permissionBlocked": True,
                "pendingOrders": [],
                "failedOrders": [],
            }
            self.assertTrue(sync._maybe_send_alert(health_bad, send_fn=lambda m: sent.append(m) or True))
            # Duplicate within cooldown is suppressed.
            self.assertFalse(sync._maybe_send_alert(health_bad, send_fn=lambda m: sent.append(m) or True))
            self.assertEqual(len(sent), 1)
            self.assertIn("ACCESS_DENIED", sent[0])

            # Recovery fires exactly once.
            health_ok = {"ok": True, "permissionBlocked": False, "pendingOrders": [], "failedOrders": []}
            self.assertTrue(sync._maybe_send_alert(health_ok, send_fn=lambda m: sent.append(m) or True))
            self.assertFalse(sync._maybe_send_alert(health_ok, send_fn=lambda m: sent.append(m) or True))
            self.assertEqual(len(sent), 2)
            self.assertIn("восстановлен", sent[1])


if __name__ == "__main__":
    unittest.main()
