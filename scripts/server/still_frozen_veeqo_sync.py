#!/usr/bin/env python3
"""Keep Still Frozen (Shopify) and Veeqo in step. Run from cron every 5 minutes.

  1. IMPORT   — every paid, open Shopify order Veeqo skipped is created in Veeqo
                (still_frozen_veeqo_import.py; safe to repeat).
  2. TRACKING — when a label is bought in Veeqo for an imported order (or a
                native Shopify-channel order whose Veeqo webhook stalled), the
                tracking number is written to Shopify as a fulfillment and
                Shopify emails the customer.

Safety invariants:
  - Per-order exclusive lock (`order_lock`) shared with the importer.
  - One mutation POST, zero blind write retries: before calling `fulfillmentCreate`
    or `fulfillmentTrackingInfoUpdate`, a `pushPendingTracking` marker is written
    to the ledger. Any ambiguous answer is reconciled strictly via read-only
    `FULFILLMENT_STATE` queries — never by resending a second mutation.
  - Cancelled or fully refunded Shopify orders cancel their unshipped Veeqo copy
    and NEVER push a fulfillment to Shopify.
  - Multi-package orders (>1 distinct live tracking number) are held safely
    rather than dropping a parcel.
  - Health telemetry (`_health.json`) + deduped Telegram alerting ensure missing
    permissions or stuck shipments are surfaced immediately instead of failing
    silently into a log file.

CLI:
  --dry-run          report what would happen, change nothing
  --now              ignore the void grace window when pushing tracking
  --order #1007      sync one specific Still Frozen order number
"""
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nan_shipping_service import WS, load_env_file  # noqa: E402
from still_frozen_order import list_open_orders  # noqa: E402
from still_frozen_veeqo_import import (  # noqa: E402
    DIRECT_CHANNEL_ID, SHOPIFY_CHANNEL_ID, SHOP_DOMAIN, STATE_DIR,
    STILL_FROZEN_CHANNELS, VEEQO, ImportRefused, _find_in_veeqo, import_order,
    order_lock, read_ledger, write_ledger,
)

GRACE_SECONDS = 5 * 60            # void window for direct-channel orders on cron
NATIVE_GRACE_SECONDS = 30 * 60    # give Veeqo's native Shopify webhook 30m first
STALE_ALERT_SECONDS = 25 * 60     # alert if a shipped order stays unfulfilled >25m
ALERT_COOLDOWN_SECONDS = 4 * 3600 # dedupe identical alerts for 4 hours
QUIET_REFUSALS = {"TOO_RECENT", "NOT_PAID", "ALREADY_IMPORTED"}

TELEGRAM_CHAT = os.environ.get("STILL_FROZEN_ALERT_CHAT", "-1003924739153")
TELEGRAM_THREAD = os.environ.get("STILL_FROZEN_ALERT_THREAD", "42")

CARRIERS = {
    "UPS": "UPS",
    "FEDEX": "FedEx",
    "USPS": "USPS",
    "DHL": "DHL Express",
    "DHL_EXPRESS": "DHL Express",
    "DHL EXPRESS": "DHL Express",
}
TRACKING_URL_HOSTS = {
    "ups.com": "UPS",
    "www.ups.com": "UPS",
    "usps.com": "USPS",
    "www.usps.com": "USPS",
    "tools.usps.com": "USPS",
    "fedex.com": "FedEx",
    "www.fedex.com": "FedEx",
    "dhl.com": "DHL Express",
    "www.dhl.com": "DHL Express",
}

FULFILLMENT_STATE = """query FulfillmentState($id: ID!) {
  order(id: $id) {
    id name cancelledAt displayFulfillmentStatus displayFinancialStatus
    fulfillments { id status trackingInfo { number company url } }
    fulfillmentOrders(first: 20) { nodes { id status supportedActions { action } } }
  }
}"""
# Needs no fulfillment permission, so cancellation mirroring always works.
ORDER_STATE = """query OrderState($id: ID!) {
  order(id: $id) { id name cancelledAt displayFinancialStatus displayFulfillmentStatus }
}"""
FIND_ORDER_BY_NAME = """query FindOrderByName($search: String!) {
  orders(first: 2, query: $search) {
    nodes { id legacyResourceId name cancelledAt displayFinancialStatus displayFulfillmentStatus }
  }
}"""
FULFILL = """mutation Fulfill($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status trackingInfo { number company } }
    userErrors { field message }
  }
}"""
UPDATE_TRACKING = """mutation UpdateTracking($id: ID!, $info: FulfillmentTrackingInput!) {
  fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $info, notifyCustomer: true) {
    fulfillment { id trackingInfo { number company } }
    userErrors { field message }
  }
}"""

_PENDING_KEYS = (
    "pushPendingTracking",
    "pushPendingCarrier",
    "pushPendingAt",
    "pushPendingAction",
    "pushAcknowledgedAt",
)


def log(*parts):
    print(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), *parts, flush=True)


def normalize_order_number(raw):
    """Normalize `#1007` or `1007` to `#1007`, or raise ValueError."""
    if not isinstance(raw, str):
        raise ValueError("Invalid Still Frozen order number")
    cleaned = raw.strip()
    if not re.fullmatch(r"#?\d{1,20}", cleaned):
        raise ValueError("Invalid Still Frozen order number")
    return "#" + cleaned.lstrip("#")


def _health_path():
    return os.path.join(STATE_DIR, "_health.json")


def _alert_state_path():
    return os.path.join(STATE_DIR, "_alert_state.json")


def _atomic_write_json(path, payload):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(payload, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def _read_json_file(path):
    try:
        with open(path) as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except (FileNotFoundError, ValueError, OSError):
        return None


def read_sync_health():
    """Return the latest cron health snapshot (zero PII)."""
    data = _read_json_file(_health_path())
    if not data:
        return {
            "ok": True,
            "updatedAt": None,
            "permissionBlocked": False,
            "blockedReason": None,
            "pendingOrders": [],
            "failedOrders": [],
            "staleUnfulfilledOrders": [],
        }
    return {
        "ok": bool(data.get("ok")),
        "updatedAt": data.get("updatedAt"),
        "permissionBlocked": bool(data.get("permissionBlocked")),
        "blockedReason": data.get("blockedReason"),
        "pendingOrders": list(data.get("pendingOrders") or []),
        "failedOrders": list(data.get("failedOrders") or []),
        "staleUnfulfilledOrders": list(data.get("staleUnfulfilledOrders") or []),
    }


def _sanitize_error_code(message):
    """Reduce a Shopify userError message to a short, PII-free diagnostic code."""
    text = re.sub(r"[^A-Za-z0-9 _.:/-]+", " ", str(message or "")).strip()
    if not text:
        return "shopify_refused"
    return text[:120]


class _ThrottledError(RuntimeError):
    """Shopify explicitly rejected the call with HTTP 429 or GraphQL THROTTLED (not executed)."""


def shopify(shop, query, variables, *, is_mutation=False):
    domain = shop.get("SHOPIFY_STORE")
    version = shop.get("SHOPIFY_API_VERSION", "")
    if domain != SHOP_DOMAIN or not re.fullmatch(r"20\d{2}-(01|04|07|10)", version):
        raise RuntimeError("Still Frozen shop is not configured")
    url = f"https://{domain}/admin/api/{version}/graphql.json"
    headers = {"X-Shopify-Access-Token": shop["SHOPIFY_ACCESS_TOKEN"]}
    max_attempts = 1 if is_mutation else 3

    for attempt in range(max_attempts):
        try:
            response = requests.post(
                url,
                json={"query": query, "variables": variables},
                headers=headers,
                allow_redirects=False,
                timeout=(3, 20),
            )
        except requests.RequestException as exc:
            if not is_mutation and attempt + 1 < max_attempts:
                time.sleep(0.5 * (attempt + 1))
                continue
            raise RuntimeError("Shopify call network error") from exc

        if response.status_code == 403:
            raise PermissionError("Shopify app lacks the fulfillment permission")

        try:
            body = response.json() if response.status_code == 200 else {}
        except ValueError:
            body = {}
        errors = body.get("errors") or []
        if any((e.get("extensions") or {}).get("code") == "ACCESS_DENIED" for e in errors):
            raise PermissionError("Shopify app lacks the fulfillment permission")

        throttled = response.status_code == 429 or (
            errors and all((e.get("extensions") or {}).get("code") == "THROTTLED" for e in errors)
        )
        if throttled and is_mutation:
            raise _ThrottledError("Shopify throttled fulfillment mutation (not executed)")
        transient = response.status_code in (502, 503, 504)
        if not is_mutation and (throttled or transient) and attempt + 1 < max_attempts:
            time.sleep(0.8 * (attempt + 1))
            continue

        if response.status_code != 200 or errors or not body.get("data"):
            raise RuntimeError(f"Shopify call failed (HTTP {response.status_code})")
        return body["data"]

    raise RuntimeError("Shopify call failed")


def _veeqo_get(session, path, *, params=None):
    """Read-only Veeqo GET with one bounded retry on 429/5xx."""
    for attempt in range(2):
        try:
            response = session.get(
                f"{VEEQO}{path}",
                params=params,
                timeout=(5, 40),
                allow_redirects=False,
            )
        except requests.RequestException:
            if attempt == 0:
                time.sleep(0.5)
                continue
            return None
        if response.status_code in (429, 502, 503, 504) and attempt == 0:
            time.sleep(1.0)
            continue
        return response
    return None


def _record_veeqo_sync_note(session, veeqo_order_id, carrier, tracking):
    """Best-effort confirmation note on the Veeqo order once Shopify confirms tracking."""
    try:
        session.put(
            f"{VEEQO}/orders/{veeqo_order_id}",
            json={"order": {"employee_notes_attributes": [{
                "text": f"✅ Shopify fulfillment synced: {carrier or 'Carrier'} {tracking}",
            }]}},
            timeout=(5, 20),
            allow_redirects=False,
        )
    except Exception:
        pass


def _infer_carrier(shipment, tracking):
    for raw in (
        shipment.get("sub_carrier_id"),
        shipment.get("service_carrier_name"),
        shipment.get("carrier"),
    ):
        key = str(raw or "").strip().upper()
        if key in CARRIERS:
            return CARRIERS[key]
    url = str(shipment.get("tracking_url") or "").strip()
    if url:
        host = urllib.parse.urlparse(url).hostname or ""
        if host.lower() in TRACKING_URL_HOSTS:
            return TRACKING_URL_HOSTS[host.lower()]
    t = str(tracking or "").strip().upper()
    if re.fullmatch(r"1Z[0-9A-Z]{16}", t):
        return "UPS"
    if re.fullmatch(r"(92|93|94|95)\d{18,24}", t):
        return "USPS"
    return None


def _inspect_shipments(veeqo_order):
    """Return ('none', None), ('single', (tracking, carrier, url, created)), or ('multi_package', None)."""
    if str(veeqo_order.get("status") or "") != "shipped":
        return "none", None
    live = []
    seen_tracking = {}
    for allocation in veeqo_order.get("allocations") or []:
        shipment = allocation.get("shipment") or {}
        info = shipment.get("tracking_number") or {}
        number = str(info.get("tracking_number") or "").strip()
        if not number or info.get("cancelled") or info.get("cancelled_at"):
            continue
        carrier = _infer_carrier(shipment, number)
        url = shipment.get("tracking_url") or None
        created = shipment.get("created_at")
        if number not in seen_tracking:
            seen_tracking[number] = (number, carrier, url, created)
            live.append(seen_tracking[number])
    if not live:
        return "none", None
    if len(live) > 1:
        return "multi_package", None
    return "single", live[0]


def _shipment(veeqo_order):
    """(tracking, carrier, url, created) of the single live label, or None."""
    kind, info = _inspect_shipments(veeqo_order)
    return info if kind == "single" else None


def _is_cancelled_or_refunded(state):
    return bool(state.get("cancelledAt")) or \
        str(state.get("displayFinancialStatus") or "").upper() in ("REFUNDED", "VOIDED")


def _live_fulfillments(state):
    return [f for f in (state.get("fulfillments") or []) if f.get("status") != "CANCELLED"]


def _shopify_has_tracking(live_fulfillments, tracking):
    for f in live_fulfillments:
        for t in f.get("trackingInfo") or []:
            if str(t.get("number") or "").strip() == tracking:
                return f.get("id")
    return None


def _first_shopify_tracking(live_fulfillments):
    for f in live_fulfillments:
        for t in f.get("trackingInfo") or []:
            num = str(t.get("number") or "").strip()
            if num:
                return num, (t.get("company") or None), f.get("id")
    return None, None, None


def _strip_pending(ledger):
    return {k: v for k, v in ledger.items() if k not in _PENDING_KEYS}


def _parse_iso_ts(raw):
    if not raw or not isinstance(raw, str):
        return None
    try:
        return datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None


def import_missing(shop, veeqo_key, dry_run):
    if shop.get("SHOPIFY_STORE") != SHOP_DOMAIN:
        raise RuntimeError("Still Frozen shop is not configured")
    open_orders = list_open_orders(shop)
    for order in open_orders:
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
        elif result.get("live") == 0:
            marker = os.path.join(STATE_DIR, number.lstrip("#") + ".cancelled-noted")
            if not os.path.exists(marker) and not dry_run:
                os.makedirs(STATE_DIR, exist_ok=True)
                open(marker, "w").close()
                log("import", number, "is open in Shopify but its only Veeqo copy is cancelled; left alone")
    return open_orders


def _ledgers():
    if not os.path.isdir(STATE_DIR):
        return
    for name in sorted(os.listdir(STATE_DIR)):
        if re.fullmatch(r"\d{1,20}\.json", name):
            number = "#" + name[:-5]
            try:
                ledger = read_ledger(number)
            except ValueError:
                log("ledger", number, "is unreadable; skipped")
                continue
            if ledger:
                yield number, ledger


def _mirror_shopify_cancellation(shop, session, number, ledger, veeqo_order, state, dry_run):
    """The customer's order was cancelled or fully refunded in Shopify after we
    imported it: cancel our Veeqo copy too, exactly as Veeqo's own Shopify
    connection does, so nobody buys a label for it."""
    if not _is_cancelled_or_refunded(state):
        if str(state.get("displayFinancialStatus") or "").upper() != "PAID" and not ledger.get("warnedPayment"):
            log("stale", number, "Shopify payment status is now", state.get("displayFinancialStatus"),
                "- check the order before buying a label")
            if not dry_run:
                write_ledger(number, {**ledger, "warnedPayment": True})
        return False
    if (veeqo_order.get("channel") or {}).get("id") != DIRECT_CHANNEL_ID:
        return True  # never cancel Veeqo's native Shopify copy here; Shopify handles it
    if dry_run:
        log("stale", number, "would cancel the Veeqo copy (cancelled/refunded in Shopify)")
        return True
    response = session.put(f"{VEEQO}/orders/{veeqo_order['id']}/cancel", timeout=(5, 40))
    if response.status_code not in (200, 204):
        log("stale", number, "Veeqo cancel failed", response.status_code)
        return True
    write_ledger(number, {**ledger, "state": "cancelled", "cancelledAt": time.time()})
    log("stale", number, "cancelled/refunded in Shopify -> Veeqo copy cancelled")
    return True


def _find_shopify_order_by_name(shop, number):
    data = shopify(shop, FIND_ORDER_BY_NAME, {"search": "name:" + number})
    matches = [o for o in ((data.get("orders") or {}).get("nodes") or []) if o.get("name") == number]
    return matches[0] if len(matches) == 1 else None


def _bootstrap_ledger(
    shop,
    session,
    number,
    *,
    shopify_order_id=None,
    dry_run=False,
    require_shipped=False,
    prefetched_orders=None,
):
    """Find a Still Frozen Veeqo order (direct 1281567 or native 1212612)
    without an existing ledger and persist a clean `created` ledger entry."""
    matches = prefetched_orders if prefetched_orders is not None else _find_in_veeqo(session, number)
    live_veeqo = [
        o for o in matches
        if (o.get("channel") or {}).get("id") in STILL_FROZEN_CHANNELS
        and str(o.get("status") or "") != "cancelled"
        and (not require_shipped or str(o.get("status") or "") == "shipped")
    ]
    if not live_veeqo:
        return None
    # Prefer direct channel 1281567 when present, otherwise native 1212612.
    live_veeqo.sort(key=lambda o: 0 if (o.get("channel") or {}).get("id") == DIRECT_CHANNEL_ID else 1)
    chosen = live_veeqo[0]
    channel_id = (chosen.get("channel") or {}).get("id")
    if not shopify_order_id:
        sf_order = _find_shopify_order_by_name(shop, number)
        if not sf_order:
            return None
        shopify_order_id = sf_order.get("legacyResourceId")
    if not shopify_order_id:
        return None
    ledger = {
        "state": "created",
        "at": time.time(),
        "veeqoOrderId": chosen["id"],
        "shopifyOrderId": str(shopify_order_id),
        "channelId": channel_id,
        "bootstrapped": True,
    }
    if not dry_run:
        write_ledger(number, ledger)
    return ledger


def _push_one(
    shop,
    session,
    number,
    ledger,
    dry_run,
    *,
    allow_fulfillment=True,
    ignore_grace=False,
    allow_cancel=True,
    reconcile_only=False,
    raise_on_upstream_error=False,
    use_lock=True,
):
    """Sync one ledgered Still Frozen order. Returns a machine-readable outcome string."""
    ctx = order_lock(number, state_dir=STATE_DIR) if use_lock else _nullcontext()
    with ctx:
        if use_lock:
            fresh_ledger = read_ledger(number)
            if fresh_ledger:
                ledger = fresh_ledger

        pending_tracking = ledger.get("pushPendingTracking")
        if reconcile_only and not pending_tracking:
            return "synced" if ledger.get("pushedTracking") else "not_pending"

        response = _veeqo_get(session, f"/orders/{ledger['veeqoOrderId']}")
        if not response or response.status_code != 200:
            code = response.status_code if response else "network"
            log("tracking", number, "Veeqo read failed", code)
            if raise_on_upstream_error:
                raise RuntimeError("Veeqo order read unavailable")
            return "veeqo_error"
        veeqo_order = response.json()
        veeqo_channel_id = (veeqo_order.get("channel") or {}).get("id")
        if veeqo_channel_id not in STILL_FROZEN_CHANNELS \
                or str(veeqo_order.get("number") or "").strip() != number:
            log("tracking", number, "Veeqo order does not match the ledger; skipped")
            return "veeqo_mismatch"
        status = str(veeqo_order.get("status") or "")
        if status == "cancelled":
            return "veeqo_cancelled"

        ship_kind, shipment = _inspect_shipments(veeqo_order)
        if not pending_tracking and ship_kind == "multi_package":
            if not ledger.get("multiPackageHold"):
                log("tracking", number, "multiple live tracking numbers; held for manual review")
                if not dry_run:
                    write_ledger(number, {
                        **ledger,
                        "multiPackageHold": True,
                        "multiPackageHeldAt": time.time(),
                    })
            return "held_multi_package"

        if shipment and not pending_tracking and ledger.get("pushedTracking") == shipment[0]:
            return "synced"

        order_gid = {"id": f"gid://shopify/Order/{ledger['shopifyOrderId']}"}
        state = shopify(shop, ORDER_STATE, order_gid)["order"]
        if not state or state["name"] != number:
            log("tracking", number, "Shopify order missing or renamed; skipped")
            return "shopify_missing"

        if not pending_tracking and not shipment:
            if allow_cancel and status in ("awaiting_fulfillment", "awaiting_payment", "awaiting_stock", "on_hold"):
                if _mirror_shopify_cancellation(shop, session, number, ledger, veeqo_order, state, dry_run):
                    return "cancelled"
            return "not_shipped"

        if _is_cancelled_or_refunded(state):
            log("tracking", number, "label exists but the Shopify order is cancelled/refunded; nothing sent")
            return "shopify_cancelled"

        if not allow_fulfillment:
            return "permission_blocked"

        state = shopify(shop, FULFILLMENT_STATE, order_gid)["order"]
        if not state or state["name"] != number:
            log("tracking", number, "Shopify order missing or renamed; skipped")
            return "shopify_missing"
        if _is_cancelled_or_refunded(state):
            log("tracking", number, "label exists but the Shopify order is cancelled/refunded; nothing sent")
            return "shopify_cancelled"

        live = _live_fulfillments(state)

        # Reconcile an earlier pending mutation strictly via read-only GET — NEVER resend POST.
        if pending_tracking:
            matched_fid = _shopify_has_tracking(live, pending_tracking)
            if matched_fid:
                pending_carrier = ledger.get("pushPendingCarrier")
                if not dry_run:
                    cleaned = _strip_pending(ledger)
                    cleaned.pop("pushErrorCode", None)
                    cleaned.pop("pushFailedTracking", None)
                    cleaned.update({
                        "pushedTracking": pending_tracking,
                        **({"pushedCarrier": pending_carrier} if pending_carrier else {}),
                        "fulfillmentId": matched_fid,
                        "pushedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    })
                    write_ledger(number, cleaned)
                    _record_veeqo_sync_note(session, ledger["veeqoOrderId"], pending_carrier, pending_tracking)
                log("tracking", number, "reconciled pending fulfillment via Shopify GET", "…" + pending_tracking[-4:])
                return "synced"
            log("tracking", number, "earlier Shopify fulfillment push unconfirmed; manual check required")
            return "pending"

        if reconcile_only:
            return "not_pending"

        tracking, carrier, url, created = shipment
        matched_fid = _shopify_has_tracking(live, tracking)
        if matched_fid:
            if not dry_run:
                cleaned = _strip_pending(ledger)
                cleaned.pop("pushErrorCode", None)
                cleaned.pop("pushFailedTracking", None)
                cleaned.update({
                    "pushedTracking": tracking,
                    **({"pushedCarrier": carrier} if carrier else {}),
                    "fulfillmentId": matched_fid,
                    "pushedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                })
                write_ledger(number, cleaned)
            log("tracking", number, "already in Shopify", carrier or "", "…" + tracking[-4:])
            return "synced"

        if not ignore_grace:
            made = _parse_iso_ts(created)
            if not made:
                return "missing_timestamp"
            grace = NATIVE_GRACE_SECONDS if veeqo_channel_id == SHOPIFY_CHANNEL_ID else GRACE_SECONDS
            if (datetime.datetime.now(datetime.timezone.utc) - made).total_seconds() < grace:
                return "waiting_grace"

        info = {"number": tracking}
        if carrier:
            info["company"] = carrier
        if url:
            info["url"] = url

        fulfillment_id = ledger.get("fulfillmentId")
        if dry_run:
            log("tracking", number, "would send to Shopify:", carrier or "carrier?", "…" + tracking[-4:])
            return "would_push"

        if live:
            # Only a fulfillment WE created may be corrected (label replaced). One made
            # by a person or another app belongs to other goods; never overwrite it.
            ours = [f for f in live if fulfillment_id and f["id"] == fulfillment_id]
            if not ours:
                if not ledger.get("warnedForeignFulfillment"):
                    log("tracking", number, "Shopify already has a fulfillment we did not create; nothing sent")
                    write_ledger(number, {**ledger, "warnedForeignFulfillment": True})
                return "foreign_fulfillment"

            pending_ledger = {
                **_strip_pending(ledger),
                "pushPendingTracking": tracking,
                **({"pushPendingCarrier": carrier} if carrier else {}),
                "pushPendingAction": "update",
                "pushPendingAt": time.time(),
            }
            write_ledger(number, pending_ledger)
            try:
                result = shopify(
                    shop, UPDATE_TRACKING,
                    {"id": ours[0]["id"], "info": info},
                    is_mutation=True,
                )
            except PermissionError:
                write_ledger(number, _strip_pending(ledger))
                raise
            except _ThrottledError:
                write_ledger(number, _strip_pending(ledger))
                log("tracking", number, "Shopify throttled tracking update (not executed); will retry next cycle")
                return "throttled"
            except Exception:
                write_ledger(number, {**pending_ledger, "pushErrorCode": "unknown"})
                log("tracking", number, "ambiguous Shopify tracking update response; awaiting GET reconciliation")
                return "pending"

            payload = result.get("fulfillmentTrackingInfoUpdate") or {}
            errors = payload.get("userErrors") or []
            if errors:
                code = _sanitize_error_code(errors[0].get("message"))
                log("tracking", number, "Shopify refused the update:", code)
                cleaned = _strip_pending(ledger)
                cleaned.update({"pushFailedTracking": tracking, "pushErrorCode": code})
                write_ledger(number, cleaned)
                return "failed"

            confirmed_id = (payload.get("fulfillment") or {}).get("id") or ours[0]["id"]
            cleaned = _strip_pending(ledger)
            cleaned.pop("pushErrorCode", None)
            cleaned.pop("pushFailedTracking", None)
            cleaned.update({
                "pushedTracking": tracking,
                **({"pushedCarrier": carrier} if carrier else {}),
                "fulfillmentId": confirmed_id,
                "pushedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            })
            write_ledger(number, cleaned)
            _record_veeqo_sync_note(session, ledger["veeqoOrderId"], carrier, tracking)
            log("tracking", number, "tracking replaced in Shopify", carrier or "", "…" + tracking[-4:])
            return "synced"

        # No existing live fulfillment: create one covering all open merchant-managed fulfillment orders.
        open_orders = [
            fo["id"] for fo in (state.get("fulfillmentOrders") or {}).get("nodes") or []
            if any(a.get("action") == "CREATE_FULFILLMENT" for a in fo.get("supportedActions") or [])
        ]
        if not open_orders:
            log("tracking", number, "Shopify has nothing left to fulfill; skipped")
            return "nothing_to_fulfill"

        pending_ledger = {
            **_strip_pending(ledger),
            "pushPendingTracking": tracking,
            **({"pushPendingCarrier": carrier} if carrier else {}),
            "pushPendingAction": "create",
            "pushPendingAt": time.time(),
        }
        write_ledger(number, pending_ledger)
        try:
            result = shopify(
                shop,
                FULFILL,
                {"fulfillment": {
                    "lineItemsByFulfillmentOrder": [{"fulfillmentOrderId": i} for i in open_orders],
                    "notifyCustomer": True,
                    "trackingInfo": info,
                }},
                is_mutation=True,
            )
        except PermissionError:
            write_ledger(number, _strip_pending(ledger))
            raise
        except _ThrottledError:
            write_ledger(number, _strip_pending(ledger))
            log("tracking", number, "Shopify throttled fulfillmentCreate (not executed); will retry next cycle")
            return "throttled"
        except Exception:
            write_ledger(number, {**pending_ledger, "pushErrorCode": "unknown"})
            log("tracking", number, "ambiguous Shopify fulfillmentCreate response; awaiting GET reconciliation")
            return "pending"

        payload = result.get("fulfillmentCreate") or {}
        errors = payload.get("userErrors") or []
        if errors:
            code = _sanitize_error_code(errors[0].get("message"))
            log("tracking", number, "Shopify refused the fulfillment:", code)
            cleaned = _strip_pending(ledger)
            cleaned.update({"pushFailedTracking": tracking, "pushErrorCode": code})
            write_ledger(number, cleaned)
            return "failed"

        created_fulfillment = payload.get("fulfillment") or {}
        fulfillment_id = created_fulfillment.get("id")
        # Verify via immediate readback when trackingInfo isn't echoed in mutation payload.
        confirmed = bool(fulfillment_id)
        if not confirmed:
            try:
                verify_state = shopify(shop, FULFILLMENT_STATE, order_gid)["order"]
                matched = _shopify_has_tracking(_live_fulfillments(verify_state or {}), tracking)
                if matched:
                    fulfillment_id = matched
                    confirmed = True
            except Exception:
                confirmed = False

        if not confirmed:
            write_ledger(number, {**pending_ledger, "pushAcknowledgedAt": time.time()})
            log("tracking", number, "sent to Shopify; awaiting GET confirmation", carrier or "", "…" + tracking[-4:])
            return "pending"

        cleaned = _strip_pending(ledger)
        cleaned.pop("pushErrorCode", None)
        cleaned.pop("pushFailedTracking", None)
        cleaned.update({
            "pushedTracking": tracking,
            **({"pushedCarrier": carrier} if carrier else {}),
            "fulfillmentId": fulfillment_id,
            "pushedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
        write_ledger(number, cleaned)
        _record_veeqo_sync_note(session, ledger["veeqoOrderId"], carrier, tracking)
        log("tracking", number, "sent to Shopify, customer notified", carrier or "", "…" + tracking[-4:])
        return "synced"


class _nullcontext:
    def __enter__(self):
        return None

    def __exit__(self, *_exc):
        return False


def _list_shipped_veeqo_by_number(session):
    """Fetch shipped Still Frozen Veeqo orders across both stores once per cron run."""
    by_number = {}
    for channel_id in sorted(STILL_FROZEN_CHANNELS):
        page = 1
        while page <= 50:
            resp = _veeqo_get(session, "/orders", params={
                "channel_ids[]": channel_id,
                "status": "shipped",
                "page_size": 100,
                "page": page,
            })
            if not resp or resp.status_code != 200 or not isinstance(resp.json(), list):
                break
            rows = resp.json()
            for row in rows:
                if (row.get("channel") or {}).get("id") != channel_id:
                    continue
                num = str(row.get("number") or "").strip()
                if num:
                    by_number.setdefault(num, []).append(row)
            if len(rows) < 100:
                break
            page += 1
    return by_number


def _reconcile_unledgered_open_orders(shop, session, open_orders, known_numbers, dry_run):
    """Adopt any open unfulfilled Shopify order that already has a live SHIPPED
    copy in Veeqo (direct 1281567 or stalled native 1212612) without a ledger."""
    adopted = []
    if not open_orders:
        return adopted
    candidates = [
        o for o in open_orders
        if o.get("name") and o["name"] not in known_numbers
        and str(o.get("displayFinancialStatus") or "").upper() == "PAID"
        and not o.get("cancelledAt")
    ]
    if not candidates:
        return adopted
    shipped_by_num = _list_shipped_veeqo_by_number(session)
    for sf_order in candidates:
        number = sf_order["name"]
        prefetched = shipped_by_num.get(number)
        if not prefetched:
            continue
        try:
            with order_lock(number, state_dir=STATE_DIR):
                if read_ledger(number):
                    continue
                ledger = _bootstrap_ledger(
                    shop, session, number,
                    shopify_order_id=sf_order.get("legacyResourceId"),
                    dry_run=dry_run,
                    require_shipped=True,
                    prefetched_orders=prefetched,
                )
                if ledger:
                    adopted.append((number, ledger))
        except Exception as error:
            log("reconcile", number, "failed:", type(error).__name__)
    return adopted


def push_tracking(shop, veeqo_key, dry_run=False, *, ignore_grace=False, open_orders=None):
    session = requests.Session()
    session.headers["x-api-key"] = veeqo_key
    permission_error = None
    ledgers = list(_ledgers())
    known_numbers = {num for num, l in ledgers if l.get("state") == "created"}
    if open_orders:
        adopted = _reconcile_unledgered_open_orders(shop, session, open_orders, known_numbers, dry_run)
        ledgers.extend(adopted)

    pending_orders = []
    failed_orders = []
    stale_unfulfilled = []

    for number, ledger in ledgers:
        if ledger.get("state") != "created" or not ledger.get("shopifyOrderId") \
                or not ledger.get("veeqoOrderId"):
            continue
        try:
            outcome = _push_one(
                shop, session, number, ledger, dry_run,
                allow_fulfillment=permission_error is None,
                ignore_grace=ignore_grace,
                use_lock=not dry_run and os.path.isdir(STATE_DIR),
            )
            if outcome == "pending":
                pending_orders.append(number)
            elif outcome in (
                "failed",
                "held_multi_package",
                "foreign_fulfillment",
                "missing_timestamp",
                "nothing_to_fulfill",
                "veeqo_error",
                "veeqo_mismatch",
            ):
                failed_orders.append(f"{number}:{outcome}")
            elif outcome == "permission_blocked":
                stale_unfulfilled.append(number)
        except PermissionError as error:
            # Missing fulfillment permission only blocks tracking writes; keep
            # walking the remaining ledgers so cancellation mirroring still runs.
            if permission_error is None:
                permission_error = error
            stale_unfulfilled.append(number)
        except Exception as error:  # one bad order must not stop the others
            log("tracking", number, "failed:", type(error).__name__, str(error))
            failed_orders.append(f"{number}:{type(error).__name__}")

    if not dry_run and os.path.isdir(STATE_DIR):
        health = {
            "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "ok": permission_error is None and not failed_orders and not pending_orders,
            "permissionBlocked": permission_error is not None,
            "blockedReason": str(permission_error) if permission_error is not None else None,
            "pendingOrders": pending_orders,
            "failedOrders": failed_orders,
            "staleUnfulfilledOrders": stale_unfulfilled,
        }
        try:
            _atomic_write_json(_health_path(), health)
        except OSError:
            pass
        _maybe_send_alert(health)

    if permission_error is not None:
        raise permission_error


def _send_telegram_alert(text, run=subprocess.run):
    r = run(
        [
            "openclaw", "message", "send",
            "--channel", "telegram",
            "--target", TELEGRAM_CHAT,
            "--thread-id", TELEGRAM_THREAD,
            "--message", text,
            "--json",
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    return r.returncode == 0


def _maybe_send_alert(health, send_fn=None):
    """Send a deduped zero-PII Telegram alert on failure, and one recovery notice when fixed."""
    if os.environ.get("STILL_FROZEN_DISABLE_ALERTS") == "1":
        return False
    sender = send_fn or _send_telegram_alert
    prev = _read_json_file(_alert_state_path()) or {}
    now = time.time()

    if health.get("ok"):
        if prev.get("active"):
            msg = "✅ Still Frozen Shopify fulfillment sync восстановлен: права и синхронизация треков работают штатно."
            try:
                if sender(msg):
                    _atomic_write_json(_alert_state_path(), {"active": False, "recoveredAt": now})
                    return True
            except Exception:
                pass
        return False

    parts = []
    if health.get("permissionBlocked"):
        parts.append("нет fulfillment-прав у Shopify-приложения Jackie Admin (ACCESS_DENIED)")
    if health.get("pendingOrders"):
        parts.append("ожидают подтверждения: " + ", ".join(health["pendingOrders"][:10]))
    if health.get("failedOrders"):
        parts.append("ошибки: " + ", ".join(health["failedOrders"][:10]))
    if not parts:
        return False

    fingerprint = hashlib.sha256("|".join(parts).encode()).hexdigest()[:16]
    last_fp = prev.get("fingerprint")
    last_sent = float(prev.get("sentAt") or 0)
    if prev.get("active") and last_fp == fingerprint and (now - last_sent) < ALERT_COOLDOWN_SECONDS:
        return False

    msg = "⚠️ Still Frozen · сбой синхронизации треков Veeqo → Shopify: " + "; ".join(parts)
    try:
        if sender(msg):
            _atomic_write_json(_alert_state_path(), {
                "active": True,
                "fingerprint": fingerprint,
                "sentAt": now,
            })
            return True
    except Exception:
        pass
    return False


def sync_order_status(
    shop,
    veeqo_key,
    order_number,
    *,
    push=False,
    ignore_grace=False,
    verify_live=False,
    reconcile_only=False,
):
    """Read (and optionally live-verify, reconcile pending via GET, or push)
    Still Frozen Shopify fulfillment state for one order (zero PII)."""
    number = normalize_order_number(order_number)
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

    outcome = "read_only"
    permission_blocked = False
    shopify_fulfillment_status = None
    shopify_tracking = None
    shopify_carrier = None
    cancelled = False

    with requests.Session() as session:
        session.headers["x-api-key"] = veeqo_key
        ledger = read_ledger(number)

        # If pushing or reconciling an order without a ledger (e.g. native 1212612 or
        # unledgered 1281567), bootstrap its ledger cleanly under order_lock.
        if not ledger and (push or reconcile_only):
            with order_lock(number, state_dir=STATE_DIR):
                ledger = read_ledger(number) or _bootstrap_ledger(shop, session, number, dry_run=False)

        if reconcile_only:
            if not ledger:
                outcome = "not_pending"
            else:
                try:
                    outcome = _push_one(
                        shop, session, number, ledger, dry_run=False,
                        ignore_grace=False, allow_cancel=False,
                        reconcile_only=True, raise_on_upstream_error=True,
                    )
                except PermissionError:
                    permission_blocked = True
                    outcome = "permission_blocked"
        elif push:
            if not ledger:
                outcome = "no_veeqo_order"
            else:
                try:
                    outcome = _push_one(
                        shop, session, number, ledger, dry_run=False,
                        ignore_grace=ignore_grace, allow_cancel=False,
                        reconcile_only=False, raise_on_upstream_error=True,
                    )
                except PermissionError:
                    permission_blocked = True
                    outcome = "permission_blocked"
        else:
            # Read-only status check: read ledger, and when not yet recorded as synced
            # (or when verify_live=True), inspect live Shopify fulfillment state via GET.
            need_live = verify_live or not (ledger and ledger.get("pushedTracking"))
            if need_live:
                sf_order_id = (ledger or {}).get("shopifyOrderId")
                if not sf_order_id:
                    found = _find_shopify_order_by_name(shop, number)
                    if found:
                        sf_order_id = found.get("legacyResourceId")
                        shopify_fulfillment_status = found.get("displayFulfillmentStatus")
                        cancelled = _is_cancelled_or_refunded(found)
                if sf_order_id:
                    try:
                        st = shopify(
                            shop, FULFILLMENT_STATE,
                            {"id": f"gid://shopify/Order/{sf_order_id}"},
                        )["order"]
                        if st and st.get("name") == number:
                            shopify_fulfillment_status = st.get("displayFulfillmentStatus")
                            cancelled = _is_cancelled_or_refunded(st)
                            live = _live_fulfillments(st)
                            t_num, t_car, _fid = _first_shopify_tracking(live)
                            shopify_tracking = t_num
                            shopify_carrier = t_car
                            if t_num:
                                outcome = "synced"
                            elif cancelled:
                                outcome = "shopify_cancelled"
                            elif verify_live:
                                outcome = "live_checked"
                    except PermissionError:
                        permission_blocked = True
                        outcome = "permission_blocked"
                        # Still check ORDER_STATE so cancellation/fulfillment status is visible.
                        try:
                            basic = shopify(
                                shop, ORDER_STATE,
                                {"id": f"gid://shopify/Order/{sf_order_id}"},
                            )["order"]
                            if basic and basic.get("name") == number:
                                shopify_fulfillment_status = basic.get("displayFulfillmentStatus")
                                cancelled = _is_cancelled_or_refunded(basic)
                                if str(shopify_fulfillment_status or "").upper() == "FULFILLED":
                                    outcome = "external_fulfilled"
                        except Exception:
                            pass

        ledger = read_ledger(number) or ledger or {}
        if not permission_blocked:
            health = read_sync_health()
            if health.get("permissionBlocked") and not ledger.get("pushedTracking") and not shopify_tracking:
                permission_blocked = True

    return {
        "orderNumber": number,
        "outcome": outcome,
        "state": ledger.get("state"),
        "channelId": ledger.get("channelId"),
        "veeqoOrderId": ledger.get("veeqoOrderId"),
        "pushedTracking": ledger.get("pushedTracking"),
        "pushedCarrier": ledger.get("pushedCarrier"),
        "pushedAt": ledger.get("pushedAt"),
        "fulfillmentId": ledger.get("fulfillmentId"),
        "pushPendingTracking": ledger.get("pushPendingTracking"),
        "pushErrorCode": ledger.get("pushErrorCode"),
        "multiPackageHold": bool(ledger.get("multiPackageHold")),
        "foreignFulfillmentHold": bool(ledger.get("warnedForeignFulfillment")),
        "shopifyFulfillmentStatus": shopify_fulfillment_status,
        "shopifyTracking": shopify_tracking,
        "shopifyCarrier": shopify_carrier,
        "cancelled": bool(cancelled),
        "permissionBlocked": bool(permission_blocked),
    }


def main():
    dry_run = "--dry-run" in sys.argv
    ignore_grace = "--now" in sys.argv
    shop = load_env_file(f"{WS}/.secrets/shopify_stillfrozen.env")
    veeqo_key = load_env_file(f"{WS}/.secrets/veeqo_api.env")["VEEQO_API_KEY"]

    if "--order" in sys.argv:
        idx = sys.argv.index("--order")
        if idx + 1 >= len(sys.argv):
            raise SystemExit("--order requires a Still Frozen order number (e.g. #1007)")
        number = normalize_order_number(sys.argv[idx + 1])
        res = sync_order_status(
            shop, veeqo_key, number,
            push=not dry_run,
            ignore_grace=ignore_grace and not dry_run,
            verify_live=dry_run,
        )
        print(json.dumps(res, ensure_ascii=False))
        return

    open_orders = None
    try:
        open_orders = import_missing(shop, veeqo_key, dry_run)
    except Exception as error:
        log("import step failed:", type(error).__name__, str(error))
    try:
        push_tracking(shop, veeqo_key, dry_run, ignore_grace=ignore_grace, open_orders=open_orders)
    except PermissionError as error:
        log("tracking step blocked:", str(error))
    except Exception as error:
        log("tracking step failed:", type(error).__name__, str(error))


if __name__ == "__main__":
    main()
