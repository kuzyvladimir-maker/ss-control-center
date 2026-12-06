"""Read the TikTok Shop (Salutem Vita) order ledger without customer PII."""
from datetime import datetime, timezone
from decimal import Decimal
import os
import sys

TIKTOK_SCRIPTS_DIR = "/root/.openclaw/workspace/skills/tiktok/scripts"


def _tiktok_call(method, path, query=None, body=None):
    if TIKTOK_SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, TIKTOK_SCRIPTS_DIR)
    import tiktok_shop  # type: ignore[import-not-found]
    return tiktok_shop.call(method, path, query=query, body=body)


def instant(text):
    if not isinstance(text, str):
        raise ValueError("Invalid timestamp")
    date = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if date.tzinfo is None:
        raise ValueError("Timezone required")
    return date.astimezone(timezone.utc)


def _normalize_status(raw_status):
    s = str(raw_status or "").strip().upper()
    if s in ("CANCELLED", "CANCEL"):
        return "Cancelled"
    if s in ("DELIVERED", "COMPLETED", "IN_TRANSIT", "AWAITING_COLLECTION"):
        return "Shipped"
    if s in ("AWAITING_SHIPMENT", "PARTIALLY_SHIPPING"):
        return "Unshipped"
    if s in ("UNPAID", "ON_HOLD"):
        return "Pending"
    return s.replace("_", " ").capitalize() if s else "Unknown"


def _product_units(order, cancelled):
    items = order.get("line_items") or []
    if cancelled:
        return len(items)
    live = [
        li for li in items
        if str(li.get("display_status") or "").strip().upper() not in ("CANCELLED", "CANCEL")
    ]
    return len(live) if live else len(items)


def project(order):
    oid = str(order.get("id") or "").strip()
    if not oid or not oid.isdigit():
        raise RuntimeError("Invalid TikTok order ID")
    created_ts = order.get("create_time")
    if not isinstance(created_ts, (int, float)) or created_ts <= 0:
        raise RuntimeError("Invalid TikTok order timestamp")
    created_dt = datetime.fromtimestamp(created_ts, tz=timezone.utc)

    payment = order.get("payment") or {}
    currency = str(payment.get("currency") or "").strip().upper()
    if currency != "USD":
        raise RuntimeError(f"Unexpected TikTok currency: {currency or 'missing'}")
    total = Decimal(str(payment.get("total_amount") or "0"))
    if not total.is_finite() or total < 0:
        raise RuntimeError("Invalid TikTok order amount")

    raw_status = str(order.get("status") or "").strip().upper()
    status = _normalize_status(raw_status)
    cancelled = status == "Cancelled"
    paid = raw_status != "UNPAID"
    return {
        "id": oid,
        "number": oid,
        "date": created_dt.isoformat().replace("+00:00", "Z"),
        "total": float(total),
        "status": status,
        "paid": paid,
        "units": _product_units(order, cancelled),
    }


def read_sales(start, end, call_fn=None):
    """Fetch TikTok Shop orders created in [start, end] (inclusive UTC)."""
    api_call = call_fn or _tiktok_call
    start_ts = max(0, int(start.timestamp()) - 1)
    end_ts = int(end.timestamp()) + 1

    orders = {}
    page_token = None
    seen_tokens = set()
    for _ in range(50):
        query = {"page_size": "50"}
        if page_token:
            query["page_token"] = page_token
        body = {
            "create_time_ge": start_ts,
            "create_time_lt": end_ts + 1,
        }
        res = api_call("POST", "/order/202309/orders/search", query=query, body=body)
        if not isinstance(res, dict) or res.get("code") != 0:
            raise RuntimeError(
                f"TikTok Shop sales lookup failed (code={res.get('code') if isinstance(res, dict) else 'invalid'})"
            )
        data = res.get("data") or {}
        for raw in data.get("orders") or []:
            row = project(raw)
            dt = instant(row["date"])
            if start <= dt <= end:
                orders[row["id"]] = row
        next_token = data.get("next_page_token") or ""
        if not next_token:
            return list(orders.values())
        if next_token in seen_tokens:
            raise RuntimeError("Incomplete TikTok Shop sales pagination")
        seen_tokens.add(next_token)
        page_token = next_token
    raise RuntimeError("TikTok Shop sales pagination exceeded limit")
