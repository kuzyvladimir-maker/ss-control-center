"""Read only the Still Frozen order fields used for packing and procurement."""
import re
import threading
import time

import requests


ORDER_ATTRIBUTES = {"Gift", "Hide prices on packing slip", "Gift note", "From",
                    "Arrival day", "Arrival date", "Ship date"}
LINE_PAGE = """lineItems(first: 40, after: $after) {
  nodes { id sku title variantTitle product { productType temp: metafield(namespace: "custom", key: "temp") { value } } customAttributes { key value } }
  pageInfo { hasNextPage endCursor }
}"""
SEARCH = """query FindPackingOrder($search: String!, $after: String) {
  orders(first: 2, query: $search) { nodes { id name cancelledAt displayFinancialStatus customAttributes { key value } """ + LINE_PAGE + """ } }
}"""
MORE = """query MorePackingLines($id: ID!, $after: String!) {
  order(id: $id) { id """ + LINE_PAGE + """ }
}"""
OPEN_LINE_PAGE = """lineItems(first: 40, after: $lineAfter) {
  nodes { id sku title variantTitle quantity image { url } product { productType temp: metafield(namespace: "custom", key: "temp") { value } } customAttributes { key value } }
  pageInfo { hasNextPage endCursor }
}"""
OPEN_ORDERS = """query OpenStillFrozenOrders($after: String, $lineAfter: String) {
  orders(first: 50, sortKey: CREATED_AT, reverse: true, query: "fulfillment_status:unfulfilled status:open", after: $after) {
    nodes {
      id legacyResourceId name createdAt cancelledAt closedAt test
      displayFinancialStatus displayFulfillmentStatus
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      shippingLine { title originalPriceSet { shopMoney { amount } } }
      risk { assessments { riskLevel } }
      shippingAddress { city provinceCode countryCodeV2 }
      customAttributes { key value }
      """ + OPEN_LINE_PAGE + """
    }
    pageInfo { hasNextPage endCursor }
  }
}"""
MORE_OPEN_LINES = """query MoreOpenStillFrozenLines($id: ID!, $lineAfter: String!) {
  order(id: $id) { id """ + OPEN_LINE_PAGE + """ }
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
        "cancelledAt": order.get("cancelledAt"),
        "displayFinancialStatus": order.get("displayFinancialStatus"),
        "customAttributes": [a for a in order["customAttributes"] if a["key"] in ORDER_ATTRIBUTES],
        "lineItems": {"nodes": lines},
    }


def _highest_risk(risk_obj):
    order = {"HIGH": 3, "MEDIUM": 2, "LOW": 1}
    best = None
    best_rank = 0
    for item in ((risk_obj or {}).get("assessments") or []):
        lvl = str((item or {}).get("riskLevel") or "").upper()
        if order.get(lvl, 0) > best_rank:
            best_rank = order[lvl]
            best = lvl
    return best


def list_open_orders(shop):
    """List open, unfulfilled, non-test, non-cancelled Still Frozen orders
    without requesting customer PII (name/email/phone/street)."""
    domain = shop.get("SHOPIFY_STORE")
    version = shop.get("SHOPIFY_API_VERSION", "")
    if domain != "a3de02-41.myshopify.com" or not re.fullmatch(r"20\d{2}-(01|04|07|10)", version):
        raise RuntimeError("Still Frozen shop is not configured")
    url = f"https://{domain}/admin/api/{version}/graphql.json"
    with _read_slots:
        return _read_open_orders(url, shop["SHOPIFY_ACCESS_TOKEN"])


def _read_open_orders(url, token):
    orders_out = []
    seen_ids = set()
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
            raise RuntimeError("Shopify open orders lookup unavailable")

        cursor = None
        cursors = set()
        while True:
            page = query(OPEN_ORDERS, {"after": cursor, "lineAfter": None})["orders"]
            for order in page["nodes"]:
                if order.get("test") or order.get("cancelledAt") or order.get("closedAt"):
                    continue
                if str(order.get("displayFinancialStatus") or "").upper() in ("REFUNDED", "VOIDED"):
                    continue
                if str(order.get("displayFulfillmentStatus") or "").upper() == "FULFILLED":
                    continue
                oid = str(order.get("legacyResourceId") or "")
                if not oid or oid in seen_ids:
                    continue
                seen_ids.add(oid)
                line_page = order.get("lineItems") or {"nodes": [], "pageInfo": {"hasNextPage": False}}
                lines = []
                line_cursors = set()
                while True:
                    for line in line_page["nodes"]:
                        lines.append({
                            "id": line.get("id"),
                            "sku": line.get("sku") or "",
                            "title": line.get("title") or "",
                            "variantTitle": line.get("variantTitle") or "",
                            "quantity": int(line.get("quantity") or 1),
                            "imageUrl": (line.get("image") or {}).get("url"),
                            "product": line.get("product") or {},
                            "customAttributes": [
                                a for a in (line.get("customAttributes") or []) if a.get("key") == "_sf_gift"
                            ],
                        })
                    if not (line_page.get("pageInfo") or {}).get("hasNextPage"):
                        break
                    lcur = line_page["pageInfo"].get("endCursor")
                    if not lcur or lcur in line_cursors:
                        raise RuntimeError("Incomplete Shopify open-order line pagination")
                    line_cursors.add(lcur)
                    next_order = query(MORE_OPEN_LINES, {"id": order["id"], "lineAfter": lcur})["order"]
                    if not next_order or next_order["id"] != order["id"]:
                        raise RuntimeError("Shopify order changed during open-order lookup")
                    line_page = next_order["lineItems"]

                money = ((order.get("currentTotalPriceSet") or {}).get("shopMoney") or {})
                ship_line = order.get("shippingLine") or {}
                ship_money = ((ship_line.get("originalPriceSet") or {}).get("shopMoney") or {})
                addr = order.get("shippingAddress") or {}
                orders_out.append({
                    "id": order["id"],
                    "legacyResourceId": oid,
                    "name": order["name"],
                    "createdAt": order.get("createdAt"),
                    "displayFinancialStatus": order.get("displayFinancialStatus"),
                    "displayFulfillmentStatus": order.get("displayFulfillmentStatus"),
                    "totalPrice": float(money.get("amount") or 0),
                    "currencyCode": money.get("currencyCode") or "USD",
                    "shippingService": ship_line.get("title"),
                    "shippingPrice": float(ship_money.get("amount") or 0),
                    "riskLevel": _highest_risk(order.get("risk")),
                    "dest": {
                        "city": addr.get("city"),
                        "state": addr.get("provinceCode"),
                        "country": addr.get("countryCodeV2"),
                    },
                    "customAttributes": [
                        a for a in (order.get("customAttributes") or []) if a.get("key") in ORDER_ATTRIBUTES
                    ],
                    "lineItems": {"nodes": lines},
                })
            if not (page.get("pageInfo") or {}).get("hasNextPage"):
                break
            cursor = page["pageInfo"].get("endCursor")
            if not cursor or cursor in cursors:
                raise RuntimeError("Incomplete Shopify open-orders pagination")
            cursors.add(cursor)
    return orders_out
