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
import urllib.parse

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nan_shipping_service import WS, load_env_file  # noqa: E402
from tiktok_veeqo_import import (  # noqa: E402
    STATE_DIR, TIKTOK_CHANNEL_ID, VEEQO, ImportRefused, _tiktok_call,
    import_order, order_lock, read_ledger, write_ledger,
)

GRACE_SECONDS = 2 * 60  # short void window before pushing tracking to TikTok Shop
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
    "AMAZON": "7248600717110282027",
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


TRACKING_URL_HOSTS = {
    "ups.com": "UPS",
    "www.ups.com": "UPS",
    "usps.com": "USPS",
    "www.usps.com": "USPS",
    "tools.usps.com": "USPS",
    "fedex.com": "FEDEX",
    "www.fedex.com": "FEDEX",
    "dhl.com": "DHL",
    "www.dhl.com": "DHL",
    "track.amazon.com": "AMAZON",
    "shipping.amazon.com": "AMAZON",
}
RESELLER_INTEGRATION_TOKENS = {
    "amazon_shipping_v2", "amazon_shipping", "amazon_buy_shipping",
    "amazon shipping", "veeqo_shipping", "veeqo",
}


def _infer_carrier_from_tracking(tracking):
    """Unambiguous carrier prefix inference used both as fallback and mismatch guard."""
    t = str(tracking or "").strip().upper()
    if re.fullmatch(r"1Z[0-9A-Z]{16}", t):
        return "UPS"
    if re.fullmatch(r"(92|93|94|95)\d{18,24}", t):
        return "USPS"
    if re.fullmatch(r"TBA\d{10,}", t):
        return "AMAZON"
    return None


def _carriers_in_text(text, allow_amazon=False):
    upper = str(text or "").upper()
    found = set()
    for key in ("UPS", "FEDEX", "USPS", "DHL"):
        if re.search(rf"(?<![A-Z0-9]){key}(?![A-Z0-9])", upper) or (
            key == "UPS" and "UPS_" in upper
        ):
            found.add(key)
    if allow_amazon and not found and "AMAZON" in upper:
        found.add("AMAZON")
    return found


def _carrier_from_tracking_url(url):
    raw = str(url or "").strip()
    if not raw:
        return None
    try:
        host = (urllib.parse.urlparse(raw).hostname or "").lower()
    except ValueError:
        return None
    return TRACKING_URL_HOSTS.get(host)


def _detect_carrier(shipment, tracking):
    """Resolve canonical carrier key ('UPS'|'USPS'|'FEDEX'|'DHL'|'AMAZON') or 'MISMATCH'."""
    signals = set()
    inferred = _infer_carrier_from_tracking(tracking)
    if inferred:
        signals.add(inferred)

    # 1. Explicit shipment carrier/service fields (never reseller wrapper).
    for field in ("sub_carrier_id", "service_carrier_name", "carrier_name", "service_name", "service_type"):
        val = str(shipment.get(field) or "").strip()
        if not val:
            continue
        is_reseller_label = val.lower() in RESELLER_INTEGRATION_TOKENS
        signals.update(_carriers_in_text(val, allow_amazon=(not is_reseller_label)))

    # 2. Nested Veeqo shipment.carrier object (ignore reseller wrappers like
    # amazon_shipping_v2, but preserve direct carrier names like UPS / Amazon Logistics).
    nested = shipment.get("carrier") if isinstance(shipment.get("carrier"), dict) else {}
    nested_vals = [str(nested.get(k) or "").strip() for k in ("name", "slug", "provider_type")]
    for v in nested_vals:
        if not v or v.lower() in RESELLER_INTEGRATION_TOKENS:
            continue
        signals.update(_carriers_in_text(v, allow_amazon=True))

    # 3. Allowlisted tracking URL hostnames only (never query params or paths).
    for url_field in ("tracking_url", "aftership_url"):
        host_carrier = _carrier_from_tracking_url(shipment.get(url_field))
        if host_carrier:
            signals.add(host_carrier)

    if len(signals) > 1:
        # Never burn TikTok's 1-time tracking edit limit when concrete signals disagree.
        return "MISMATCH"
    if len(signals) == 1:
        return next(iter(signals))
    return None


def _inspect_shipments(veeqo_order):
    """Return ('none', None), ('multi_package', None), ('carrier_mismatch', None), or ('single', (tracking, carrier, created_at))."""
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
        carrier = _detect_carrier(shipment, tracking)
        if carrier == "MISMATCH":
            return "carrier_mismatch", None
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
                    if (
                        name == carrier_key
                        or (carrier_key == "DHL" and name == "DHL EXPRESS")
                        or (carrier_key == "AMAZON" and name.startswith("AMAZON SHIPPING"))
                    ):
                        return str(p.get("id"))
        except Exception:
            pass
    return DEFAULT_PROVIDERS.get(carrier_key)


def _record_veeqo_sync_note(session, veeqo_order_id, carrier, tracking):
    """Best-effort confirmation note on the Veeqo order once TikTok GET confirms tracking."""
    try:
        session.put(
            f"{VEEQO}/orders/{veeqo_order_id}",
            json={"order": {"employee_notes_attributes": [{
                "text": f"✅ TikTok Shop tracking synced: {carrier or 'Carrier'} {tracking}",
            }]}},
            timeout=(5, 20),
            allow_redirects=False,
        )
    except Exception:
        pass


def _sync_one(
    session,
    order_id,
    ledger=None,
    dry_run=False,
    call_fn=None,
    ignore_grace=False,
    allow_cancel=True,
    raise_on_upstream_error=False,
    reconcile_only=False,
):
    api_call = call_fn or _tiktok_call
    with order_lock(order_id):
        current = read_ledger(order_id)
        if not current:
            return "no_ledger"
        if current.get("state") != "created" or not current.get("veeqoOrderId"):
            return "not_active"
        ledger = current

        pending_tracking = ledger.get("pushPendingTracking")
        if reconcile_only and not pending_tracking:
            return "synced" if ledger.get("pushedTracking") else "not_pending"

        response = session.get(
            f"{VEEQO}/orders/{ledger['veeqoOrderId']}",
            timeout=(5, 40),
            allow_redirects=False,
        )
        if response.status_code != 200:
            log("sync", order_id, "Veeqo read failed", response.status_code)
            if raise_on_upstream_error:
                raise RuntimeError("Veeqo order read unavailable")
            return "veeqo_error"
        veeqo_order = response.json()
        if (veeqo_order.get("channel") or {}).get("id") != TIKTOK_CHANNEL_ID \
                or str(veeqo_order.get("number") or "").strip() != order_id:
            log("sync", order_id, "Veeqo order does not match ledger; skipped")
            return "veeqo_mismatch"
        veeqo_status = str(veeqo_order.get("status") or "")
        if veeqo_status == "cancelled":
            return "veeqo_cancelled"

        ship_kind, shipment = _inspect_shipments(veeqo_order)
        if not pending_tracking:
            if ship_kind == "multi_package":
                if not ledger.get("multiPackageHold"):
                    log("tracking", order_id, "multiple packages/allocations; held for manual review")
                    if not dry_run:
                        write_ledger(order_id, {
                            **ledger,
                            "multiPackageHold": True,
                            "multiPackageHeldAt": time.time(),
                        })
                return "held_multi_package"
            if ship_kind == "carrier_mismatch":
                if not ledger.get("carrierMismatchHold"):
                    log("tracking", order_id, "carrier metadata conflicts with tracking format; held for review")
                    if not dry_run:
                        write_ledger(order_id, {
                            **ledger,
                            "carrierMismatchHold": True,
                            "carrierMismatchHeldAt": time.time(),
                        })
                return "held_carrier_mismatch"

        if shipment and not pending_tracking:
            if ledger.get("pushedTracking") == shipment[0]:
                return "synced"
            if ledger.get("externalFulfillmentStatus"):
                return "external_fulfilled"

        res = api_call("GET", "/order/202309/orders", query={"ids": order_id})
        if not isinstance(res, dict) or res.get("code") != 0:
            log("sync", order_id, "TikTok read failed")
            if raise_on_upstream_error:
                raise RuntimeError("TikTok order read unavailable")
            return "tiktok_error"
        orders = (res.get("data") or {}).get("orders") or []
        tt_order = next((o for o in orders if str(o.get("id") or "").strip() == order_id), None)
        if not tt_order:
            log("sync", order_id, "TikTok order missing; skipped")
            if raise_on_upstream_error:
                raise RuntimeError("TikTok order missing")
            return "tiktok_missing"
        tt_status = str(tt_order.get("status") or "").strip().upper()
        line_item_ids = [str(li["id"]) for li in _active_line_items(tt_order)]

        # Reconcile an earlier pending tracking POST strictly via GET — never resend POST.
        if pending_tracking:
            expected_lines = ledger.get("pushPendingLineIds")
            pending_carrier = ledger.get("pushPendingCarrier")
            if expected_lines and _tiktok_confirms_tracking(tt_order, pending_tracking, expected_lines):
                if not dry_run:
                    updated = {
                        k: v for k, v in ledger.items()
                        if k not in (
                            "pushPendingTracking", "pushPendingLineIds",
                            "pushPendingCarrier", "pushPendingAt", "pushAcknowledgedAt",
                        )
                    }
                    updated["pushedTracking"] = pending_tracking
                    if pending_carrier:
                        updated["pushedCarrier"] = pending_carrier
                    updated["pushedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
                    write_ledger(order_id, updated)
                    _record_veeqo_sync_note(session, ledger["veeqoOrderId"], pending_carrier, pending_tracking)
                log("tracking", order_id, "reconciled pending tracking via TikTok GET", "…" + pending_tracking[-4:])
                return "synced"
            log("tracking", order_id, "earlier tracking push unconfirmed; manual check required")
            return "pending"

        if reconcile_only:
            return "not_pending"

        if not shipment:
            if allow_cancel and tt_status in ("CANCELLED", "CANCEL") \
                    and veeqo_status in ("awaiting_fulfillment", "awaiting_payment", "awaiting_stock", "on_hold"):
                if dry_run:
                    log("stale", order_id, "would cancel Veeqo copy (cancelled in TikTok Shop)")
                    return "would_cancel"
                cancel_resp = session.put(
                    f"{VEEQO}/orders/{veeqo_order['id']}/cancel",
                    timeout=(5, 40),
                    allow_redirects=False,
                )
                if cancel_resp.status_code not in (200, 204):
                    log("stale", order_id, "Veeqo cancel failed", cancel_resp.status_code)
                    return "veeqo_error"
                write_ledger(order_id, {**ledger, "state": "cancelled", "cancelledAt": time.time()})
                log("stale", order_id, "cancelled in TikTok Shop -> Veeqo copy cancelled")
                return "cancelled"
            return "not_shipped"

        if tt_status in ("CANCELLED", "CANCEL"):
            log("tracking", order_id, "label exists but TikTok order is cancelled; nothing sent")
            return "tiktok_cancelled"

        tracking, carrier, created = shipment
        if _tiktok_confirms_tracking(tt_order, tracking, line_item_ids):
            if not dry_run:
                write_ledger(order_id, {
                    **ledger,
                    "pushedTracking": tracking,
                    **({"pushedCarrier": carrier} if carrier else {}),
                    "pushedAt": time.time(),
                })
            return "synced"
        if tt_status != "AWAITING_SHIPMENT":
            if not dry_run and ledger.get("externalFulfillmentStatus") != tt_status:
                write_ledger(order_id, {
                    **ledger,
                    "externalFulfillmentStatus": tt_status,
                    "externalFulfillmentAt": time.time(),
                })
            return "external_fulfilled"

        if not created:
            return "missing_timestamp"
        made = datetime.datetime.fromisoformat(created.replace("Z", "+00:00"))
        if not ignore_grace and (datetime.datetime.now(datetime.timezone.utc) - made).total_seconds() < GRACE_SECONDS:
            return "waiting_grace"
        if ledger.get("pushFailedTracking") == tracking:
            return "failed"  # already logged permanent TikTok refusal for this tracking number

        provider_id = _resolve_provider_id(tt_order.get("delivery_option_id"), carrier, call_fn=api_call)
        if not provider_id:
            log("tracking", order_id, "unknown TikTok shipping provider for carrier:", carrier)
            return "unknown_provider"
        if not line_item_ids:
            return "no_lines"
        if dry_run:
            log("tracking", order_id, "would send to TikTok Shop:", carrier, "…" + tracking[-4:])
            return "would_push"

        # Persist pre-POST marker (including carrier snapshot) before mutating TikTok
        # so timeouts, ambiguous responses, or Veeqo relabels never corrupt reconciliation.
        pending_ledger = {
            **ledger,
            "pushPendingTracking": tracking,
            "pushPendingLineIds": line_item_ids,
            "pushPendingCarrier": carrier,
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
            confirmed = False
            verify_failed = False
            try:
                verify_res = api_call("GET", "/order/202309/orders", query={"ids": order_id})
                if isinstance(verify_res, dict) and verify_res.get("code") == 0:
                    verify_orders = (verify_res.get("data") or {}).get("orders") or []
                    verify_order = next((o for o in verify_orders if str(o.get("id") or "").strip() == order_id), None)
                    if verify_order and _tiktok_confirms_tracking(verify_order, tracking, line_item_ids):
                        confirmed = True
                else:
                    verify_failed = True
            except Exception:
                confirmed = False
                verify_failed = True
            if confirmed:
                write_ledger(order_id, {
                    **ledger,
                    "pushedTracking": tracking,
                    "pushedCarrier": carrier,
                    "pushedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                })
                _record_veeqo_sync_note(session, ledger["veeqoOrderId"], carrier, tracking)
                log("tracking", order_id, "sent and verified on TikTok Shop", carrier, "…" + tracking[-4:])
                return "synced"
            write_ledger(order_id, {
                **pending_ledger,
                "pushAcknowledgedAt": time.time(),
            })
            log("tracking", order_id, "sent to TikTok Shop; awaiting GET confirmation", carrier, "…" + tracking[-4:])
            if verify_failed and raise_on_upstream_error:
                raise RuntimeError("TikTok tracking verification read unavailable")
            return "pending"

        rejection_code = _recognized_tiktok_rejection(push_res)
        if rejection_code:
            log("tracking", order_id, "TikTok rejected tracking push:", rejection_code)
            write_ledger(order_id, {
                **ledger,
                "pushFailedTracking": tracking,
                "pushErrorCode": rejection_code,
            })
            return "failed"
        log("tracking", order_id, "ambiguous TikTok tracking response (code=unknown); awaiting GET reconciliation")
        write_ledger(order_id, {
            **pending_ledger,
            "pushErrorCode": "unknown",
        })
        return "pending"


def sync_order_status(
    veeqo_key,
    order_id,
    push=False,
    ignore_grace=False,
    verify_live=False,
    reconcile_only=False,
    call_fn=None,
):
    """Read (and optionally live-verify, reconcile pending via GET, or push) TikTok sync state (zero PII)."""
    if not isinstance(order_id, str) or not re.fullmatch(r"\d{6,30}", order_id):
        raise ValueError("Invalid TikTok order ID")
    if (
        not isinstance(push, bool)
        or not isinstance(ignore_grace, bool)
        or not isinstance(verify_live, bool)
        or not isinstance(reconcile_only, bool)
    ):
        raise ValueError("Boolean flags required")
    if ignore_grace and not push:
        raise ValueError("ignoreGrace requires push=true")
    if reconcile_only and (push or ignore_grace or verify_live):
        raise ValueError("reconcileOnly cannot be combined with push, ignoreGrace, or verifyLive")
    api_call = call_fn or _tiktok_call
    outcome = "read_only"
    live_order_status = None
    live_has_tracking = None
    with requests.Session() as session:
        session.headers["x-api-key"] = veeqo_key
        if reconcile_only:
            outcome = _sync_one(
                session,
                order_id,
                dry_run=False,
                call_fn=api_call,
                ignore_grace=False,
                allow_cancel=False,
                raise_on_upstream_error=True,
                reconcile_only=True,
            )
        elif push:
            outcome = _sync_one(
                session,
                order_id,
                dry_run=False,
                call_fn=api_call,
                ignore_grace=ignore_grace,
                allow_cancel=False,
                raise_on_upstream_error=True,
            )
        elif verify_live:
            res = api_call("GET", "/order/202309/orders", query={"ids": order_id})
            if not isinstance(res, dict) or res.get("code") != 0:
                raise RuntimeError("TikTok live order read unavailable")
            orders = (res.get("data") or {}).get("orders") or []
            tt_order = next((o for o in orders if str(o.get("id") or "").strip() == order_id), None)
            if not tt_order:
                raise RuntimeError("TikTok order missing")
            live_order_status = str(tt_order.get("status") or "").strip().upper() or None
            if not live_order_status:
                raise RuntimeError("TikTok live order status missing")
            active_lines = _active_line_items(tt_order)
            top_tracking = str(tt_order.get("tracking_number") or "").strip()
            line_tracking = any(str(li.get("tracking_number") or "").strip() for li in active_lines)
            pkg_tracking = any(
                isinstance(pkg, dict) and str(pkg.get("tracking_number") or "").strip()
                for pkg in (tt_order.get("packages") or [])
            )
            live_has_tracking = bool(top_tracking or line_tracking or pkg_tracking)
            outcome = "live_checked"
        ledger = read_ledger(order_id) or {}
    return {
        "orderId": order_id,
        "outcome": outcome,
        "state": ledger.get("state"),
        "veeqoOrderId": ledger.get("veeqoOrderId"),
        "pushedTracking": ledger.get("pushedTracking"),
        "pushedCarrier": ledger.get("pushedCarrier"),
        "pushedAt": ledger.get("pushedAt"),
        "pushPendingTracking": ledger.get("pushPendingTracking"),
        "pushErrorCode": ledger.get("pushErrorCode"),
        "multiPackageHold": bool(ledger.get("multiPackageHold")),
        "carrierMismatchHold": bool(ledger.get("carrierMismatchHold")),
        "externalFulfillmentStatus": ledger.get("externalFulfillmentStatus"),
        "liveOrderStatus": live_order_status,
        "liveHasTracking": live_has_tracking,
    }


def sync_existing(veeqo_key, dry_run=False, call_fn=None, ignore_grace=False):
    with requests.Session() as session:
        session.headers["x-api-key"] = veeqo_key
        for order_id, ledger in _ledgers():
            if ledger.get("state") != "created" or not ledger.get("veeqoOrderId"):
                continue
            try:
                _sync_one(
                    session, order_id, ledger, dry_run=dry_run,
                    call_fn=call_fn, ignore_grace=ignore_grace,
                )
            except Exception as error:
                log("sync", order_id, "failed:", type(error).__name__)


def main():
    dry_run = "--dry-run" in sys.argv
    ignore_grace = "--now" in sys.argv
    veeqo_key = load_env_file(f"{WS}/.secrets/veeqo_api.env")["VEEQO_API_KEY"]
    if "--order" in sys.argv:
        idx = sys.argv.index("--order")
        if idx + 1 >= len(sys.argv):
            raise SystemExit("--order requires a TikTok order ID")
        oid = sys.argv[idx + 1].strip()
        if not re.fullmatch(r"\d{6,30}", oid):
            raise SystemExit("Invalid TikTok order ID")
        with requests.Session() as session:
            session.headers["x-api-key"] = veeqo_key
            _sync_one(
                session, oid, dry_run=dry_run, ignore_grace=ignore_grace, allow_cancel=False,
            )
        return
    try:
        import_missing(veeqo_key, dry_run=dry_run)
    except Exception as error:
        log("import step failed:", type(error).__name__)
    try:
        sync_existing(veeqo_key, dry_run=dry_run, ignore_grace=ignore_grace)
    except Exception as error:
        log("sync step failed:", type(error).__name__)


if __name__ == "__main__":
    main()
