"""Bring a paid Still Frozen Shopify order into Veeqo when Veeqo's own import skipped it.

Why: Veeqo keeps only the first 250 variants of a Shopify product. The delivery
line `SF-DLV-<state>-<code>` of most states is a variant Veeqo never pulled, and
Veeqo then drops the whole order (docs/wiki/still-frozen-veeqo-import-gap.md).

What this does, on the server (customer address never leaves Shopify -> Veeqo):
  1. reads the order from Shopify (must be PAID, open, unfulfilled, not a test);
  2. does nothing when Veeqo already holds that order number in either Still Frozen store;
  3. maps every product line to the Veeqo sellable with the same SKU (the unknown
     delivery line is left out; its price is the order's delivery cost anyway);
  4. creates the Veeqo order with ONE POST. An unclear answer is never retried:
     the next call re-reads Veeqo first.

A per-order lock plus a ledger file keep two callers from creating it twice.
"""
import contextlib
import datetime
import fcntl
import json
import os
import re
import time

import requests

SHOPIFY_CHANNEL_ID = 1212612  # Veeqo store "Still Frozen" (shopify): Veeqo's own import
# Veeqo refuses API-created orders on a marketplace store ("unable to be created
# with this channel type"), so imported orders live in this internal direct store.
DIRECT_CHANNEL_ID = 1281567   # Veeqo store "Still Frozen Direct" (direct)
STILL_FROZEN_CHANNELS = {SHOPIFY_CHANNEL_ID, DIRECT_CHANNEL_ID}
SHOP_DOMAIN = "a3de02-41.myshopify.com"
VEEQO = "https://api.veeqo.com"
MIN_AGE_SECONDS = 10 * 60     # order with a delivery line Veeqo cannot know
MAX_WAIT_SECONDS = 2 * 60 * 60  # any other order: give Veeqo's own import two hours
STATE_DIR = "/root/.openclaw/workspace/data/still_frozen_veeqo_import"
NOTE = "Imported by SS Command Center from Shopify (Veeqo skipped this order: delivery-code variant unknown to Veeqo)."

ORDER_QUERY = """query ImportOrder($search: String!) {
  orders(first: 2, query: $search) { nodes {
    id legacyResourceId name createdAt test cancelledAt closedAt email phone
    displayFinancialStatus displayFulfillmentStatus currencyCode
    currentTotalPriceSet { shopMoney { amount } }
    currentTotalTaxSet { shopMoney { amount } }
    currentTotalDiscountsSet { shopMoney { amount } }
    shippingLine { title originalPriceSet { shopMoney { amount } } }
    shippingAddress { firstName lastName company address1 address2 city provinceCode zip countryCodeV2 phone }
    customAttributes { key value }
    lineItems(first: 100) {
      nodes { id sku title quantity currentQuantity requiresShipping
              originalUnitPriceSet { shopMoney { amount } }
              discountedUnitPriceSet { shopMoney { amount } } }
      pageInfo { hasNextPage }
    }
  } }
}"""


class ImportRefused(Exception):
    """A deliberate, safe refusal. `code` is machine-readable."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _money(node):
    return float((((node or {}).get("shopMoney") or {}).get("amount")) or 0)


def _is_delivery_sku(sku):
    return bool(re.match(r"^SF-DLV-", (sku or "").strip(), re.I))


def _read_shopify(order_number, shop):
    domain, version = shop.get("SHOPIFY_STORE"), shop.get("SHOPIFY_API_VERSION", "")
    if domain != SHOP_DOMAIN or not re.fullmatch(r"20\d{2}-(01|04|07|10)", version):
        raise RuntimeError("Still Frozen shop is not configured")
    response = requests.post(
        f"https://{domain}/admin/api/{version}/graphql.json",
        json={"query": ORDER_QUERY, "variables": {"search": "name:" + order_number}},
        headers={"X-Shopify-Access-Token": shop["SHOPIFY_ACCESS_TOKEN"]},
        allow_redirects=False, timeout=(3, 15))
    body = response.json() if response.status_code == 200 else {}
    if response.status_code != 200 or body.get("errors") or not body.get("data"):
        raise RuntimeError("Shopify order lookup unavailable")
    matches = [o for o in body["data"]["orders"]["nodes"] if o["name"] == order_number]
    if len(matches) != 1:
        raise ImportRefused("ORDER_NOT_FOUND", "No unique Still Frozen order with this number")
    return matches[0]


def _veeqo(session, method, path, **kwargs):
    return session.request(method, VEEQO + path, timeout=(5, 40), **kwargs)


def _find_in_veeqo(session, order_number):
    """Veeqo orders with this exact number in either Still Frozen store, any status,
    live copies first. Lists each store in full: Veeqo's text search is fuzzy and
    paged, and missed an order created seconds earlier (duplicate #1005, 2026-12-01)."""
    found = []
    for channel_id in sorted(STILL_FROZEN_CHANNELS):
        page = 1
        while True:
            response = _veeqo(session, "GET", "/orders", params={
                "channel_ids[]": channel_id, "page_size": 100, "page": page})
            if response.status_code != 200 or not isinstance(response.json(), list):
                raise RuntimeError("Veeqo order list unavailable")
            rows = response.json()
            if any((o.get("channel") or {}).get("id") != channel_id for o in rows):
                raise RuntimeError("Veeqo ignored the store filter")
            found += [o for o in rows if str(o.get("number") or "").strip() == order_number]
            if len(rows) < 100:
                break
            page += 1
            if page > 200:
                raise RuntimeError("Veeqo order list too long")
    return sorted(found, key=lambda o: str(o.get("status") or "") == "cancelled")


def _find_sellable(session, sku):
    response = _veeqo(session, "GET", "/products", params={"query": sku, "page_size": 20})
    if response.status_code != 200 or not isinstance(response.json(), list):
        raise RuntimeError("Veeqo product search unavailable")
    hits = [v["id"] for p in response.json() for v in p.get("sellables", [])
            if (v.get("sku_code") or "") == sku]
    return hits[0] if len(hits) == 1 else None


def _attr(order, key):
    for a in order.get("customAttributes") or []:
        if a.get("key") == key:
            return (a.get("value") or "").strip()
    return ""


def _plan(order, session):
    if order.get("test"):
        raise ImportRefused("TEST_ORDER", "Test order")
    if order.get("cancelledAt") or order.get("closedAt"):
        raise ImportRefused("ORDER_CLOSED", "Order is cancelled or closed")
    if str(order.get("displayFinancialStatus") or "").upper() != "PAID":
        raise ImportRefused("NOT_PAID", "Order is not fully paid")
    if str(order.get("displayFulfillmentStatus") or "").upper() != "UNFULFILLED":
        raise ImportRefused("NOT_UNFULFILLED", "Order is not unfulfilled")
    address = order.get("shippingAddress") or {}
    if not (address.get("address1") and address.get("city") and address.get("zip")
            and address.get("countryCodeV2")):
        raise ImportRefused("NO_ADDRESS", "Order has no complete shipping address")
    page = order["lineItems"]
    if page["pageInfo"]["hasNextPage"]:
        raise ImportRefused("TOO_MANY_LINES", "Order has more than 100 lines")

    lines, skipped = [], []
    for line in page["nodes"]:
        quantity = int(line.get("currentQuantity") if line.get("currentQuantity") is not None
                       else line.get("quantity") or 0)
        if quantity <= 0:
            continue
        sku = (line.get("sku") or "").strip()
        sellable_id = _find_sellable(session, sku) if sku else None
        if sellable_id is None:
            if _is_delivery_sku(sku):
                skipped.append(sku)
                continue
            raise ImportRefused("SELLABLE_MISSING", f"Product {sku or '(no SKU)'} is not in Veeqo")
        lines.append({
            "sellable_id": sellable_id, "quantity": quantity, "tax_rate": 0,
            "price_per_unit": _money(line.get("discountedUnitPriceSet")),
            "remote_id": str(line["id"]).rsplit("/", 1)[-1],
        })
    if not lines:
        raise ImportRefused("NO_LINES", "Order has no shippable product lines")
    # Veeqo's own import takes seconds when it works (#1004). An order with a
    # delivery line Veeqo does not know will never arrive by itself, so a short
    # wait is enough; anything else gets a long one before we step in.
    created = datetime.datetime.fromisoformat(order["createdAt"].replace("Z", "+00:00"))
    age = (datetime.datetime.now(datetime.timezone.utc) - created).total_seconds()
    if age < (MIN_AGE_SECONDS if skipped else MAX_WAIT_SECONDS):
        raise ImportRefused("TOO_RECENT", "Veeqo may still import this order by itself")
    return {"lines": lines, "skipped_delivery": skipped, "address": address}


def _address_payload(order, address):
    return {
        "first_name": address.get("firstName") or "", "last_name": address.get("lastName") or "",
        "company": address.get("company") or "", "address1": address.get("address1") or "",
        "address2": address.get("address2") or "", "city": address.get("city") or "",
        "state": address.get("provinceCode") or "", "zip": address.get("zip") or "",
        "country": address.get("countryCodeV2") or "US",
        "phone": address.get("phone") or order.get("phone") or "",
        "email": order.get("email") or "",
    }


def _customer_id(session, order, address):
    email = (order.get("email") or "").strip()
    if email:
        found = _veeqo(session, "GET", "/customers", params={"query": email, "page_size": 20})
        if found.status_code == 200 and isinstance(found.json(), list):
            for customer in found.json():
                if (customer.get("email") or "").strip().lower() == email.lower():
                    return customer["id"]
    payload = _address_payload(order, address)
    response = _veeqo(session, "POST", "/customers", json={"customer": {
        "email": email, "phone": payload["phone"], "mobile": payload["phone"],
        "customer_type": "retail", "billing_address_attributes": payload,
    }})
    if response.status_code not in (200, 201) or not (response.json() or {}).get("id"):
        raise RuntimeError(f"Veeqo customer create failed (HTTP {response.status_code})")
    return response.json()["id"]


def _ledger_path(order_number):
    return os.path.join(STATE_DIR, order_number.lstrip("#") + ".json")


def write_ledger(order_number, data):
    """Replace the ledger in one step, so a crash never leaves half a file."""
    os.makedirs(STATE_DIR, exist_ok=True)
    path = _ledger_path(order_number)
    with open(path + ".tmp", "w") as fh:
        json.dump(data, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(path + ".tmp", path)


def read_ledger(order_number):
    try:
        with open(_ledger_path(order_number)) as fh:
            return json.load(fh)
    except FileNotFoundError:
        return None


@contextlib.contextmanager
def order_lock(order_number, state_dir=None):
    """Per-order exclusive lock shared by import and fulfillment sync."""
    if not isinstance(order_number, str) or not re.fullmatch(r"#\d{1,20}", order_number):
        raise ValueError("Invalid order number")
    base = state_dir or STATE_DIR
    os.makedirs(base, exist_ok=True)
    lock_path = os.path.join(base, order_number.lstrip("#") + ".json.lock")
    with open(lock_path, "w") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def import_order(order_number, shop, veeqo_key, dry_run=False):
    """Returns {"status": "exists"|"created"|"would_create", "veeqoOrderId": int|None, ...}.
    Raises ImportRefused for a safe refusal, RuntimeError when the outcome is unknown."""
    if not isinstance(order_number, str) or not re.fullmatch(r"#\d{1,20}", order_number):
        raise ValueError("Invalid order number")
    with order_lock(order_number):
        with requests.Session() as session:
            session.headers["x-api-key"] = veeqo_key
            existing = _find_in_veeqo(session, order_number)
            ledger = read_ledger(order_number)
            if existing:
                ours = [o for o in existing if (o.get("channel") or {}).get("id") == DIRECT_CHANNEL_ID
                        and str(o.get("status") or "") != "cancelled"]
                if ours and not dry_run and (ledger or {}).get("state") != "created":
                    # Our copy exists but the ledger does not say so (an earlier POST
                    # whose answer was lost, or a copy made by hand): adopt it, so
                    # the tracking step can find it.
                    write_ledger(order_number, {
                        "state": "created", "at": time.time(), "veeqoOrderId": ours[0]["id"],
                        "shopifyOrderId": _read_shopify(order_number, shop).get("legacyResourceId")})
                return {"status": "exists", "veeqoOrderId": existing[0]["id"],
                        "veeqoStatus": existing[0].get("status"), "copies": len(existing),
                        "live": sum(1 for o in existing if str(o.get("status") or "") != "cancelled")}
            if ledger and ledger.get("state") == "created":
                # We created it and Veeqo no longer lists it: never create it again.
                raise ImportRefused("ALREADY_IMPORTED", "This order was imported earlier and is no longer listed in Veeqo")
            if ledger and ledger.get("state") == "posting":
                # A POST went out and its result was never confirmed. Veeqo does not
                # list the order now, but that proves nothing: a second POST could
                # make a duplicate. Only a person may clear this (delete the ledger
                # file after checking Veeqo).
                raise ImportRefused("UNCONFIRMED_ATTEMPT", "An earlier import attempt has no confirmed outcome; check Veeqo by hand")
            order = _read_shopify(order_number, shop)
            plan = _plan(order, session)
            if dry_run:
                return {"status": "would_create", "veeqoOrderId": None,
                        "lines": [{"sellable_id": l["sellable_id"], "quantity": l["quantity"],
                                   "price_per_unit": l["price_per_unit"]} for l in plan["lines"]],
                        "skippedDelivery": plan["skipped_delivery"],
                        "deliveryCost": _money((order.get("shippingLine") or {}).get("originalPriceSet"))}

            customer_id = _customer_id(session, order, plan["address"])
            deliver_to = {**_address_payload(order, plan["address"]), "customer_id": customer_id}
            body = {"order": {
                "channel_id": DIRECT_CHANNEL_ID,
                "customer_id": customer_id,
                "number": order_number,
                "send_notification_email": False,
                "deliver_to_attributes": deliver_to,
                "delivery_cost": _money((order.get("shippingLine") or {}).get("originalPriceSet")),
                "total_tax": _money(order.get("currentTotalTaxSet")),
                "total_discounts": 0,
                "line_items_attributes": plan["lines"],
                "payment_attributes": {"payment_type": "shopify_payments",
                                       "reference_number": order_number},
            }}
            # No dispatch_date: Veeqo's own Shopify import leaves it empty too, and
            # the Command Center takes the ship day from the Shopify order itself.
            write_ledger(order_number, {"state": "posting", "at": time.time(),
                                        "shopifyOrderId": order.get("legacyResourceId")})
            try:
                response = _veeqo(session, "POST", "/orders", json=body)
            except requests.RequestException as error:
                raise RuntimeError("Veeqo order create: no answer; outcome unknown") from error
            created = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
            if response.status_code not in (200, 201) or not created.get("id"):
                if 400 <= response.status_code < 500:
                    # Veeqo rejected the request: nothing was created.
                    os.remove(_ledger_path(order_number))
                    detail = json.dumps(created)[:300] if created else ""
                    raise ImportRefused("VEEQO_REJECTED", f"Veeqo rejected the order (HTTP {response.status_code}) {detail}")
                raise RuntimeError(f"Veeqo order create HTTP {response.status_code}; outcome unknown")
            write_ledger(order_number, {"state": "created", "at": time.time(),
                                        "veeqoOrderId": created["id"],
                                        "shopifyOrderId": order.get("legacyResourceId")})
            try:
                _veeqo(session, "PUT", f"/orders/{created['id']}",
                       json={"order": {"employee_notes_attributes": [{"text": NOTE}]}})
            except requests.RequestException:
                pass
            return {"status": "created", "veeqoOrderId": created["id"],
                    "veeqoNumber": created.get("number"),
                    "veeqoChannelId": (created.get("channel") or {}).get("id"),
                    "skippedDelivery": plan["skipped_delivery"]}
