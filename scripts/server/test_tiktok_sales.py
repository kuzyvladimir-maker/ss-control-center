"""Unit tests for TikTok Shop sales projection and pagination."""
import unittest

from tiktok_sales import instant, read_sales

START = instant("2026-12-05T00:00:00Z")
END = instant("2026-12-06T23:59:59Z")


def make_order(oid, ts, status="AWAITING_SHIPMENT", total="39.00", currency="USD", items=1):
    return {
        "id": str(oid),
        "create_time": ts,
        "status": status,
        "payment": {"currency": currency, "total_amount": total},
        "line_items": [{"id": f"{oid}{i}", "display_status": status} for i in range(items)],
    }


class TikTokSalesTests(unittest.TestCase):
    def test_projects_statuses_units_and_paginates(self):
        pages = [
            {
                "code": 0,
                "data": {
                    "orders": [
                        make_order("577738370566557784", int(instant("2026-12-05T16:52:07Z").timestamp()),
                                   status="AWAITING_SHIPMENT", total="41.44", items=1),
                        make_order("577700000000000001", int(instant("2026-12-04T23:59:00Z").timestamp()),
                                   status="COMPLETED", total="39.00", items=1),
                    ],
                    "next_page_token": "p2",
                },
            },
            {
                "code": 0,
                "data": {
                    "orders": [
                        make_order("577739848470073678", int(instant("2026-12-06T06:38:12Z").timestamp()),
                                   status="CANCELLED", total="39.00", items=2),
                        make_order("577739848470073679", int(instant("2026-12-06T07:00:00Z").timestamp()),
                                   status="AWAITING_COLLECTION", total="78.00", items=2),
                        make_order("577739848470073680", int(instant("2026-12-06T08:00:00Z").timestamp()),
                                   status="UNPAID", total="55.00", items=1),
                    ],
                    "next_page_token": "",
                },
            },
        ]
        calls = []

        def fake_call(method, path, query=None, body=None):
            calls.append((method, path, query, body))
            return pages[len(calls) - 1]

        rows = read_sales(START, END, call_fn=fake_call)
        self.assertEqual(len(calls), 2)
        self.assertEqual(
            [(r["id"], r["status"], r["paid"], r["total"], r["units"]) for r in rows],
            [
                ("577738370566557784", "Unshipped", True, 41.44, 1),
                ("577739848470073678", "Cancelled", True, 39.0, 2),
                ("577739848470073679", "Shipped", True, 78.0, 2),
                ("577739848470073680", "Pending", False, 55.0, 1),
            ],
        )

    def test_rejects_currency_mismatch_or_pagination_loop(self):
        with self.assertRaisesRegex(RuntimeError, "currency"):
            read_sales(
                START, END,
                call_fn=lambda *a, **kw: {
                    "code": 0,
                    "data": {"orders": [make_order("577738370566557784", int(START.timestamp()), currency="GBP")]},
                },
            )
        with self.assertRaisesRegex(RuntimeError, "pagination"):
            read_sales(
                START, END,
                call_fn=lambda *a, **kw: {"code": 0, "data": {"orders": [], "next_page_token": "same"}},
            )


if __name__ == "__main__":
    unittest.main()
