"""Shopify packing projection, exact identity and line pagination."""
import unittest
from unittest.mock import MagicMock, patch

from still_frozen_order import OrderNotFound, lookup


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
        first = {"id": "gid1", "name": "#17", "customAttributes": [
            {"key": "Gift", "value": "Yes"}, {"key": "Private", "value": "fixture"}],
            "lineItems": page("line1", "next")}
        result, calls = self.run_read({"orders": {"nodes": [{"name": "#170"}, first]}},
                                     {"order": {"id": "gid1", "lineItems": page("line2")}})
        self.assertEqual(calls, [{"search": "name:#17", "after": None}, {"id": "gid1", "after": "next"}])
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


if __name__ == "__main__":
    unittest.main()
