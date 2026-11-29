#!/usr/bin/env python3
"""NAN Health (Shopify) background rate collector — now powered by the live
nan_shipping_service engine (GET FetchShippingRates + auto-heal on 401/403/404).

  nan_rates_http.py --all        refresh every open unfulfilled NAN order
  nan_rates_http.py --pending    refresh pending requests + newly arrived orders
  nan_rates_http.py --dry        print payload, don't post to Command Center
"""
from __future__ import annotations

import datetime
import json
import os
import sys
import time
import urllib.request

WS = "/root/.openclaw/workspace"
sys.path.insert(0, f"{WS}/scripts")
import nan_shipping_service as svc  # noqa: E402

CC = "https://salutemsolutions.info"


def cc_json(url: str, body: dict | None = None, headers: dict | None = None):
    last = None
    data = json.dumps(body).encode() if body is not None else None
    for attempt in range(3):
        try:
            req = urllib.request.Request(
                url,
                data=data,
                headers={"User-Agent": "curl/8.5.0", "Content-Type": "application/json", **(headers or {})},
                method="POST" if data is not None else "GET",
            )
            with urllib.request.urlopen(req, timeout=150) as r:
                return r.status, json.load(r)
        except Exception as e:
            last = e
            time.sleep(5 * (attempt + 1))
    raise last  # type: ignore[misc]


def main() -> None:
    dry = "--dry" in sys.argv
    keys = svc.load_env_file(svc.API_KEYS_ENV_PATH)
    secret_hdr = {
        "Authorization": f"Bearer {keys.get('JACKIE_API_TOKEN_SSCC') or keys['JACKIE_API_TOKEN']}",
        "Content-Type": "application/json",
    }
    ingest = svc.load_env_file(svc.INGEST_ENV_PATH)
    if ingest.get("NAN_RATES_INGEST_SECRET"):
        secret_hdr["x-nan-rates-secret"] = ingest["NAN_RATES_INGEST_SECRET"]

    only: set[str] | None = None
    _, p = cc_json(f"{CC}/api/shipping/nan-rates/pending", headers=secret_hdr)
    overrides = p.get("packages") or {}
    if "--pending" in sys.argv:
        only = {x["order_name"].lstrip("#") for x in p.get("pending", [])}

    all_open = svc.list_open_orders(force=True)
    seen_f = f"{WS}/data/nan_seen_orders.json"
    seen = set(json.load(open(seen_f))) if os.path.exists(seen_f) else None
    names = {o["name"].lstrip("#") for o in all_open}
    if seen is None:
        os.makedirs(os.path.dirname(seen_f), exist_ok=True)
        json.dump(sorted(names), open(seen_f, "w"))
        seen = names
    if only is not None:
        only |= names - seen
        if not only:
            return
    orders = [o for o in all_open if only is None or o["name"].lstrip("#") in only]
    if not orders:
        return

    payload = {
        "captured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "orders": [],
    }
    for o in orders:
        num = o["name"].lstrip("#")
        ov = svc.parse_pkg(overrides.get(num))
        try:
            q = svc.quote_order(num, str(o["legacyResourceId"]), ov, None)
            payload["orders"].append(
                {
                    "order_name": q["order_name"],
                    "shopify_order_id": q["shopify_order_id"],
                    "dest": q["dest"],
                    "package": q["package"],
                    "rates": q["rates"],
                }
            )
        except Exception as e:
            print(f"[nan-rates] order #{num} failed: {e}", file=sys.stderr)

    if not payload["orders"]:
        raise SystemExit("NO_ORDERS_QUOTED")

    if not dry:
        os.makedirs(os.path.dirname(seen_f), exist_ok=True)
        json.dump(sorted(names), open(seen_f, "w"))
    if dry:
        print(json.dumps(payload, ensure_ascii=False)[:3000])
        return
    st, res = cc_json(f"{CC}/api/shipping/nan-rates", payload, secret_hdr)
    print(datetime.datetime.now().isoformat(), "POST", st, res.get("saved"))


if __name__ == "__main__":
    main()
