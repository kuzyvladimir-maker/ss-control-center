#!/usr/bin/env python3
"""Live Shopify NAN Health shipping bridge (HTTP daemon on 127.0.0.1:8798).

Exposed via nginx at https://mcp.salutem.solutions/nan-shipping/ and called
synchronously by SS Command Center (/api/shipping/nan-rates/refresh and
/api/shipping/nan-buy):

  GET  /health      — liveness + current FetchShippingRates hash + open orders
  POST /still-frozen-order — SSCC-only read of gift, date and order-line metadata
  POST /quote       — live Shopify rates (~1.1 s pure HTTP) for ANY package
                      dims/weight and shipDate (US + International). Auto-heals
                      cookies, CSRF token AND rotated FetchShippingRates hash on
                      401/403/404.
  POST /buy-admin   — buys FedEx or International labels via Shopify's web admin
                      (Playwright subprocess under shared /tmp/nan_rates.lock),
                      strictly 1-shot with price guard + duplicate pre-check.
                      Supports dryRun: true for $0 end-to-end verification.
"""
from __future__ import annotations

import base64
import copy
import datetime
import fcntl
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WS = "/root/.openclaw/workspace"
SESSION_PATH = f"{WS}/.secrets/nan_shopify_session.json"
APP_ENV_PATH = f"{WS}/.secrets/shopify_nanhealth_app.env"
INGEST_ENV_PATH = f"{WS}/.secrets/nan_rates_ingest.env"
API_KEYS_ENV_PATH = f"{WS}/.secrets/api_keys_migrated.env"
ALERT_FLAG = f"{WS}/data/nan_rates_session_expired.flag"
DDP_LABEL_CACHE_PATH = "/tmp/nan_ddp_label_ids.json"
LOCK_FILE = "/tmp/nan_rates.lock"
ADMIN_BUY_SCRIPT = f"{WS}/scripts/nan_admin_buy.py"

DEFAULT_FETCH_URL = (
    "https://admin.shopify.com/api/operations/"
    "bac42104696febe3cd03cb20d457fa4c9d5e6a3c2c5142dbbbd9e27dabf005f6/"
    "FetchShippingRates/shopify/1bndby-p8"
)
DEFAULT_LOCATION_ID = "gid://shopify/Location/106714923375"
DEFAULT_LABEL_ID = "gid://shopify/ShippingLabel/1112855511407"
DEFAULT_BOX = {"l": 6.0, "w": 6.0, "h": 6.0}
DEFAULT_PACK_WEIGHT_LB = 0.25
API_VERSION = "2026-10"

HOST = os.environ.get("NAN_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("NAN_BRIDGE_PORT", "8798"))

_token_lock = threading.Lock()
_shopify_token: dict[str, object] = {"token": None, "until": 0.0}

_orders_lock = threading.Lock()
_orders_cache: dict[str, object] = {"orders": [], "until": 0.0}

_refresh_lock = threading.Lock()
_last_refresh_ts = 0.0


def load_env_file(path: str) -> dict[str, str]:
    d: dict[str, str] = {}
    if not os.path.exists(path):
        return d
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip().strip('"').strip("'")
    return d


def allowed_bearer_tokens() -> list[str]:
    tokens: list[str] = []
    keys = load_env_file(API_KEYS_ENV_PATH)
    for k in ("JACKIE_API_TOKEN_SSCC", "JACKIE_API_TOKEN"):
        v = keys.get(k, "").strip()
        if v:
            tokens.append(v)
    ingest = load_env_file(INGEST_ENV_PATH)
    for k in ("NAN_BRIDGE_SECRET", "NAN_RATES_INGEST_SECRET", "NAN_RATES_SECRET"):
        v = ingest.get(k, "").strip()
        if v:
            tokens.append(v)
    env_tok = os.environ.get("NAN_BRIDGE_SECRET", "").strip()
    if env_tok:
        tokens.append(env_tok)
    return tokens


def check_auth(headers) -> bool:
    tokens = allowed_bearer_tokens()
    if not tokens:
        return False
    auth = (headers.get("Authorization") or "").strip()
    candidate = ""
    if auth.lower().startswith("bearer "):
        candidate = auth[7:].strip()
    if not candidate:
        candidate = (headers.get("x-nan-rates-secret") or "").strip()
    if not candidate:
        return False
    return any(hmac.compare_digest(candidate, t) for t in tokens)


def alert_once(text: str) -> None:
    try:
        if os.path.exists(ALERT_FLAG):
            return
        os.makedirs(os.path.dirname(ALERT_FLAG), exist_ok=True)
        with open(ALERT_FLAG, "w", encoding="utf-8") as f:
            f.write(datetime.datetime.now(datetime.timezone.utc).isoformat())
        subprocess.run(
            ["python3", f"{WS}/scripts/cj.py", "send", "ss-control-center", "135", text],
            timeout=30,
            check=False,
        )
    except Exception:
        pass


def clear_alert() -> None:
    try:
        if os.path.exists(ALERT_FLAG):
            os.remove(ALERT_FLAG)
    except Exception:
        pass


def shopify_admin_token() -> str:
    with _token_lock:
        now = time.time()
        if _shopify_token["token"] and now < float(_shopify_token["until"]):
            return str(_shopify_token["token"])
        e = load_env_file(APP_ENV_PATH)
        data = urllib.parse.urlencode(
            {
                "grant_type": "client_credentials",
                "client_id": e["NANHEALTH_CLIENT_ID"],
                "client_secret": e["NANHEALTH_CLIENT_SECRET"],
            }
        ).encode()
        req = urllib.request.Request(
            f"https://{e['NANHEALTH_SHOP']}/admin/oauth/access_token",
            data=data,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as r:
            j = json.load(r)
        tok = j["access_token"]
        ttl = min(int(j.get("expires_in") or 3600), 12 * 3600) - 300
        _shopify_token["token"] = tok
        _shopify_token["until"] = now + max(ttl, 60)
        return tok


def shopify_gql(query: str, variables: dict | None = None) -> dict:
    e = load_env_file(APP_ENV_PATH)
    body = json.dumps({"query": query, "variables": variables or {}}).encode()
    req = urllib.request.Request(
        f"https://{e['NANHEALTH_SHOP']}/admin/api/{API_VERSION}/graphql.json",
        data=body,
        headers={
            "X-Shopify-Access-Token": shopify_admin_token(),
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        j = json.load(r)
    if j.get("errors"):
        raise RuntimeError(f"Shopify Admin API error: {json.dumps(j['errors'])[:300]}")
    return j.get("data") or {}


ORDER_FIELDS = """
  name
  legacyResourceId
  displayFulfillmentStatus
  totalWeight
  shippingLine { title }
  currentTotalDutiesSet { shopMoney { amount } }
  shippingAddress {
    address1 address2 company city zip provinceCode countryCodeV2 latitude longitude
  }
  fulfillmentOrders(first: 10) { nodes { id status } }
  fulfillments(first: 10) { trackingInfo { number url company } }
  lineItems(first: 30) {
    nodes {
      id
      quantity
      title
      originalUnitPriceSet { shopMoney { amount } }
    }
  }
"""


def list_open_orders(force: bool = False) -> list[dict]:
    with _orders_lock:
        now = time.time()
        if not force and _orders_cache["orders"] and now < float(_orders_cache["until"]):
            return list(_orders_cache["orders"])  # type: ignore[arg-type]
    q = f'{{ orders(first: 50, query: "fulfillment_status:unfulfilled status:open") {{ nodes {{ {ORDER_FIELDS} }} }} }}'
    data = shopify_gql(q)
    nodes = (data.get("orders") or {}).get("nodes") or []
    with _orders_lock:
        _orders_cache["orders"] = nodes
        _orders_cache["until"] = time.time() + 60.0
    return nodes


def find_order(order_number: str, shopify_order_id: str | None = None) -> dict | None:
    clean = re.sub(r"^#+", "", str(order_number or "").strip())
    if not clean and not shopify_order_id:
        return None
    # Check warm cache first
    for o in list_open_orders():
        if clean and str(o.get("name", "")).lstrip("#") == clean:
            return o
        if shopify_order_id and str(o.get("legacyResourceId", "")) == str(shopify_order_id):
            return o
    # Direct lookup by order name
    if clean:
        q = f'query($q: String!) {{ orders(first: 5, query: $q) {{ nodes {{ {ORDER_FIELDS} }} }} }}'
        data = shopify_gql(q, {"q": f"name:#{clean}"})
        for o in (data.get("orders") or {}).get("nodes") or []:
            if str(o.get("name", "")).lstrip("#") == clean:
                return o
    return None


def load_session() -> dict:
    with open(SESSION_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def session_fetch_config(s: dict) -> tuple[str, str, dict, dict]:
    """Return (method, base_url, headers, template_vars) from session JSON."""
    cookie = "; ".join(
        f"{c['name']}={c['value']}"
        for c in s.get("cookies", [])
        if "shopify.com" in str(c.get("domain", ""))
    )
    req_info = s.get("request") or {}
    raw_url = str(req_info.get("url") or DEFAULT_FETCH_URL)
    parsed = urllib.parse.urlparse(raw_url)
    base_url = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
    method = str(req_info.get("method") or "GET").upper()
    # Old Oct-26 hash was POST and returned 404 after Nov 6; upgrade to GET if still on old hash.
    if "6970826e34bfbc76c46045a137970a76793d82be90578c491e18df1688e55a36" in base_url:
        base_url = DEFAULT_FETCH_URL
        method = "GET"
    csrf = (req_info.get("headers") or {}).get("x-csrf-token") or ""
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        ),
        "Accept": "application/json",
        "origin": "https://admin.shopify.com",
        "cookie": cookie,
        "x-csrf-token": csrf,
    }
    tmpl = req_info.get("variables")
    if not isinstance(tmpl, dict):
        try:
            body_raw = json.loads(req_info.get("body") or "{}")
            tmpl = body_raw.get("variables") if isinstance(body_raw, dict) else None
        except Exception:
            tmpl = None
    if not isinstance(tmpl, dict):
        tmpl = {}
    return method, base_url, headers, tmpl


def refresh_session_and_hash(force: bool = False) -> bool:
    """Run Playwright subprocess under shared flock to refresh cookies, CSRF, AND
    the live FetchShippingRates persisted-query hash."""
    global _last_refresh_ts
    with _refresh_lock:
        if not force and (time.time() - _last_refresh_ts) < 30.0:
            return True
        with open(LOCK_FILE, "w") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                proc = subprocess.run(
                    ["xvfb-run", "-a", "python3", ADMIN_BUY_SCRIPT, "--refresh-session"],
                    capture_output=True,
                    text=True,
                    timeout=140,
                )
                ok = proc.returncode == 0 and "REFRESH_OK" in (proc.stdout or "")
                if ok:
                    _last_refresh_ts = time.time()
                    clear_alert()
                    return True
                err_tail = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()[-300:]
                alert_once(
                    f"⚠️ NAN Shipping Bridge: не удалось обновить сессию/хеш Shopify ({err_tail})."
                )
                return False
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def ship_date_iso(ship_date: str | None) -> str:
    now = datetime.datetime.now(datetime.timezone.utc)
    if ship_date and re.match(r"^\d{4}-\d{2}-\d{2}$", ship_date):
        try:
            target = datetime.datetime.fromisoformat(f"{ship_date}T15:00:00+00:00")
            if target > now + datetime.timedelta(minutes=5):
                return target.isoformat().replace("+00:00", "Z")
        except ValueError:
            pass
    return now.isoformat().replace("+00:00", "Z")


_ddp_cache_lock = threading.Lock()


def is_ddp_order(order: dict) -> bool:
    """True when an international order collected prepaid duties/taxes (DDP).
    Shopify Admin restricts DDP orders to DDP-capable services only, keyed off
    the order's own draft ShippingLabel GID."""
    country = ((order.get("shippingAddress") or {}).get("countryCodeV2") or "US").upper()
    if country == "US":
        return False
    try:
        duties = float(((order.get("currentTotalDutiesSet") or {}).get("shopMoney") or {}).get("amount") or 0)
    except (TypeError, ValueError):
        duties = 0.0
    if duties > 0:
        return True
    ship_title = str((order.get("shippingLine") or {}).get("title") or "").lower()
    return "duties" in ship_title or "ddp" in ship_title


def _load_ddp_label_cache() -> dict[str, str]:
    try:
        if os.path.exists(DDP_LABEL_CACHE_PATH):
            with open(DDP_LABEL_CACHE_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items() if v}
    except Exception:
        pass
    return {}


def _save_ddp_label_cache(cache: dict[str, str]) -> None:
    try:
        tmp = f"{DDP_LABEL_CACHE_PATH}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cache, f)
        os.replace(tmp, DDP_LABEL_CACHE_PATH)
    except Exception:
        pass


def resolve_ddp_label_id(shopify_order_id: str, force_refresh: bool = False) -> str | None:
    oid = str(shopify_order_id or "").strip()
    if not oid:
        return None
    with _ddp_cache_lock:
        cache = _load_ddp_label_cache()
        if not force_refresh and cache.get(oid):
            return cache[oid]
    with open(LOCK_FILE, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            proc = subprocess.run(
                ["xvfb-run", "-a", "python3", ADMIN_BUY_SCRIPT, "--resolve-label-id", oid],
                capture_output=True,
                text=True,
                timeout=45,
            )
        except subprocess.TimeoutExpired:
            return None
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
    for line in reversed((proc.stdout or "").splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                res = json.loads(line)
                gid = res.get("shippingLabelId")
                if res.get("ok") and gid:
                    with _ddp_cache_lock:
                        cache = _load_ddp_label_cache()
                        cache[oid] = str(gid)
                        _save_ddp_label_cache(cache)
                    print(
                        f"[nan-bridge] resolved DDP labelId for oid={oid}: {gid} ({res.get('elapsedMs')}ms)",
                        flush=True,
                    )
                    return str(gid)
            except Exception:
                pass
    return None


def build_fetch_variables(
    tmpl: dict,
    order: dict,
    pkg_override: dict | None = None,
    ship_date: str | None = None,
    label_id_override: str | None = None,
) -> tuple[dict, dict]:
    location_id = str(tmpl.get("locationId") or DEFAULT_LOCATION_ID)
    tmpl_labels = tmpl.get("shippingLabels") or []
    label_id = str(
        label_id_override
        or (tmpl_labels[0].get("id") if tmpl_labels and isinstance(tmpl_labels[0], dict) else None)
        or DEFAULT_LABEL_ID
    )
    a = order.get("shippingAddress") or {}
    country = (a.get("countryCodeV2") or "US").upper()

    try:
        grams = float(order.get("totalWeight") or 0)
    except (TypeError, ValueError):
        grams = 0.0
    goods_lb = grams / 453.592 if grams > 0 else 0.0

    if pkg_override:
        l_in = float(pkg_override["l"])
        w_in = float(pkg_override["w"])
        h_in = float(pkg_override["h"])
        weight_lb = round(float(pkg_override["weight_lb"]), 4)
    else:
        l_in = DEFAULT_BOX["l"]
        w_in = DEFAULT_BOX["w"]
        h_in = DEFAULT_BOX["h"]
        weight_lb = round(goods_lb + DEFAULT_PACK_WEIGHT_LB, 2) if goods_lb > 0 else 1.0

    customs: list[dict] = []
    if country != "US":
        nodes = (order.get("lineItems") or {}).get("nodes") or []
        total_qty = sum(max(int(li.get("quantity") or 1), 1) for li in nodes) or 1
        unit_w = round(max(weight_lb * 0.85, 0.2) / total_qty, 2)
        for li in nodes:
            amt = float(
                ((li.get("originalUnitPriceSet") or {}).get("shopMoney") or {}).get("amount")
                or 10.0
            )
            customs.append(
                {
                    "quantity": max(int(li.get("quantity") or 1), 1),
                    "description": str(li.get("title") or "Dietary Supplement")[:80],
                    "value": round(max(amt, 1.0), 2),
                    "weight": {"value": max(unit_w, 0.1), "unit": "POUNDS"},
                    "harmonizedSystemCode": "210690",
                    "countryCodeOfOrigin": "US",
                    "provinceCodeOfOrigin": None,
                    "lineItemId": li["id"],
                }
            )

    vars_obj = {
        "locationId": location_id,
        "shippingLabels": [
            {
                "id": label_id,
                "shipment": {
                    "destination": {
                        "address1": a.get("address1") or "",
                        "address2": a.get("address2") or "",
                        "company": a.get("company") or "",
                        "city": a.get("city") or "",
                        "zip": a.get("zip") or "",
                        "provinceCode": a.get("provinceCode"),
                        "countryCode": country,
                        "latitude": a.get("latitude"),
                        "longitude": a.get("longitude"),
                    },
                    "package": {
                        "name": "Custom",
                        "key": None,
                        "length": l_in,
                        "width": w_in,
                        "height": h_in,
                        "dimensionUnit": "INCHES",
                        "carrierPackageCode": None,
                        "carrierCode": None,
                        "type": "box",
                        "weight": weight_lb,
                        "weightUnit": "POUNDS",
                    },
                    "shippingDate": ship_date_iso(ship_date),
                    "deliveryMethod": {"type": "SHIPPING"},
                    "customsLineItems": customs,
                    "selectedShipmentOptions": [],
                },
            }
        ],
    }
    pkg_out = {"l": l_in, "w": w_in, "h": h_in, "in": True, "weight_lb": weight_lb}
    return vars_obj, pkg_out


def fetch_rates_once(method: str, base_url: str, headers: dict, vars_obj: dict) -> list[dict]:
    if method == "GET":
        qs = urllib.parse.urlencode(
            {
                "operationName": "FetchShippingRates",
                "variables": json.dumps(vars_obj, separators=(",", ":")),
            }
        )
        req = urllib.request.Request(f"{base_url}?{qs}", headers=headers, method="GET")
    else:
        body = json.dumps({"operationName": "FetchShippingRates", "variables": vars_obj}).encode()
        hdrs = {**headers, "Content-Type": "application/json"}
        req = urllib.request.Request(base_url, data=body, headers=hdrs, method="POST")

    with urllib.request.urlopen(req, timeout=35) as r:
        j = json.load(r)

    if j.get("errors"):
        msg = json.dumps(j["errors"])[:300]
        if "auth" in msg.lower() or "login" in msg.lower() or "csrf" in msg.lower():
            raise urllib.error.HTTPError(base_url, 401, msg, None, None)
        raise RuntimeError(msg)

    groups = (j.get("data") or {}).get("shippingRates") or []
    if not groups:
        return []
    g = groups[0]
    out: list[dict] = []
    for r in g.get("shippingRates") or []:
        amt = ((r.get("charge") or {}).get("total") or {}).get("amount")
        if amt is None:
            continue
        days = r.get("expectedDeliveryDays")
        out.append(
            {
                "carrier": r.get("carrierName") or "",
                "service": r.get("serviceName") or r.get("name") or "",
                "price_usd": float(amt),
                "eta_text": f"{days} дн." if days else "",
                "cheapest": r.get("name") == g.get("lowestCostRateKey"),
                "fastest": r.get("name") == g.get("fastestRateKey"),
                "carrier_code": r.get("carrierCode") or "",
                "service_code": r.get("serviceCode") or "",
            }
        )
    return out


def quote_order(
    order_number: str,
    shopify_order_id: str | None = None,
    pkg_override: dict | None = None,
    ship_date: str | None = None,
) -> dict:
    order = find_order(order_number, shopify_order_id)
    if not order:
        raise LookupError(f"NAN order #{str(order_number).lstrip('#')} not found in Shopify")

    ddp = is_ddp_order(order)
    ddp_label_id: str | None = None
    if ddp:
        ddp_label_id = resolve_ddp_label_id(str(order.get("legacyResourceId") or ""))
        if not ddp_label_id:
            raise RuntimeError(
                f"Could not resolve Shopify draft ShippingLabel ID for DDP international order {order.get('name')}"
            )

    last_err: Exception | None = None
    rates: list[dict] = []
    pkg_out: dict = {}
    for attempt in range(2):
        sess = load_session()
        method, base_url, headers, tmpl = session_fetch_config(sess)
        vars_obj, pkg_out = build_fetch_variables(
            tmpl, order, pkg_override, ship_date, label_id_override=ddp_label_id
        )
        try:
            rates = fetch_rates_once(method, base_url, headers, vars_obj)
            if ddp and not rates and attempt == 0:
                fresh_gid = resolve_ddp_label_id(
                    str(order.get("legacyResourceId") or ""), force_refresh=True
                )
                if fresh_gid and fresh_gid != ddp_label_id:
                    ddp_label_id = fresh_gid
                    continue
            clear_alert()
            last_err = None
            break
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (401, 403, 404) and attempt == 0:
                if refresh_session_and_hash(force=True):
                    continue
            raise
        except RuntimeError as e:
            last_err = e
            # If a cached DDP draft ShippingLabel GID expired, resolve a fresh one once.
            if ddp and attempt == 0:
                fresh_gid = resolve_ddp_label_id(
                    str(order.get("legacyResourceId") or ""), force_refresh=True
                )
                if fresh_gid and fresh_gid != ddp_label_id:
                    ddp_label_id = fresh_gid
                    continue
            raise
    if last_err:
        raise last_err

    a = order.get("shippingAddress") or {}
    return {
        "ok": True,
        "captured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "order_name": order["name"],
        "shopify_order_id": str(order["legacyResourceId"]),
        "ship_date": ship_date or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d"),
        "dest": {
            "city": a.get("city"),
            "state": a.get("provinceCode"),
            "country": a.get("countryCodeV2"),
        },
        "package": pkg_out,
        "rates": rates,
    }


def parse_pkg(raw: dict | None) -> dict | None:
    if not isinstance(raw, dict):
        return None
    try:
        l_val = float(raw.get("l"))  # type: ignore[arg-type]
        w_val = float(raw.get("w"))  # type: ignore[arg-type]
        h_val = float(raw.get("h"))  # type: ignore[arg-type]
        wt_val = float(raw.get("weight_lb") if raw.get("weight_lb") is not None else raw.get("weightLb"))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if not all(v > 0 for v in (l_val, w_val, h_val, wt_val)):
        return None
    return {"l": l_val, "w": w_val, "h": h_val, "weight_lb": wt_val}


def run_admin_buy(payload: dict) -> tuple[int, dict]:
    order_number = re.sub(
        r"^#+",
        "",
        str(payload.get("orderNumber") or payload.get("order_number") or "").strip(),
    )
    shopify_order_id = str(
        payload.get("shopifyOrderId") or payload.get("shopify_order_id") or ""
    ).strip() or None
    carrier = str(payload.get("carrier") or "").strip()
    service = str(payload.get("service") or "").strip()
    carrier_code = str(payload.get("carrierCode") or payload.get("carrier_code") or "").strip()
    service_code = str(payload.get("serviceCode") or payload.get("service_code") or "").strip()
    expected_raw = (
        payload.get("expectedPrice")
        if payload.get("expectedPrice") is not None
        else payload.get("expected_price")
    )
    expected_price = float(expected_raw) if expected_raw is not None else None
    pkg = parse_pkg(payload.get("pkg") or payload.get("package"))
    ship_date = str(payload.get("shipDate") or payload.get("ship_date") or "").strip() or None
    dry_run = bool(payload.get("dryRun") or payload.get("dry_run"))

    if not order_number or not pkg or (not service and not service_code):
        return 400, {
            "ok": False,
            "bought": False,
            "code": "INVALID_INPUT",
            "error": "orderNumber, pkg {l,w,h,weight_lb}, and service/serviceCode are required",
        }

    # Pre-check via official Shopify Admin API BEFORE launching browser.
    order = find_order(order_number, shopify_order_id)
    if not order:
        return 404, {
            "ok": False,
            "bought": False,
            "code": "ORDER_NOT_FOUND",
            "error": f"NAN order #{order_number} not found in Shopify",
        }
    tracking_existing = [
        t["number"]
        for f in (order.get("fulfillments") or [])
        for t in (f.get("trackingInfo") or [])
        if t.get("number")
    ]
    open_fo = next(
        (fo["id"] for fo in ((order.get("fulfillmentOrders") or {}).get("nodes") or []) if fo.get("status") == "OPEN"),
        None,
    )
    if tracking_existing or not open_fo:
        return 409, {
            "ok": False,
            "bought": False,
            "code": "ALREADY_FULFILLED",
            "error": f"#{order_number} already has a label or is not open in Shopify",
        }

    req_job = {
        "orderNumber": order_number,
        "shopifyOrderId": str(order["legacyResourceId"]),
        "carrier": carrier,
        "service": service,
        "carrierCode": carrier_code,
        "serviceCode": service_code,
        "expectedPrice": expected_price,
        "pkg": pkg,
        "shipDate": ship_date,
        "dryRun": dry_run,
    }

    # Single-shot browser execution under shared lock. Never retry after clicking Buy.
    with open(LOCK_FILE, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            proc = subprocess.run(
                ["xvfb-run", "-a", "python3", ADMIN_BUY_SCRIPT, "--buy-json"],
                input=json.dumps(req_job),
                capture_output=True,
                text=True,
                timeout=110,
            )
        except subprocess.TimeoutExpired:
            return 502, {
                "ok": False,
                "bought": "unknown",
                "code": "OUTCOME_UNKNOWN",
                "error": "Shopify admin purchase timed out — check the order in Shopify before retrying.",
            }
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)

    # Parse last JSON line emitted by nan_admin_buy.py
    result: dict | None = None
    for line in reversed((proc.stdout or "").splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                result = json.loads(line)
                break
            except Exception:
                pass
    if not isinstance(result, dict):
        err_tail = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()[-400:]
        return 502, {
            "ok": False,
            "bought": "unknown",
            "code": "OUTCOME_UNKNOWN",
            "error": f"Admin buyer returned non-JSON output: {err_tail}",
        }

    status = int(result.pop("_httpStatus", 200 if result.get("ok") else 422))
    # Mirror snake_case and camelCase keys so both conventions work seamlessly.
    if result.get("ok") and result.get("bought") is True:
        result.setdefault("tracking_url", result.get("trackingUrl"))
        result.setdefault("trackingUrl", result.get("tracking_url"))
        result.setdefault("pdf_base64", result.get("pdfBase64"))
        result.setdefault("pdfBase64", result.get("pdf_base64"))
        result.setdefault("label_url", result.get("labelUrl"))
        result.setdefault("labelUrl", result.get("label_url"))
        # Invalidate open orders cache so next check sees the order fulfilled.
        with _orders_lock:
            _orders_cache["until"] = 0.0
    print(
        f"[nan-bridge] buy-admin #{order_number} dryRun={dry_run} status={status} "
        f"ok={result.get('ok')} hasPdf={bool(result.get('pdfBase64'))} "
        f"timingMs={result.get('timingMs')}",
        flush=True,
    )
    return status, result


def run_fetch_pdf(payload: dict) -> tuple[int, dict]:
    order_number = re.sub(
        r"^#+",
        "",
        str(payload.get("orderNumber") or payload.get("order_number") or "").strip(),
    )
    if not re.fullmatch(r"\d{1,12}", order_number):
        return 400, {"ok": False, "error": "numeric orderNumber is required"}
    with open(LOCK_FILE, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            proc = subprocess.run(
                [
                    "xvfb-run",
                    "-a",
                    "python3",
                    ADMIN_BUY_SCRIPT,
                    "--fetch-pdf",
                    order_number,
                    "--include-b64",
                ],
                capture_output=True,
                text=True,
                timeout=45,
            )
        except subprocess.TimeoutExpired:
            return 502, {"ok": False, "error": "PDF fetch timed out"}
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
    result: dict | None = None
    for line in reversed((proc.stdout or "").splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                result = json.loads(line)
                break
            except Exception:
                pass
    if not isinstance(result, dict) or not result.get("ok"):
        err = (result or {}).get("error") or ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()[-300:]
        return 502, {"ok": False, "error": err or "PDF fetch failed"}
    print(
        f"[nan-bridge] fetch-pdf #{order_number} ok=True bytes={result.get('pdfBytes')} elapsedMs={result.get('elapsedMs')}",
        flush=True,
    )
    return 200, result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        sys.stdout.write(f"[nan-bridge] {datetime.datetime.now().isoformat()} " + (fmt % args) + "\n")
        sys.stdout.flush()

    def send_json(self, code: int, obj: dict) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def read_json(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            return {}
        return json.loads(self.rfile.read(n).decode("utf-8"))

    def do_GET(self) -> None:
        path = urllib.parse.urlparse(self.path).path.rstrip("/") or "/"
        if path in ("/health", "/nan-shipping/health"):
            try:
                s = load_session()
                method, base_url, _, _ = session_fetch_config(s)
                m = re.search(r"/operations/([a-f0-9]+)/", base_url)
                h = m.group(1)[:12] if m else "unknown"
                open_cnt = len(list_open_orders())
                self.send_json(
                    200,
                    {
                        "ok": True,
                        "hasSession": True,
                        "method": method,
                        "fetchHashPrefix": h,
                        "openOrders": open_cnt,
                    },
                )
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return
        self.send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if not check_auth(self.headers):
            self.send_json(401, {"ok": False, "error": "Unauthorized"})
            return
        path = urllib.parse.urlparse(self.path).path.rstrip("/")
        try:
            body = self.read_json()
        except Exception as e:
            self.send_json(400, {"ok": False, "error": f"Invalid JSON: {e}"})
            return

        if path in ("/still-frozen-order", "/nan-shipping/still-frozen-order",
                    "/still-frozen-open-orders", "/nan-shipping/still-frozen-open-orders",
                    "/still-frozen-sales", "/nan-shipping/still-frozen-sales",
                    "/still-frozen-sync-tracking", "/nan-shipping/still-frozen-sync-tracking",
                    "/still-frozen-sync-health", "/nan-shipping/still-frozen-sync-health",
                    "/tiktok-sales", "/nan-shipping/tiktok-sales",
                    "/tiktok-sync-tracking", "/nan-shipping/tiktok-sync-tracking"):
            # NAN session and rate-ingest credentials do not authorize reading gift notes.
            auth = self.headers.get("Authorization", "")
            keys = load_env_file(API_KEYS_ENV_PATH)
            if not any(value and hmac.compare_digest(auth.encode(), ("Bearer " + value).encode())
                       for value in (keys.get("JACKIE_API_TOKEN_SSCC"), keys.get("JACKIE_API_TOKEN"))):
                self.send_json(403, {"error": "Command Center authorization required"})
                return
            if path.endswith("/still-frozen-sync-health"):
                from still_frozen_veeqo_sync import read_sync_health
                try:
                    self.send_json(200, read_sync_health())
                except Exception:
                    self.send_json(502, {"error": "Still Frozen sync health unavailable"})
                return
            if path.endswith("/still-frozen-sync-tracking"):
                from still_frozen_veeqo_sync import normalize_order_number, sync_order_status
                if not isinstance(body, dict):
                    self.send_json(400, {"error": "JSON object body required"})
                    return
                try:
                    order_number = normalize_order_number(body.get("orderNumber"))
                except ValueError:
                    self.send_json(400, {"error": "Invalid Still Frozen order number"})
                    return
                push = body.get("push", False)
                ignore_grace = body.get("ignoreGrace", False)
                verify_live = body.get("verifyLive", False)
                reconcile_only = body.get("reconcileOnly", False)
                if (
                    not isinstance(push, bool)
                    or not isinstance(ignore_grace, bool)
                    or not isinstance(verify_live, bool)
                    or not isinstance(reconcile_only, bool)
                ):
                    self.send_json(400, {"error": "push, ignoreGrace, verifyLive, and reconcileOnly must be booleans"})
                    return
                if ignore_grace and not push:
                    self.send_json(400, {"error": "ignoreGrace requires push=true"})
                    return
                if reconcile_only and (push or ignore_grace or verify_live):
                    self.send_json(400, {"error": "reconcileOnly cannot be combined with push, ignoreGrace, or verifyLive"})
                    return
                try:
                    shop = load_env_file(f"{WS}/.secrets/shopify_stillfrozen.env")
                    veeqo_key = load_env_file(f"{WS}/.secrets/veeqo_api.env")["VEEQO_API_KEY"]
                    status = sync_order_status(
                        shop,
                        veeqo_key,
                        order_number,
                        push=push,
                        ignore_grace=ignore_grace,
                        verify_live=verify_live,
                        reconcile_only=reconcile_only,
                    )
                except Exception:
                    self.send_json(502, {"error": "Still Frozen tracking sync unavailable"})
                else:
                    self.send_json(200, status)
                return
            if path.endswith("/tiktok-sync-tracking"):
                from tiktok_veeqo_sync import sync_order_status
                if not isinstance(body, dict):
                    self.send_json(400, {"error": "JSON object body required"})
                    return
                order_id = body.get("orderId")
                if not isinstance(order_id, str) or not re.fullmatch(r"\d{6,30}", order_id):
                    self.send_json(400, {"error": "Invalid TikTok order ID"})
                    return
                push = body.get("push", False)
                ignore_grace = body.get("ignoreGrace", False)
                verify_live = body.get("verifyLive", False)
                reconcile_only = body.get("reconcileOnly", False)
                if (
                    not isinstance(push, bool)
                    or not isinstance(ignore_grace, bool)
                    or not isinstance(verify_live, bool)
                    or not isinstance(reconcile_only, bool)
                ):
                    self.send_json(400, {"error": "push, ignoreGrace, verifyLive, and reconcileOnly must be booleans"})
                    return
                if ignore_grace and not push:
                    self.send_json(400, {"error": "ignoreGrace requires push=true"})
                    return
                if reconcile_only and (push or ignore_grace or verify_live):
                    self.send_json(400, {"error": "reconcileOnly cannot be combined with push, ignoreGrace, or verifyLive"})
                    return
                try:
                    veeqo_key = load_env_file(f"{WS}/.secrets/veeqo_api.env")["VEEQO_API_KEY"]
                    status = sync_order_status(
                        veeqo_key,
                        order_id,
                        push=push,
                        ignore_grace=ignore_grace,
                        verify_live=verify_live,
                        reconcile_only=reconcile_only,
                    )
                except Exception:
                    self.send_json(502, {"error": "TikTok tracking sync unavailable"})
                else:
                    self.send_json(200, status)
                return
            if path.endswith("/tiktok-sales"):
                from tiktok_sales import instant, read_sales
                try:
                    start = instant(body.get("from") if isinstance(body, dict) else None)
                    end = instant(body.get("to") if isinstance(body, dict) else None)
                    if end < start:
                        raise ValueError("Invalid interval")
                except (ValueError, OverflowError):
                    self.send_json(400, {"error": "Invalid sales date range"})
                    return
                try:
                    orders = read_sales(start, end)
                except Exception:
                    self.send_json(502, {"error": "TikTok Shop sales unavailable"})
                else:
                    self.send_json(200, {"orders": orders})
                return
            if path.endswith("/still-frozen-open-orders"):
                from still_frozen_order import list_open_orders
                try:
                    orders = list_open_orders(load_env_file(f"{WS}/.secrets/shopify_stillfrozen.env"))
                except Exception:
                    self.send_json(502, {"error": "Still Frozen open orders unavailable"})
                else:
                    self.send_json(200, {"orders": orders})
                return
            if path.endswith("/still-frozen-sales"):
                from still_frozen_sales import instant, read_sales
                try:
                    start = instant(body.get("from") if isinstance(body, dict) else None)
                    end = instant(body.get("to") if isinstance(body, dict) else None)
                    if end < start:
                        raise ValueError("Invalid interval")
                except (ValueError, OverflowError):
                    self.send_json(400, {"error": "Invalid sales date range"})
                    return
                try:
                    orders = read_sales(start, end, load_env_file(f"{WS}/.secrets/shopify_stillfrozen.env"))
                except Exception:
                    self.send_json(502, {"error": "Still Frozen sales unavailable"})
                else:
                    self.send_json(200, {"orders": orders})
                return
            number = body.get("orderNumber") if isinstance(body, dict) else None
            if not isinstance(number, str) or not re.fullmatch(r"#\d{1,20}", number):
                self.send_json(400, {"error": "Invalid order number"})
                return
            from still_frozen_order import OrderNotFound, lookup
            try:
                result = lookup(number, load_env_file(f"{WS}/.secrets/shopify_stillfrozen.env"))
                if "giftTextDigest" in body:
                    attrs = {a["key"]: a["value"] for a in result["customAttributes"]}
                    line_gift = any(a["value"].strip().lower() == "yes" for line in result["lineItems"]["nodes"]
                                    for a in line["customAttributes"] if a["key"] == "_sf_gift")
                    if attrs.get("Gift", "").strip().lower() != "yes" and not line_gift:
                        self.send_json(404, {"error": "Gift label not available"})
                        return
                    note, sender = attrs.get("Gift note", ""), attrs.get("From", "")
                    digest = hashlib.sha256((note + "\0" + sender).encode()).hexdigest()
                    if digest != body["giftTextDigest"]:
                        self.send_json(409, {"error": "Gift instructions changed. Refresh the order."})
                        return
                    from still_frozen_gift_text import render_text
                    result = {"name": number, "pdf": base64.b64encode(render_text(note, sender)).decode("ascii")}
            except OrderNotFound:
                self.send_json(404, {"error": "Still Frozen order not available"})
            except ValueError:
                self.send_json(422, {"error": "The order instructions could not be printed"})
            except Exception:
                self.send_json(502, {"error": "Still Frozen order lookup unavailable"})
            else:
                self.send_json(200, result)
            return

        if path in ("/quote", "/nan-shipping/quote"):
            order_number = body.get("orderNumber") or body.get("order_number") or ""
            shopify_id = body.get("shopifyOrderId") or body.get("shopify_order_id")
            pkg = parse_pkg(body.get("pkg") or body.get("package"))
            ship_date = body.get("shipDate") or body.get("ship_date")
            if not order_number and not shopify_id:
                self.send_json(400, {"ok": False, "error": "orderNumber is required"})
                return
            try:
                res = quote_order(
                    str(order_number),
                    str(shopify_id) if shopify_id else None,
                    pkg,
                    str(ship_date) if ship_date else None,
                )
                self.send_json(200, res)
            except LookupError as e:
                self.send_json(404, {"ok": False, "error": str(e)})
            except Exception as e:
                self.send_json(502, {"ok": False, "error": str(e)})
            return

        if path in ("/buy-admin", "/nan-shipping/buy-admin"):
            try:
                code, res = run_admin_buy(body)
                self.send_json(code, res)
            except Exception as e:
                self.send_json(
                    502,
                    {"ok": False, "bought": "unknown", "code": "OUTCOME_UNKNOWN", "error": str(e)},
                )
            return

        if path in ("/fetch-pdf", "/nan-shipping/fetch-pdf"):
            try:
                code, res = run_fetch_pdf(body)
                self.send_json(code, res)
            except Exception as e:
                self.send_json(502, {"ok": False, "error": str(e)})
            return

        if path in ("/refresh-session", "/nan-shipping/refresh-session"):
            ok = refresh_session_and_hash(force=True)
            self.send_json(200 if ok else 502, {"ok": ok})
            return

        self.send_json(404, {"ok": False, "error": "Not found"})


def main() -> None:
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"[nan-bridge] listening on http://{HOST}:{PORT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
