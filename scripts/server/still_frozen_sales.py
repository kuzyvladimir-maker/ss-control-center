"""Read the Still Frozen Shopify order ledger without requesting any customer fields."""
from datetime import datetime, timezone
import re
import time
from decimal import Decimal

import requests


SALES = """query SalesOrders($search: String!, $after: String) {
  orders(first: 100, sortKey: CREATED_AT, query: $search, after: $after) {
    nodes { legacyResourceId name createdAt cancelledAt test
            displayFinancialStatus displayFulfillmentStatus
            totalPriceSet { shopMoney { amount currencyCode } }
            lineItems(first: 100) { nodes { sku quantity product { productType } }
                                    pageInfo { hasNextPage } } }
    pageInfo { endCursor hasNextPage }
  }
}"""


def instant(text):
    if not isinstance(text, str):
        raise ValueError("Invalid timestamp")
    date = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if date.tzinfo is None:
        raise ValueError("Timezone required")
    return date.astimezone(timezone.utc)


def is_service_line(line):
    """SF-DLV-* cooler / delivery code: priced into the order, not a product sold."""
    product_type = ((line.get("product") or {}).get("productType") or "").strip().lower()
    return (line.get("sku") or "").strip().lower().startswith("sf-dlv-") or product_type == "sf delivery code"


def product_units(order):
    items = order["lineItems"]
    if items["pageInfo"]["hasNextPage"]:
        raise RuntimeError("Incomplete order lines")
    return sum(int(line["quantity"]) for line in items["nodes"] if not is_service_line(line))


def project(order):
    money = order["totalPriceSet"]["shopMoney"]
    if money["currencyCode"] != "USD":
        raise RuntimeError("Unexpected shop currency")
    total = Decimal(money["amount"])
    if not total.is_finite() or total < 0:
        raise RuntimeError("Invalid order amount")
    state = order["displayFulfillmentStatus"]
    status = {"FULFILLED": "Shipped", "UNFULFILLED": "Unshipped",
              "PARTIALLY_FULFILLED": "Partially shipped"}.get(state, state.replace("_", " ").capitalize())
    refunded = str(order.get("displayFinancialStatus") or "").upper() in ("REFUNDED", "VOIDED")
    return {"id": str(order["legacyResourceId"]), "number": order["name"],
            "date": order["createdAt"], "total": float(total),
            "status": "Cancelled" if (order["cancelledAt"] or refunded) else status,
            "units": product_units(order)}


def read_sales(start, end, shop):
    domain = shop.get("SHOPIFY_STORE")
    version = shop.get("SHOPIFY_API_VERSION", "")
    if domain != "a3de02-41.myshopify.com" or not re.fullmatch(r"20\d{2}-(01|04|07|10)", version):
        raise RuntimeError("Still Frozen shop is not configured")
    url = f"https://{domain}/admin/api/{version}/graphql.json"
    # Shopify indexes order dates to seconds. Widen there and enforce precise
    # inclusive instants locally, including either edge of the requested day.
    start_text = start.isoformat(timespec="seconds")
    end_text = end.isoformat(timespec="seconds")
    search = f"created_at:>='{start_text}' created_at:<='{end_text}'"
    cursor = None
    cursors = set()
    orders = {}
    with requests.Session() as client:
        client.headers["X-Shopify-Access-Token"] = shop["SHOPIFY_ACCESS_TOKEN"]
        while True:
            for attempt in range(2):
                response = client.post(url, allow_redirects=False, timeout=(3, 8),
                                       json={"query": SALES, "variables": {"search": search, "after": cursor}})
                result = response.json() if response.status_code == 200 else {}
                errors = result.get("errors") or []
                if result.get("data") and not errors:
                    break
                throttled = response.status_code == 429 or (
                    errors and all(e.get("extensions", {}).get("code") == "THROTTLED" for e in errors))
                if not throttled or attempt:
                    raise RuntimeError("Shopify sales lookup failed")
                time.sleep(1)
            page = result["data"]["orders"]
            for order in page["nodes"]:
                if not order["test"] and start <= instant(order["createdAt"]) <= end:
                    row = project(order)
                    orders[row["id"]] = row
            if not page["pageInfo"]["hasNextPage"]:
                return list(orders.values())
            cursor = page["pageInfo"]["endCursor"]
            if not cursor or cursor in cursors:
                raise RuntimeError("Incomplete Shopify sales pagination")
            cursors.add(cursor)
