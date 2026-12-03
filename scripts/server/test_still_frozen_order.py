"""Shopify packing projection, exact identity and line pagination."""
import unittest
from unittest.mock import MagicMock, patch

from still_frozen_order import OrderNotFound, list_open_orders, lookup


class PackingOrderTests(unittest.TestCase):
    shop = {"SHOPIFY_STORE": "a3de02-41.myshopify.com", "SHOPIFY_API_VERSION": "2026-07",
            "SHOPIFY_ACCESS_TOKEN": "fixture"}

    def run_read(self, *pages):
        replies = []
        for data in pages:
            response = MagicMock(status_code=200)
            response.json.return_value = {"data": data}
            replies.append(response)
        with patch("still_frozen_order.requests.Session") as connect:
            post = connect.return_value.__enter__.return_value.post
            post.side_effect = replies
            result = lookup("#17", self.shop)
            return result, [call.kwargs["json"]["variables"] for call in post.call_args_list]

    def test_filters_customer_data_and_reads_every_line(self):
        def page(line_id, cursor=None):
            return {"nodes": [{"id": line_id, "sku": "item", "customAttributes": [
                {"key": "_sf_gift", "value": "yes"}, {"key": "Private", "value": "fixture"}]}],
                "pageInfo": {"hasNextPage": bool(cursor), "endCursor": cursor}}
        first = {"id": "gid1", "name": "#17",
                 "cancelledAt": "2026-12-03T02:39:17Z", "displayFinancialStatus": "PAID",
                 "customAttributes": [
            {"key": "Gift", "value": "Yes"}, {"key": "Private", "value": "fixture"}],
            "lineItems": page("line1", "next")}
        result, calls = self.run_read({"orders": {"nodes": [{"name": "#170"}, first]}},
                                     {"order": {"id": "gid1", "lineItems": page("line2")}})
        self.assertEqual(calls, [{"search": "name:#17", "after": None}, {"id": "gid1", "after": "next"}])
        self.assertEqual(result["cancelledAt"], "2026-12-03T02:39:17Z")
        self.assertEqual(result["displayFinancialStatus"], "PAID")
        self.assertEqual(result["customAttributes"], [{"key": "Gift", "value": "Yes"}])
        self.assertEqual([l["id"] for l in result["lineItems"]["nodes"]], ["line1", "line2"])
        self.assertNotIn("Private", repr(result))

    def test_no_partial_or_nearby_order(self):
        for nodes in ([], [{"name": "#170"}], [{"name": "#17"}, {"name": "#17"}]):
            with self.assertRaises(OrderNotFound):
                self.run_read({"orders": {"nodes": nodes}})

    def test_wrong_store_and_search_inputs_rejected_before_transport(self):
        with patch("still_frozen_order.requests.Session") as connect:
            with self.assertRaises(ValueError):
                lookup("#17 OR other", self.shop)
            with self.assertRaises(RuntimeError):
                lookup("#17", dict(self.shop, SHOPIFY_STORE="other.myshopify.com"))
            connect.assert_not_called()

    def test_throttled_read_is_retried_once_and_other_errors_are_not(self):
        for code, attempts in (("THROTTLED", 2), ("ACCESS_DENIED", 1)):
            with self.subTest(code=code), patch("still_frozen_order.requests.Session") as connect, \
                 patch("still_frozen_order.time.sleep") as pause:
                post = connect.return_value.__enter__.return_value.post
                post.return_value.status_code = 200
                post.return_value.json.return_value = {"errors": [{"extensions": {"code": code}}]}
                with self.assertRaises(RuntimeError):
                    lookup("#17", self.shop)
                self.assertEqual(post.call_count, attempts)
                self.assertEqual(pause.call_count, attempts - 1)

    def test_list_open_orders_skips_test_and_cancelled_and_filters_attributes(self):
        response = MagicMock(status_code=200)
        response.json.return_value = {
            "data": {
                "orders": {
                    "nodes": [
                        {
                            "id": "gid://shopify/Order/1",
                            "legacyResourceId": "1",
                            "name": "#1005",
                            "createdAt": "2026-11-30T19:32:33Z",
                            "cancelledAt": None,
                            "closedAt": None,
                            "test": False,
                            "displayFinancialStatus": "PAID",
                            "displayFulfillmentStatus": "UNFULFILLED",
                            "currentTotalPriceSet": {"shopMoney": {"amount": "150.44", "currencyCode": "USD"}},
                            "shippingLine": {"title": "Frozen 2-day delivery", "originalPriceSet": {"shopMoney": {"amount": "0.0"}}},
                            "risk": {"assessments": [{"riskLevel": "LOW"}, {"riskLevel": "MEDIUM"}]},
                            "shippingAddress": {"city": "Denver", "provinceCode": "CO", "countryCodeV2": "US"},
                            "customAttributes": [{"key": "Ship date", "value": "2026-12-09"}, {"key": "Private", "value": "secret"}],
                            "lineItems": {
                                "nodes": [{
                                    "id": "gid://shopify/LineItem/99",
                                    "sku": "SF-15973710215-M",
                                    "title": "Casserole",
                                    "variantTitle": "Multipack of 6",
                                    "quantity": 1,
                                    "image": {"url": "https://cdn.shopify.com/x.jpg"},
                                    "product": {"productType": "Frozen Food"},
                                    "customAttributes": [{"key": "_sf_gift", "value": "yes"}, {"key": "Secret", "value": "x"}],
                                }],
                                "pageInfo": {"hasNextPage": False, "endCursor": None},
                            },
                        },
                        {
                            "id": "gid://shopify/Order/2",
                            "legacyResourceId": "2",
                            "name": "#1006",
                            "test": True,
                            "cancelledAt": None,
                            "closedAt": None,
                            "displayFulfillmentStatus": "UNFULFILLED",
                            "lineItems": {"nodes": [], "pageInfo": {"hasNextPage": False}},
                        },
                        {
                            "id": "gid://shopify/Order/3",
                            "legacyResourceId": "3",
                            "name": "#1003",
                            "test": False,
                            "cancelledAt": "2026-11-23T14:43:46Z",
                            "closedAt": None,
                            "displayFulfillmentStatus": "UNFULFILLED",
                            "lineItems": {"nodes": [], "pageInfo": {"hasNextPage": False}},
                        },
                        {
                            "id": "gid://shopify/Order/4",
                            "legacyResourceId": "4",
                            "name": "#1008",
                            "test": False,
                            "cancelledAt": None,
                            "closedAt": None,
                            "displayFinancialStatus": "REFUNDED",
                            "displayFulfillmentStatus": "UNFULFILLED",
                            "lineItems": {"nodes": [], "pageInfo": {"hasNextPage": False}},
                        },
                    ],
                    "pageInfo": {"hasNextPage": False, "endCursor": None},
                }
            }
        }
        with patch("still_frozen_order.requests.Session") as connect:
            connect.return_value.__enter__.return_value.post.return_value = response
            rows = list_open_orders(self.shop)
        self.assertEqual([r["name"] for r in rows], ["#1005"])
        self.assertEqual(rows[0]["riskLevel"], "MEDIUM")
        self.assertEqual(rows[0]["totalPrice"], 150.44)
        self.assertEqual(rows[0]["customAttributes"], [{"key": "Ship date", "value": "2026-12-09"}])
        self.assertNotIn("Private", repr(rows))
        self.assertNotIn("Secret", repr(rows))


if __name__ == "__main__":
    unittest.main()
