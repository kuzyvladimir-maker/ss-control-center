#!/usr/bin/env python3
"""Keep Still Frozen (Shopify) and Veeqo in step. Run from cron every 5 minutes.

  1. IMPORT  — every paid, open Shopify order Veeqo skipped is created in Veeqo
               (still_frozen_veeqo_import.py; safe to repeat).
  2. TRACKING — when a label was bought in Veeqo for an order WE imported, the
               tracking number is written to the Shopify order as a fulfillment
               and Shopify emails the customer. Veeqo does this itself only for
               orders it imported through its own Shopify connection.

Nothing is bought here and no order is cancelled. A voided label is not undone
in Shopify automatically; a different tracking number bought later replaces it.

  --dry-run   report what would happen, change nothing
"""
import datetime
import json
import os
import re
import sys

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nan_shipping_service import WS, load_env_file  # noqa: E402
from still_frozen_order import list_open_orders  # noqa: E402
from still_frozen_veeqo_import import (  # noqa: E402
    DIRECT_CHANNEL_ID, SHOP_DOMAIN, STATE_DIR, VEEQO, ImportRefused, import_order)

GRACE_SECONDS = 10 * 60   # a label voided right after purchase must not email the customer
QUIET_REFUSALS = {"TOO_RECENT", "NOT_PAID"}
CARRIERS = {"UPS": "UPS", "FEDEX": "FedEx", "USPS": "USPS", "DHL": "DHL Express"}

FULFILLMENT_STATE = """query FulfillmentState($id: ID!) {
  order(id: $id) {
    id name cancelledAt displayFulfillmentStatus
    fulfillments { id status trackingInfo { number } }
    fulfillmentOrders(first: 20) { nodes { id status supportedActions { action } } }
  }
}"""
FULFILL = """mutation Fulfill($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status }
    userErrors { field message }
  }
}"""
UPDATE_TRACKING = """mutation UpdateTracking($id: ID!, $info: FulfillmentTrackingInput!) {
  fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $info, notifyCustomer: true) {
    fulfillment { id }
    userErrors { field message }
  }
}"""


def log(*parts):
    print(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), *parts, flush=True)


def shopify(shop, query, variables):
    response = requests.post(
        f"https://{SHOP_DOMAIN}/admin/api/{shop['SHOPIFY_API_VERSION']}/graphql.json",
        json={"query": query, "variables": variables},
        headers={"X-Shopify-Access-Token": shop["SHOPIFY_ACCESS_TOKEN"]},
        allow_redirects=False, timeout=(3, 20))
    body = response.json() if response.status_code == 200 else {}
    errors = body.get("errors") or []
    if any((e.get("extensions") or {}).get("code") == "ACCESS_DENIED" for e in errors):
        raise PermissionError("Shopify app lacks the fulfillment permission")
    if response.status_code != 200 or errors or not body.get("data"):
        raise RuntimeError(f"Shopify call failed (HTTP {response.status_code})")
    return body["data"]


def import_missing(shop, veeqo_key, dry_run):
    if shop.get("SHOPIFY_STORE") != SHOP_DOMAIN:
        raise RuntimeError("Still Frozen shop is not configured")
    for order in list_open_orders(shop):
        number = order["name"]
        try:
            result = import_order(number, shop, veeqo_key, dry_run=dry_run)
        except ImportRefused as refusal:
            if refusal.code not in QUIET_REFUSALS:
                log("import", number, "refused:", refusal.code, str(refusal))
            continue
        except Exception as error:  # one bad order must not stop the others
            log("import", number, "failed:", type(error).__name__, str(error))
            continue
        if result["status"] != "exists":
            log("import", number, result["status"], "veeqo id", result.get("veeqoOrderId"))


def _ledgers():
    if not os.path.isdir(STATE_DIR):
        return
    for name in sorted(os.listdir(STATE_DIR)):
        if re.fullmatch(r"\d{1,20}\.json", name):
            path = os.path.join(STATE_DIR, name)
            with open(path) as fh:
                yield path, "#" + name[:-5], json.load(fh)


def _shipment(veeqo_order):
    """(tracking, carrier, url, created) of the live label, or None."""
    if str(veeqo_order.get("status") or "") != "shipped":
        return None
    for allocation in veeqo_order.get("allocations") or []:
        shipment = allocation.get("shipment") or {}
        info = shipment.get("tracking_number") or {}
        number = str(info.get("tracking_number") or "").strip()
        if not number or info.get("cancelled") or info.get("cancelled_at"):
            continue
        carrier = CARRIERS.get(str(shipment.get("sub_carrier_id") or "").upper()) \
            or CARRIERS.get(str(shipment.get("service_carrier_name") or "").upper())
        return number, carrier, shipment.get("tracking_url") or None, shipment.get("created_at")
    return None


def push_tracking(shop, veeqo_key, dry_run):
    session = requests.Session()
    session.headers["x-api-key"] = veeqo_key
    for path, number, ledger in _ledgers():
        if ledger.get("state") != "created" or not ledger.get("shopifyOrderId"):
            continue
        response = session.get(f"{VEEQO}/orders/{ledger['veeqoOrderId']}", timeout=(5, 40))
        if response.status_code != 200:
            log("tracking", number, "Veeqo read failed", response.status_code)
            continue
        veeqo_order = response.json()
        if (veeqo_order.get("channel") or {}).get("id") != DIRECT_CHANNEL_ID \
                or str(veeqo_order.get("number") or "").strip() != number:
            log("tracking", number, "Veeqo order does not match the ledger; skipped")
            continue
        shipment = _shipment(veeqo_order)
        if not shipment:
            continue
        tracking, carrier, url, created = shipment
        if ledger.get("pushedTracking") == tracking:
            continue
        if created:
            made = datetime.datetime.fromisoformat(created.replace("Z", "+00:00"))
            if (datetime.datetime.now(datetime.timezone.utc) - made).total_seconds() < GRACE_SECONDS:
                continue
        state = shopify(shop, FULFILLMENT_STATE,
                        {"id": f"gid://shopify/Order/{ledger['shopifyOrderId']}"})["order"]
        if not state or state["name"] != number or state.get("cancelledAt"):
            log("tracking", number, "Shopify order missing, renamed or cancelled; skipped")
            continue
        info = {"number": tracking}
        if carrier:
            info["company"] = carrier
        if url:
            info["url"] = url
        live = [f for f in state.get("fulfillments") or [] if f.get("status") != "CANCELLED"]
        if any(t.get("number") == tracking for f in live for t in f.get("trackingInfo") or []):
            outcome = "already in Shopify"
        elif dry_run:
            log("tracking", number, "would send to Shopify:", carrier or "carrier?", "…" + tracking[-4:])
            continue
        elif live:
            # Fulfilled earlier with another number (label replaced): correct it.
            result = shopify(shop, UPDATE_TRACKING, {"id": live[0]["id"], "info": info})
            errors = result["fulfillmentTrackingInfoUpdate"]["userErrors"]
            if errors:
                log("tracking", number, "Shopify refused the update:", errors[0]["message"])
                continue
            outcome = "tracking replaced in Shopify"
        else:
            open_orders = [fo["id"] for fo in state["fulfillmentOrders"]["nodes"]
                           if any(a["action"] == "CREATE_FULFILLMENT" for a in fo["supportedActions"])]
            if not open_orders:
                log("tracking", number, "Shopify has nothing left to fulfill; skipped")
                continue
            result = shopify(shop, FULFILL, {"fulfillment": {
                "lineItemsByFulfillmentOrder": [{"fulfillmentOrderId": i} for i in open_orders],
                "notifyCustomer": True, "trackingInfo": info}})
            errors = result["fulfillmentCreate"]["userErrors"]
            if errors:
                log("tracking", number, "Shopify refused the fulfillment:", errors[0]["message"])
                continue
            outcome = "sent to Shopify, customer notified"
        ledger["pushedTracking"] = tracking
        ledger["pushedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with open(path, "w") as fh:
            json.dump(ledger, fh)
        log("tracking", number, outcome, carrier or "", "…" + tracking[-4:])


def main():
    dry_run = "--dry-run" in sys.argv
    shop = load_env_file(f"{WS}/.secrets/shopify_stillfrozen.env")
    veeqo_key = load_env_file(f"{WS}/.secrets/veeqo_api.env")["VEEQO_API_KEY"]
    try:
        import_missing(shop, veeqo_key, dry_run)
    except Exception as error:
        log("import step failed:", type(error).__name__, str(error))
    try:
        push_tracking(shop, veeqo_key, dry_run)
    except PermissionError as error:
        log("tracking step blocked:", str(error))
    except Exception as error:
        log("tracking step failed:", type(error).__name__, str(error))


if __name__ == "__main__":
    main()
