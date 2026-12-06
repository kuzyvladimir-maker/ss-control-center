#!/usr/bin/env python3
"""Keep TikTok Shop (Salutem Vita) and Veeqo channel 1013701 in step.

Run from cron every 5 minutes:
  1. IMPORT       — every seller-fulfilled AWAITING_SHIPMENT TikTok Shop order
                    is created in Veeqo channel 1013701 (one POST, zero retry).
  2. CANCELLATION — an order cancelled in TikTok Shop has its unshipped Veeqo
                    copy cancelled automatically.
  3. TRACKING     — once a label is bought in Veeqo (past 10-min void window),
                    tracking + carrier are pushed back to TikTok Shop.

  --dry-run   report what would happen, change nothing
"""
import datetime
import os
import re
import sys
import time

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nan_shipping_service import WS, load_env_file  # noqa: E402
from tiktok_veeqo_import import (  # noqa: E402
    STATE_DIR, TIKTOK_CHANNEL_ID, VEEQO, ImportRefused, _tiktok_call,
    import_order, order_lock, read_ledger, write_ledger,
)

GRACE_SECONDS = 10 * 60  # do not push a label voided right after purchase
QUIET_REFUSALS = {
    "ALREADY_IMPORTED", "FBT_ORDER", "NOT_AWAITING_SHIPMENT",
    "VEEQO_REJECTED_EARLIER",
}
# Official TikTok Shop US shipping provider IDs (verified via
# GET /logistics/202309/delivery_options/7129736060325594926/shipping_providers).
DEFAULT_PROVIDERS = {
    "USPS": "7117858858072016686",
    "UPS": "7117859084333745966",
    "FEDEX": "7129720299146184490",
    "DHL": "7213986298535610158",
}


def log(*parts):
    print(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), *parts, flush=True)


# Fixed local mapping for recognized TikTok Shop fulfillment rejection codes
# (proves no package was created). Unknown or non-integer codes are treated as
# ambiguous and keep pushPendingTracking for GET reconciliation.
KNOWN_TIKTOK_REJECTION_CODES = {
    21008001: "tiktok_21008001_invalid_tracking",
    21008002: "tiktok_21008002_invalid_provider",
    21008025: "tiktok_21008025_package_rejected",
    12052001: "tiktok_12052001_order_invalid",
    12052010: "tiktok_12052010_order_status_invalid",
    12052220: "tiktok_12052220_line_items_invalid",
}


def _recognized_tiktok_rejection(push_res):
    """Return fixed local code ONLY if TikTok returned a known terminal rejection integer code."""
    if not isinstance(push_res, dict):
        return None
    raw = push_res.get("code")
    if isinstance(raw, bool) or not isinstance(raw, int):
        return None
    return KNOWN_TIKTOK_REJECTION_CODES.get(raw)


def list_awaiting_tiktok_orders(days=30, call_fn=None, max_pages=200):
    api_call = call_fn or _tiktok_call
    since = int(time.time()) - days * 86400
    orders = []
    page_token = None
    seen = set()
    for _ in range(max_pages):
        query = {"page_size": "50"}
        if page_token:
            query["page_token"] = page_token
        body = {"order_status": "AWAITING_SHIPMENT", "create_time_ge": since}
        res = api_call("POST", "/order/202309/orders/search", query=query, body=body)
        if not isinstance(res, dict) or res.get("code") != 0:
            raise RuntimeError("TikTok awaiting-shipment search failed")
        data = res.get("data") or {}
        orders.extend(data.get("orders") or [])
        nxt = data.get("next_page_token") or ""
        if not nxt:
            return orders
        if nxt in seen:
            raise RuntimeError("Incomplete TikTok order pagination")
        seen.add(nxt)
        page_token = nxt
    raise RuntimeError("TikTok awaiting-shipment pagination incomplete")


def import_missing(veeqo_key, dry_run=False, call_fn=None):
    for order in list_awaiting_tiktok_orders(call_fn=call_fn):
        order_id = str(order.get("id") or "").strip()
        if not order_id:
            continue
        try:
            result = import_order(order_id, veeqo_key, dry_run=dry_run, call_fn=call_fn)
        except ImportRefused as refusal:
            if refusal.code not in QUIET_REFUSALS:
                log("import", order_id, "refused:", refusal.code)
            continue
        except Exception as error:
            log("import", order_id, "failed:", type(error).__name__)
            continue
        if result["status"] != "exists":
            log("import", order_id, result["status"], "veeqo id", result.get("veeqoOrderId"))


def _ledgers():
    if not os.path.isdir(STATE_DIR):
        return
    for name in sorted(os.listdir(STATE_DIR)):
        if re.fullmatch(r"\d{6,30}\.json", name):
            order_id = name[:-5]
            try:
                ledger = read_ledger(order_id)
            except ValueError:
                log("ledger", order_id, "is unreadable; skipped")
                continue
            if ledger:
                yield order_id, ledger


def _inspect_shipments(veeqo_order):
    """Return ('none', None), ('multi_package', None), or ('single', (tracking, carrier, created_at))."""
    if str(veeqo_order.get("status") or "") != "shipped":
        return "none", None
    allocations = veeqo_order.get("allocations") or []
    active = []
    for allocation in allocations:
        shipment = allocation.get("shipment") or {}
        info = shipment.get("tracking_number") or {}
        tracking = str(info.get("tracking_number") or "").strip()
        if not tracking or info.get("cancelled") or info.get("cancelled_at"):
            continue
        raw_carrier = " ".join(
            str(shipment.get(k) or "")
            for k in ("sub_carrier_id", "service_carrier_name", "carrier_name")
        ).upper()
        carrier = None
        for key in ("UPS", "FEDEX", "USPS", "DHL"):
            if key in raw_carrier:
                carrier = key
                break
        active.append((tracking, carrier, shipment.get("created_at")))
    if not active:
        return "none", None
    distinct_trackings = {item[0] for item in active}
    if len(allocations) > 1 or len(distinct_trackings) > 1:
        return "multi_package", None
    return "single", active[0]


def _shipment(veeqo_order):
    kind, info = _inspect_shipments(veeqo_order)
    return info if kind == "single" else None


def _active_line_items(tt_order):
    return [
        li for li in (tt_order.get("line_items") or [])
        if li.get("id") and str(li.get("display_status") or "").upper() not in ("CANCELLED", "CANCEL")
    ]


def _tiktok_confirms_tracking(tt_order, tracking, line_item_ids):
    """True only if TikTok confirms `tracking` covers every expected line item ID."""
    expected = {str(lid) for lid in (line_item_ids or []) if lid}
    if not tracking or not expected:
        return False
    active = _active_line_items(tt_order)
    confirmed = {
        str(li["id"]) for li in active
        if str(li.get("tracking_number") or "").strip() == tracking
    }
    packages = tt_order.get("packages") or []
    for pkg in packages:
        if not isinstance(pkg, dict):
            continue
        pkg_tracking = str(pkg.get("tracking_number") or "").strip()
        if pkg_tracking != tracking:
            continue
        pkg_lines = pkg.get("order_line_item_ids") or []
        if pkg_lines:
            confirmed.update(str(lid) for lid in pkg_lines if lid)
        else:
            pkg_id = str(pkg.get("id") or "")
            if pkg_id:
                confirmed.update(
                    str(li["id"]) for li in active
                    if str(li.get("package_id") or "") == pkg_id
                )
    return expected.issubset(confirmed)


def _resolve_provider_id(delivery_option_id, carrier_key, call_fn=None):
    if not carrier_key:
        return None
    api_call = call_fn or _tiktok_call
    if delivery_option_id:
        try:
            res = api_call(
                "GET",
                f"/logistics/202309/delivery_options/{delivery_option_id}/shipping_providers",
            )
            if isinstance(res, dict) and res.get("code") == 0:
                providers = (res.get("data") or {}).get("shipping_providers") or []
                for p in providers:
                    name = str(p.get("name") or "").strip().upper()
                    if name == carrier_key or (carrier_key == "DHL" and name == "DHL EXPRESS"):
                        return str(p.get("id"))
        except Exception:
            pass
    return DEFAULT_PROVIDERS.get(carrier_key)


def _sync_one(session, order_id, ledger=None, dry_run=False, call_fn=None):
    api_call = call_fn or _tiktok_call
    with order_lock(order_id):
        current = read_ledger(order_id)
        if not current:
            return
        if current.get("state") != "created" or not current.get("veeqoOrderId"):
            return
        ledger = current

        response = session.get(
            f"{VEEQO}/orders/{ledger['veeqoOrderId']}",
            timeout=(5, 40),
            allow_redirects=False,
        )
        if response.status_code != 200:
            log("sync", order_id, "Veeqo read failed", response.status_code)
            return
        veeqo_order = response.json()
        if (veeqo_order.get("channel") or {}).get("id") != TIKTOK_CHANNEL_ID \
                or str(veeqo_order.get("number") or "").strip() != order_id:
            log("sync", order_id, "Veeqo order does not match ledger; skipped")
            return
        veeqo_status = str(veeqo_order.get("status") or "")
        if veeqo_status == "cancelled":
            return

        ship_kind, shipment = _inspect_shipments(veeqo_order)
        if ship_kind == "multi_package":
            if not ledger.get("multiPackageHold"):
                log("tracking", order_id, "multiple packages/allocations; held for manual review")
                if not dry_run:
                    write_ledger(order_id, {
                        **ledger,
                        "multiPackageHold": True,
                        "multiPackageHeldAt": time.time(),
                    })
            return

        if shipment and not ledger.get("pushPendingTracking"):
            if ledger.get("pushedTracking") == shipment[0] or ledger.get("externalFulfillmentStatus"):
                return

        res = api_call("GET", "/order/202309/orders", query={"ids": order_id})
        if not isinstance(res, dict) or res.get("code") != 0:
            log("sync", order_id, "TikTok read failed")
            return
        orders = (res.get("data") or {}).get("orders") or []
        tt_order = next((o for o in orders if str(o.get("id") or "").strip() == order_id), None)
        if not tt_order:
            log("sync", order_id, "TikTok order missing; skipped")
            return
        tt_status = str(tt_order.get("status") or "").strip().upper()
        line_item_ids = [str(li["id"]) for li in _active_line_items(tt_order)]

        # Reconcile an earlier pending tracking POST strictly via GET — never resend POST.
        pending_tracking = ledger.get("pushPendingTracking")
        if pending_tracking:
            expected_lines = ledger.get("pushPendingLineIds")
            if expected_lines and _tiktok_confirms_tracking(tt_order, pending_tracking, expected_lines):
                if not dry_run:
                    updated = {
                        k: v for k, v in ledger.items()
                        if k not in ("pushPendingTracking", "pushPendingLineIds", "pushPendingAt", "pushAcknowledgedAt")
                    }
                    updated["pushedTracking"] = pending_tracking
                    updated["pushedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
                    write_ledger(order_id, updated)
                log("tracking", order_id, "reconciled pending tracking via TikTok GET", "…" + pending_tracking[-4:])
            else:
                log("tracking", order_id, "earlier tracking push unconfirmed; manual check required")
            return

        if not shipment:
            if tt_status in ("CANCELLED", "CANCEL") \
                    and veeqo_status in ("awaiting_fulfillment", "awaiting_payment", "awaiting_stock", "on_hold"):
                if dry_run:
                    log("stale", order_id, "would cancel Veeqo copy (cancelled in TikTok Shop)")
                    return
                cancel_resp = session.put(
                    f"{VEEQO}/orders/{veeqo_order['id']}/cancel",
                    timeout=(5, 40),
                    allow_redirects=False,
                )
                if cancel_resp.status_code not in (200, 204):
                    log("stale", order_id, "Veeqo cancel failed", cancel_resp.status_code)
                    return
                write_ledger(order_id, {**ledger, "state": "cancelled", "cancelledAt": time.time()})
                log("stale", order_id, "cancelled in TikTok Shop -> Veeqo copy cancelled")
            return

        if tt_status in ("CANCELLED", "CANCEL"):
            log("tracking", order_id, "label exists but TikTok order is cancelled; nothing sent")
            return

        tracking, carrier, created = shipment
        if _tiktok_confirms_tracking(tt_order, tracking, line_item_ids):
            if not dry_run:
                write_ledger(order_id, {**ledger, "pushedTracking": tracking, "pushedAt": time.time()})
            return
        if tt_status != "AWAITING_SHIPMENT":
            if not dry_run and ledger.get("externalFulfillmentStatus") != tt_status:
                write_ledger(order_id, {
                    **ledger,
                    "externalFulfillmentStatus": tt_status,
                    "externalFulfillmentAt": time.time(),
                })
            return

        if not created:
            return
        made = datetime.datetime.fromisoformat(created.replace("Z", "+00:00"))
        if (datetime.datetime.now(datetime.timezone.utc) - made).total_seconds() < GRACE_SECONDS:
            return
        if ledger.get("pushFailedTracking") == tracking:
            return  # already logged permanent TikTok refusal for this tracking number

        provider_id = _resolve_provider_id(tt_order.get("delivery_option_id"), carrier, call_fn=api_call)
        if not provider_id:
            log("tracking", order_id, "unknown TikTok shipping provider for carrier:", carrier)
            return
        if not line_item_ids:
            return
        if dry_run:
            log("tracking", order_id, "would send to TikTok Shop:", carrier, "…" + tracking[-4:])
            return

        # Persist pre-POST marker before mutating TikTok so timeouts or ambiguous
        # responses never duplicate POST. Keep marker until TikTok GET confirms
        # package contents or a recognized rejection code proves nothing was created.
        pending_ledger = {
            **ledger,
            "pushPendingTracking": tracking,
            "pushPendingLineIds": line_item_ids,
            "pushPendingAt": time.time(),
        }
        write_ledger(order_id, pending_ledger)
        push_res = api_call(
            "POST",
            f"/fulfillment/202309/orders/{order_id}/packages",
            body={
                "order_line_item_ids": line_item_ids,
                "tracking_number": tracking,
                "shipping_provider_id": provider_id,
            },
        )
        if isinstance(push_res, dict) and push_res.get("code") == 0:
            # Verify package contents via GET before marking pushed; if not yet visible,
            # retain pushPendingTracking for GET reconciliation on the next run.
            confirmed = False
            try:
                verify_res = api_call("GET", "/order/202309/orders", query={"ids": order_id})
                if isinstance(verify_res, dict) and verify_res.get("code") == 0:
                    verify_orders = (verify_res.get("data") or {}).get("orders") or []
                    verify_order = next((o for o in verify_orders if str(o.get("id") or "").strip() == order_id), None)
                    if verify_order and _tiktok_confirms_tracking(verify_order, tracking, line_item_ids):
                        confirmed = True
            except Exception:
                confirmed = False
            if confirmed:
                write_ledger(order_id, {
                    **ledger,
                    "pushedTracking": tracking,
                    "pushedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                })
                log("tracking", order_id, "sent and verified on TikTok Shop", carrier, "…" + tracking[-4:])
            else:
                write_ledger(order_id, {
                    **pending_ledger,
                    "pushAcknowledgedAt": time.time(),
                })
                log("tracking", order_id, "sent to TikTok Shop; awaiting GET confirmation", carrier, "…" + tracking[-4:])
            return

        rejection_code = _recognized_tiktok_rejection(push_res)
        if rejection_code:
            log("tracking", order_id, "TikTok rejected tracking push:", rejection_code)
            write_ledger(order_id, {
                **ledger,
                "pushFailedTracking": tracking,
                "pushErrorCode": rejection_code,
            })
        else:
            log("tracking", order_id, "ambiguous TikTok tracking response (code=unknown); awaiting GET reconciliation")
            write_ledger(order_id, {
                **pending_ledger,
                "pushErrorCode": "unknown",
            })


def sync_existing(veeqo_key, dry_run=False, call_fn=None):
    with requests.Session() as session:
        session.headers["x-api-key"] = veeqo_key
        for order_id, ledger in _ledgers():
            if ledger.get("state") != "created" or not ledger.get("veeqoOrderId"):
                continue
            try:
                _sync_one(session, order_id, ledger, dry_run=dry_run, call_fn=call_fn)
            except Exception as error:
                log("sync", order_id, "failed:", type(error).__name__)


def main():
    dry_run = "--dry-run" in sys.argv
    veeqo_key = load_env_file(f"{WS}/.secrets/veeqo_api.env")["VEEQO_API_KEY"]
    try:
        import_missing(veeqo_key, dry_run=dry_run)
    except Exception as error:
        log("import step failed:", type(error).__name__)
    try:
        sync_existing(veeqo_key, dry_run=dry_run)
    except Exception as error:
        log("sync step failed:", type(error).__name__)


if __name__ == "__main__":
    main()
