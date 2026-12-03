import unittest
from unittest.mock import Mock, patch

from still_frozen_sales import instant, read_sales


SHOP = {"SHOPIFY_STORE": "a3de02-41.myshopify.com", "SHOPIFY_API_VERSION": "2026-10", "SHOPIFY_ACCESS_TOKEN": "test"}
START = instant("2026-11-29T05:00:00Z")
END = instant("2026-12-01T04:59:59.999Z")


def order(i, date, **changes):
    return {"legacyResourceId": str(i), "name": f"#{i}", "createdAt": date, "cancelledAt": None,
            "test": False, "lineItems": {"pageInfo": {"hasNextPage": False}, "nodes": [
                {"sku": "SF-DLV-NY-0091", "quantity": 1, "product": {"productType": "SF delivery code"}},
                {"sku": "SF-14653909-S", "quantity": 1, "product": {"productType": "Desserts"}}]}, "displayFulfillmentStatus": "UNFULFILLED",
            "totalPriceSet": {"shopMoney": {"amount": "42.28", "currencyCode": "USD"}}, **changes}


def page(rows, cursor=None):
    return Mock(status_code=200, json=lambda: {"data": {"orders": {
        "nodes": rows, "pageInfo": {"endCursor": cursor, "hasNextPage": bool(cursor)}}}})


class Sales(unittest.TestCase):
    @patch("still_frozen_sales.requests.Session")
    def test_real_rows_and_inclusive_edges(self, session):
        post = session.return_value.__enter__.return_value.post
        first = order(1, START.isoformat())
        post.side_effect = [page([first, order(2, END.isoformat(), test=True)], "next"),
                            page([first, order(3, END.isoformat(), cancelledAt=END.isoformat()),
                                  order(4, "2026-12-01T05:00:00Z")])]
        rows = read_sales(START, END, SHOP)
        self.assertEqual([(o["id"], o["status"], o["total"]) for o in rows],
                         [("1", "Unshipped", 42.28), ("3", "Cancelled", 42.28)])
        self.assertEqual(post.call_args.kwargs["json"]["variables"]["after"], "next")
        self.assertEqual(set(rows[0]), {"id", "number", "status", "units", "date", "total"})
        self.assertEqual(rows[0]["units"], 1)  # delivery code is not a product sold

    @patch("still_frozen_sales.requests.Session")
    def test_incomplete_or_wrong_currency_is_not_an_empty_result(self, session):
        post = session.return_value.__enter__.return_value.post
        post.side_effect = [page([], "repeat"), page([], "repeat")]
        with self.assertRaisesRegex(RuntimeError, "pagination"):
            read_sales(START, END, SHOP)
        post.side_effect = [page([order(1, START.isoformat(), totalPriceSet={
            "shopMoney": {"amount": "20", "currencyCode": "CAD"}})])]
        with self.assertRaisesRegex(RuntimeError, "currency"):
            read_sales(START, END, SHOP)

    @patch("still_frozen_sales.requests.Session")
    def test_refunded_or_voided_orders_count_as_cancelled_even_without_cancelled_at(self, session):
        post = session.return_value.__enter__.return_value.post
        post.side_effect = [page([
            order(10, START.isoformat(), displayFinancialStatus="REFUNDED"),
            order(11, START.isoformat(), displayFinancialStatus="VOIDED"),
        ])]
        rows = read_sales(START, END, SHOP)
        self.assertEqual([(o["id"], o["status"]) for o in rows],
                         [("10", "Cancelled"), ("11", "Cancelled")])


if __name__ == "__main__":
    unittest.main()
