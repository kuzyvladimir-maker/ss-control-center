"""Read only the Still Frozen order fields used for packing and procurement."""
import re
import threading
import time

import requests


ORDER_ATTRIBUTES = {"Gift", "Hide prices on packing slip", "Gift note", "From",
                    "Arrival day", "Arrival date", "Ship date"}
LINE_PAGE = """lineItems(first: 40, after: $after) {
  nodes { id sku title variantTitle product { productType } customAttributes { key value } }
  pageInfo { hasNextPage endCursor }
}"""
SEARCH = """query FindPackingOrder($search: String!, $after: String) {
  orders(first: 2, query: $search) { nodes { id name customAttributes { key value } """ + LINE_PAGE + """ } }
}"""
MORE = """query MorePackingLines($id: ID!, $after: String!) {
  order(id: $id) { id """ + LINE_PAGE + """ }
}"""


class OrderNotFound(Exception):
    """No unique order with this exact store order number."""


_read_slots = threading.BoundedSemaphore(3)


def lookup(order_number, shop):
    if not isinstance(order_number, str) or not re.fullmatch(r"#\d{1,20}", order_number):
        raise ValueError("Invalid order number")
    domain = shop.get("SHOPIFY_STORE")
    version = shop.get("SHOPIFY_API_VERSION", "")
    if domain != "a3de02-41.myshopify.com" or not re.fullmatch(r"20\d{2}-(01|04|07|10)", version):
        raise RuntimeError("Still Frozen shop is not configured")
    url = f"https://{domain}/admin/api/{version}/graphql.json"
    with _read_slots:
        return _read_order(order_number, url, shop["SHOPIFY_ACCESS_TOKEN"])


def _read_order(order_number, url, token):
    with requests.Session() as session:
        session.headers["X-Shopify-Access-Token"] = token

        def query(document, variables):
            for attempt in range(2):
                response = session.post(url, json={"query": document, "variables": variables},
                                        allow_redirects=False, timeout=(3, 9))
                result = response.json() if response.status_code == 200 else {}
                errors = result.get("errors") or []
                if response.status_code == 200 and result.get("data") and not errors:
                    return result["data"]
                throttled = response.status_code == 429 or (
                    errors and all(e.get("extensions", {}).get("code") == "THROTTLED" for e in errors))
                if not throttled or attempt:
                    break
                time.sleep(1)
            raise RuntimeError("Shopify order lookup unavailable")

        result = query(SEARCH, {"search": "name:" + order_number, "after": None})
        matches = [o for o in result["orders"]["nodes"] if o["name"] == order_number]
        if len(matches) != 1:
            raise OrderNotFound("No unique matching Still Frozen order")
        order = matches[0]
        page = order["lineItems"]
        lines = []
        cursors = set()
        while True:
            for line in page["nodes"]:
                lines.append({**line, "customAttributes": [
                    a for a in line["customAttributes"] if a["key"] == "_sf_gift"
                ]})
            if not page["pageInfo"]["hasNextPage"]:
                break
            cursor = page["pageInfo"]["endCursor"]
            if not cursor or cursor in cursors:
                raise RuntimeError("Incomplete Shopify line pagination")
            cursors.add(cursor)
            next_order = query(MORE, {"id": order["id"], "after": cursor})["order"]
            if not next_order or next_order["id"] != order["id"]:
                raise RuntimeError("Shopify order changed during lookup")
            page = next_order["lineItems"]
    return {
        "id": order["id"], "name": order_number,
        "customAttributes": [a for a in order["customAttributes"] if a["key"] in ORDER_ATTRIBUTES],
        "lineItems": {"nodes": lines},
    }
