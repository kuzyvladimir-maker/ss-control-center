"""Bring paid seller-fulfilled TikTok Shop orders into Veeqo channel 1013701.

Why: Veeqo channel 1013701 ("TikTok channel") is a `custom_integration` store
without native pull sync. Without an API importer, new TikTok Shop orders never
enter Veeqo and stay invisible across Procurement and Shipping Labels.

Safety guarantees (identical to still_frozen_veeqo_import.py):
  1. Per-order flock + atomic JSON ledger in STATE_DIR;
  2. Lists Veeqo channel 1013701 in full before creating anything (never trusts
     fuzzy text search);
  3. ONE POST per order, ZERO automatic retry on unknown outcome (`posting`
     ledger blocks duplicates until human/manual verification);
  4. Customer address flows strictly TikTok API -> Veeqo API and is never logged.
"""
from contextlib import contextmanager
import datetime
import fcntl
import json
import os
import re
import sys
import time
from zoneinfo import ZoneInfo

import requests

PACIFIC_TZ = ZoneInfo("America/Los_Angeles")


def _observed_date(year, month, day):
    d = datetime.date(year, month, day)
    if d.weekday() == 5:  # Saturday -> Friday
        return d - datetime.timedelta(days=1)
    if d.weekday() == 6:  # Sunday -> Monday
        return d + datetime.timedelta(days=1)
    return d


def _nth_weekday(year, month, weekday, n):
    first = datetime.date(year, month, 1)
    delta = (weekday - first.weekday()) % 7
    return first + datetime.timedelta(days=delta + (n - 1) * 7)


def _last_weekday(year, month, weekday):
    nxt = datetime.date(year + (1 if month == 12 else 0), (month % 12) + 1, 1)
    last = nxt - datetime.timedelta(days=1)
    delta = (last.weekday() - weekday) % 7
    return last - datetime.timedelta(days=delta)


def _us_federal_holidays(year):
    holidays = set()
    for y in (year - 1, year, year + 1):
        holidays.add(_observed_date(y, 1, 1))       # New Year's Day
        holidays.add(_nth_weekday(y, 1, 0, 3))      # MLK Day
        holidays.add(_nth_weekday(y, 2, 0, 3))      # Presidents' Day
        holidays.add(_last_weekday(y, 5, 0))        # Memorial Day
        holidays.add(_observed_date(y, 6, 19))      # Juneteenth
        holidays.add(_observed_date(y, 7, 4))       # Independence Day
        holidays.add(_nth_weekday(y, 9, 0, 1))      # Labor Day
        holidays.add(_nth_weekday(y, 10, 0, 2))     # Columbus Day
        holidays.add(_observed_date(y, 11, 11))     # Veterans Day
        holidays.add(_nth_weekday(y, 11, 3, 4))     # Thanksgiving
        holidays.add(_observed_date(y, 12, 25))     # Christmas Day
    return holidays


def _one_business_day_ship_by_iso(paid_or_create_ts):
    """Return end-of-day Pacific ISO (UTC Z) for 1 US business day after payment."""
    try:
        secs = int(paid_or_create_ts)
    except (TypeError, ValueError):
        return None
    if secs <= 0:
        return None
    pt_day = datetime.datetime.fromtimestamp(secs, tz=datetime.timezone.utc).astimezone(PACIFIC_TZ).date()
    holidays = _us_federal_holidays(pt_day.year)
    cursor = pt_day
    while True:
        cursor += datetime.timedelta(days=1)
        if cursor.weekday() < 5 and cursor not in holidays:
            break
    end_pt = datetime.datetime(cursor.year, cursor.month, cursor.day, 23, 59, 59, tzinfo=PACIFIC_TZ)
    return end_pt.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

TIKTOK_CHANNEL_ID = 1013701
DEFAULT_DELIVERY_METHOD_ID = 1971034  # Standard Shipping
VEEQO = "https://api.veeqo.com"
STATE_DIR = "/root/.openclaw/workspace/data/tiktok_veeqo_import"
TIKTOK_SCRIPTS_DIR = "/root/.openclaw/workspace/skills/tiktok/scripts"
NOTE = "Imported by SS Command Center from TikTok Shop API."
SAFE_VEEQO_ERROR_FIELDS = {
    "channel_id", "customer_id", "delivery_method_id", "line_items",
    "line_items_attributes", "sellable_id", "number", "payment",
    "payment_attributes", "status", "due_date", "dispatch_date",
    "delivery_cost", "total_tax", "total_discounts", "error", "errors",
}
KNOWN_VEEQO_ERROR_CODES = {
    "validation_failed": "validation_failed",
    "record_invalid": "record_invalid",
    "duplicate_number": "duplicate_number",
    "unauthorized": "unauthorized",
    "forbidden": "forbidden",
    "not_found": "not_found",
    "rate_limited": "rate_limited",
}


class ImportRefused(Exception):
    """A deliberate, safe refusal. `code` is machine-readable."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _tiktok_call(method, path, query=None, body=None):
    if TIKTOK_SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, TIKTOK_SCRIPTS_DIR)
    import tiktok_shop  # type: ignore[import-not-found]
    return tiktok_shop.call(method, path, query=query, body=body)


def _veeqo(session, method, path, **kwargs):
    kwargs.setdefault("allow_redirects", False)
    return session.request(method, VEEQO + path, timeout=(5, 40), **kwargs)


def _safe_veeqo_error_code(payload):
    """Map upstream Veeqo rejection payload strictly to fixed local tokens (zero raw upstream text)."""
    if not isinstance(payload, dict):
        return "unknown"
    raw_code = payload.get("error_code") or payload.get("code")
    if isinstance(raw_code, str):
        mapped = KNOWN_VEEQO_ERROR_CODES.get(raw_code.strip().lower())
        if mapped:
            return mapped
    err_obj = payload.get("errors")
    if isinstance(err_obj, dict):
        safe_keys = sorted(k for k in err_obj.keys() if k in SAFE_VEEQO_ERROR_FIELDS)
        if safe_keys:
            return ",".join(safe_keys[:4])
    top_keys = sorted(k for k in payload.keys() if k in SAFE_VEEQO_ERROR_FIELDS)
    if top_keys:
        return ",".join(top_keys[:4])
    return "unknown"


def _iso_from_unix(ts):
    if not isinstance(ts, (int, float)) or ts <= 0:
        return None
    return datetime.datetime.fromtimestamp(ts, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _district(address, level):
    for item in address.get("district_info") or []:
        if str(item.get("address_level") or "").upper() == level:
            return item
    return {}


def _split_name(address):
    first = str(address.get("first_name") or "").strip()
    last = str(address.get("last_name") or "").strip()
    if first and last:
        return first, last
    full = str(address.get("name") or "").strip()
    if full:
        parts = full.split(None, 1)
        return parts[0], (parts[1] if len(parts) > 1 else parts[0])
    return first or "TikTok", last or "Customer"


def _address_payload(order, address):
    first, last = _split_name(address)
    l0 = _district(address, "L0")
    l1 = _district(address, "L1")
    l2 = _district(address, "L2")
    l3 = _district(address, "L3")
    city = str(l3.get("address_name") or l2.get("address_name") or "").strip()
    state = str(l1.get("iso_code") or l1.get("address_name") or "").strip()
    country = str(address.get("region_code") or l0.get("iso_code") or "US").strip() or "US"
    addr1 = str(address.get("address_line1") or address.get("address_detail") or "").strip()
    addr2_parts = [
        str(address.get(k) or "").strip()
        for k in ("address_line2", "address_line3", "address_line4")
    ]
    addr2 = ", ".join(p for p in addr2_parts if p)
    return {
        "first_name": first,
        "last_name": last,
        "company": "",
        "address1": addr1,
        "address2": addr2,
        "city": city,
        "state": state,
        "zip": str(address.get("postal_code") or "").strip(),
        "country": country,
        "phone": str(address.get("phone_number") or "").strip(),
        "email": str(order.get("buyer_email") or "").strip(),
    }


def _find_in_veeqo(session, order_id):
    """Find every Veeqo order with this exact number in TikTok channel 1013701."""
    found = []
    page = 1
    while True:
        response = _veeqo(session, "GET", "/orders", params={
            "channel_ids[]": TIKTOK_CHANNEL_ID, "page_size": 100, "page": page,
        })
        if response.status_code != 200 or not isinstance(response.json(), list):
            raise RuntimeError("Veeqo order list unavailable")
        rows = response.json()
        if any((o.get("channel") or {}).get("id") != TIKTOK_CHANNEL_ID for o in rows):
            raise RuntimeError("Veeqo ignored the TikTok channel filter")
        found += [o for o in rows if str(o.get("number") or "").strip() == order_id]
        if len(rows) < 100:
            break
        page += 1
        if page > 200:
            raise RuntimeError("Veeqo order list too long")
    return sorted(found, key=lambda o: str(o.get("status") or "") == "cancelled")


def _find_sellable(session, sku, product_name="", sku_name=""):
    matches = {}
    page = 1
    while True:
        response = _veeqo(session, "GET", "/products", params={
            "query": sku, "page_size": 100, "page": page,
        })
        if response.status_code != 200 or not isinstance(response.json(), list):
            raise RuntimeError("Veeqo product search unavailable")
        rows = response.json()
        for prod in rows:
            ptitle = str(prod.get("title") or "").strip().lower()
            for v in prod.get("sellables") or []:
                if (v.get("sku_code") or "").strip() != sku:
                    continue
                tt_entries = [
                    c for c in (v.get("channel_sellables") or [])
                    if isinstance(c, dict)
                    and ((c.get("channel") or {}).get("id") or c.get("channel_id")) == TIKTOK_CHANNEL_ID
                ]
                matches[v["id"]] = {
                    "id": v["id"],
                    "on_tiktok": bool(tt_entries),
                    "ptitle": ptitle,
                    "tt_entries": tt_entries,
                }
        if len(rows) < 100:
            break
        page += 1
        if page > 50:
            raise RuntimeError("Veeqo product search too long")

    all_matches = list(matches.values())
    if len(all_matches) == 1:
        return all_matches[0]["id"]
    if not all_matches:
        return None

    # Duplicate SKU across multiple products: require matching product title AND
    # non-conflicting variant metadata (never pick a mismatched pack size).
    want_title = str(product_name or "").strip().lower()
    want_variant = str(sku_name or "").strip().lower()
    tt_matches = [m for m in all_matches if m["on_tiktok"]]
    if tt_matches:
        if not want_title:
            return None
        verified_tt = []
        for m in tt_matches:
            for c in m["tt_entries"]:
                remote_title = str(c.get("channel_product_remote_title") or "").strip().lower()
                remote_variant = str(c.get("remote_title") or "").strip().lower()
                title_ok = (remote_title == want_title) if remote_title else (m["ptitle"] == want_title)
                if not title_ok:
                    continue
                if want_variant and remote_variant and remote_variant != want_variant:
                    continue
                if want_variant and not remote_variant and want_variant != "default":
                    continue
                verified_tt.append(m["id"])
                break
        if len(verified_tt) == 1:
            return verified_tt[0]
        return None

    if want_title and (not want_variant or want_variant == "default"):
        title_matches = [m["id"] for m in all_matches if m["ptitle"] == want_title]
        if len(title_matches) == 1:
            return title_matches[0]
    return None


def _read_tiktok_order(order_id, call_fn=None):
    api_call = call_fn or _tiktok_call
    res = api_call("GET", "/order/202309/orders", query={"ids": order_id})
    if not isinstance(res, dict) or res.get("code") != 0:
        raise RuntimeError("TikTok order lookup unavailable")
    orders = (res.get("data") or {}).get("orders") or []
    matches = [o for o in orders if str(o.get("id") or "").strip() == order_id]
    if len(matches) != 1:
        raise ImportRefused("ORDER_NOT_FOUND", "No unique TikTok Shop order with this ID")
    return matches[0]


def _plan(order, session):
    status = str(order.get("status") or "").strip().upper()
    if status != "AWAITING_SHIPMENT":
        raise ImportRefused("NOT_AWAITING_SHIPMENT", f"TikTok order status is {status or 'unknown'}")
    fulfillment_type = str(order.get("fulfillment_type") or "").strip().upper()
    if fulfillment_type == "FULFILLMENT_BY_PLATFORM":
        raise ImportRefused("FBT_ORDER", "Fulfilled by TikTok (not seller-fulfilled)")
    address = order.get("recipient_address") or {}
    payload_addr = _address_payload(order, address)
    if not (payload_addr["address1"] and payload_addr["city"] and payload_addr["zip"] and payload_addr["country"]):
        raise ImportRefused("NO_ADDRESS", "TikTok order has no complete shipping address")

    grouped = {}
    for li in order.get("line_items") or []:
        li_status = str(li.get("display_status") or "").strip().upper()
        if li_status in ("CANCELLED", "CANCEL"):
            continue
        sku = str(li.get("seller_sku") or "").strip()
        if not sku:
            raise ImportRefused("SELLABLE_MISSING", "TikTok line item has no seller_sku")
        sellable_id = _find_sellable(
            session,
            sku,
            li.get("product_name") or "",
            li.get("sku_name") or "",
        )
        if sellable_id is None:
            raise ImportRefused("SELLABLE_MISSING", f"Product {sku} is not in Veeqo")
        unit_price = float(li.get("sale_price") or li.get("original_price") or 0)
        key = (sellable_id, unit_price)
        if key not in grouped:
            grouped[key] = {
                "sellable_id": sellable_id,
                "quantity": 0,
                "tax_rate": 0,
                "price_per_unit": unit_price,
                "remote_id": str(li.get("id") or ""),
            }
        grouped[key]["quantity"] += 1

    lines = list(grouped.values())
    if not lines:
        raise ImportRefused("NO_LINES", "TikTok order has no active product lines")
    return {"lines": lines, "address": payload_addr}


def _customer_id(session, addr):
    email = addr.get("email") or ""
    if email:
        found = _veeqo(session, "GET", "/customers", params={"query": email, "page_size": 20})
        if found.status_code == 200 and isinstance(found.json(), list):
            for customer in found.json():
                if (customer.get("email") or "").strip().lower() == email.lower():
                    return customer["id"]
    response = _veeqo(session, "POST", "/customers", json={"customer": {
        "email": email,
        "phone": addr["phone"],
        "mobile": addr["phone"],
        "customer_type": "retail",
        "billing_address_attributes": addr,
    }})
    if response.status_code not in (200, 201) or not (response.json() or {}).get("id"):
        raise RuntimeError(f"Veeqo customer create failed (HTTP {response.status_code})")
    return response.json()["id"]


def _ledger_path(order_id):
    return os.path.join(STATE_DIR, f"{order_id}.json")


@contextmanager
def order_lock(order_id):
    """Exclusive per-order lock shared by import, cancel, and tracking sync."""
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(_ledger_path(order_id) + ".lock", "w") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield


def write_ledger(order_id, data):
    os.makedirs(STATE_DIR, exist_ok=True)
    path = _ledger_path(order_id)
    with open(path + ".tmp", "w") as fh:
        json.dump(data, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(path + ".tmp", path)
    dir_fd = os.open(STATE_DIR, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def read_ledger(order_id):
    try:
        with open(_ledger_path(order_id)) as fh:
            return json.load(fh)
    except FileNotFoundError:
        return None


def import_order(order_id, veeqo_key, dry_run=False, call_fn=None):
    """Import one TikTok Shop order into Veeqo channel 1013701."""
    if not isinstance(order_id, str) or not re.fullmatch(r"\d{6,30}", order_id):
        raise ValueError("Invalid TikTok order ID")
    with order_lock(order_id):
        with requests.Session() as session:
            session.headers["x-api-key"] = veeqo_key
            existing = _find_in_veeqo(session, order_id)
            ledger = read_ledger(order_id)
            if existing:
                live = [o for o in existing if str(o.get("status") or "") != "cancelled"]
                if live and not dry_run and (ledger or {}).get("state") != "created":
                    write_ledger(order_id, {
                        "state": "created",
                        "at": time.time(),
                        "veeqoOrderId": live[0]["id"],
                        "tiktokOrderId": order_id,
                    })
                return {
                    "status": "exists",
                    "veeqoOrderId": existing[0]["id"],
                    "veeqoStatus": existing[0].get("status"),
                    "copies": len(existing),
                    "live": len(live),
                }
            if ledger and ledger.get("state") == "created":
                raise ImportRefused("ALREADY_IMPORTED", "Order was imported earlier and is no longer listed in Veeqo")
            if ledger and ledger.get("state") == "posting":
                raise ImportRefused("UNCONFIRMED_ATTEMPT", "Earlier import attempt has no confirmed outcome; check Veeqo by hand")
            if ledger and ledger.get("state") == "rejected":
                raise ImportRefused(
                    "VEEQO_REJECTED_EARLIER",
                    f"Order was rejected by Veeqo earlier (HTTP {ledger.get('httpStatus')}, code={ledger.get('errorCode')})",
                )

            order = _read_tiktok_order(order_id, call_fn=call_fn)
            plan = _plan(order, session)
            payment = order.get("payment") or {}
            delivery_cost = float(payment.get("shipping_fee") or 0)
            total_tax = float(payment.get("tax") or 0)
            total_amount = float(payment.get("total_amount") or 0)
            rts_sla_iso = _iso_from_unix(order.get("rts_sla_time"))
            own_bday_iso = _one_business_day_ship_by_iso(order.get("paid_time") or order.get("create_time"))
            if own_bday_iso and rts_sla_iso:
                dispatch_date = min(own_bday_iso, rts_sla_iso)
            else:
                dispatch_date = own_bday_iso or rts_sla_iso
            delivery_sla = _iso_from_unix(order.get("delivery_sla_time"))

            if dry_run:
                return {
                    "status": "would_create",
                    "veeqoOrderId": None,
                    "lines": [
                        {"sellable_id": l["sellable_id"], "quantity": l["quantity"], "price_per_unit": l["price_per_unit"]}
                        for l in plan["lines"]
                    ],
                    "deliveryCost": delivery_cost,
                    "totalTax": total_tax,
                    "dispatchDate": dispatch_date,
                    "dueDate": dispatch_date,
                    "deliverySla": delivery_sla,
                }

            customer_id = _customer_id(session, plan["address"])
            deliver_to = {**plan["address"], "customer_id": customer_id}
            is_free_sample = bool(order.get("is_sample_order")) or total_amount == 0.0
            payment_attrs = (
                {"payment_type": "none", "reference_number": "TikTok free sample"}
                if is_free_sample
                else {"payment_type": "Credit/debit card", "reference_number": order_id}
            )
            order_body = {
                "channel_id": TIKTOK_CHANNEL_ID,
                "customer_id": customer_id,
                "delivery_method_id": DEFAULT_DELIVERY_METHOD_ID,
                "number": order_id,
                "send_notification_email": False,
                "deliver_to_attributes": deliver_to,
                "delivery_cost": delivery_cost,
                "total_tax": total_tax,
                "total_discounts": 0,
                "line_items_attributes": plan["lines"],
                "payment_attributes": payment_attrs,
            }
            if dispatch_date:
                order_body["dispatch_date"] = dispatch_date
                # Veeqo ignores `dispatch_date` on custom_integration channels,
                # so store ONLY the TikTok Ship-By SLA (`rts_sla_time`) in
                # `due_date`. Never store `delivery_sla_time` here.
                order_body["due_date"] = dispatch_date

            write_ledger(order_id, {
                "state": "posting",
                "at": time.time(),
                "tiktokOrderId": order_id,
            })
            try:
                response = _veeqo(session, "POST", "/orders", json={"order": order_body})
            except requests.RequestException as error:
                raise RuntimeError("Veeqo order create: no answer; outcome unknown") from error
            created = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
            if response.status_code not in (200, 201) or not created.get("id"):
                safe_code = _safe_veeqo_error_code(created)
                if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
                    write_ledger(order_id, {
                        "state": "rejected",
                        "at": time.time(),
                        "tiktokOrderId": order_id,
                        "httpStatus": response.status_code,
                        "errorCode": safe_code,
                    })
                    raise ImportRefused(
                        "VEEQO_REJECTED",
                        f"Veeqo rejected order (HTTP {response.status_code}, code={safe_code})",
                    )
                write_ledger(order_id, {
                    "state": "posting",
                    "at": time.time(),
                    "tiktokOrderId": order_id,
                    "lastHttpStatus": response.status_code,
                    "errorCode": safe_code,
                })
                raise RuntimeError(
                    f"Veeqo order create HTTP {response.status_code} (code={safe_code}); outcome unknown"
                )
            write_ledger(order_id, {
                "state": "created",
                "at": time.time(),
                "veeqoOrderId": created["id"],
                "tiktokOrderId": order_id,
            })
            try:
                put_order = {"employee_notes_attributes": [{"text": NOTE}]}
                if dispatch_date:
                    put_order["dispatch_date"] = dispatch_date
                _veeqo(session, "PUT", f"/orders/{created['id']}", json={"order": put_order})
            except requests.RequestException:
                pass
            return {
                "status": "created",
                "veeqoOrderId": created["id"],
                "veeqoNumber": created.get("number"),
                "veeqoChannelId": (created.get("channel") or {}).get("id"),
            }
