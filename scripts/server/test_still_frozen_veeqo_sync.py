"""Cancellation mirroring must still run when fulfillment tracking is blocked."""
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

        def fake_get(url, timeout=None):
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_orders[url]
            return resp

        def fake_put(url, timeout=None):
            cancelled_urls.append(url)
            return MagicMock(status_code=200)

        def fake_shopify(_shop, query, variables):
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

        with patch.object(sync, "_ledgers", return_value=ledgers), \
             patch.object(sync.requests, "Session", return_value=session), \
             patch.object(sync, "shopify", side_effect=fake_shopify), \
             patch.object(sync, "write_ledger", side_effect=lambda num, data: written_ledgers.append((num, data))):
            with self.assertRaises(PermissionError):
                sync.push_tracking(self.shop, "veeqo-key", dry_run=False)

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

        def fake_get(_url, timeout=None):
            resp = MagicMock(status_code=200)
            resp.json.return_value = veeqo_order
            return resp

        def fake_shopify(_shop, query, variables):
            queries.append(query)
            return {"order": {
                "id": variables["id"], "name": "#1009",
                "cancelledAt": None, "displayFinancialStatus": "REFUNDED",
            }}

        session = MagicMock()
        session.headers = {}
        session.get.side_effect = fake_get

        with patch.object(sync, "_ledgers", return_value=ledgers), \
             patch.object(sync.requests, "Session", return_value=session), \
             patch.object(sync, "shopify", side_effect=fake_shopify):
            sync.push_tracking(self.shop, "veeqo-key", dry_run=False)

        self.assertEqual(queries, [sync.ORDER_STATE])


if __name__ == "__main__":
    unittest.main()
