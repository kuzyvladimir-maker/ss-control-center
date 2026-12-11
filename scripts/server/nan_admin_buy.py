#!/usr/bin/env python3
"""Playwright helper for NAN Health Shopify Admin:
  --refresh-session : opens an open NAN order's "Create shipping label" page to
                      capture fresh cookies, x-csrf-token, AND the current
                      FetchShippingRates persisted-query URL hash + template.
  --buy-json        : reads a single JSON job from stdin and runs a single-shot
                      Shopify Admin label purchase (for FedEx & International
                      orders not supported by Shopify's shippingLabelPurchase
                      GraphQL mutation). Supports dryRun: true ($0 verification).
  --fetch-pdf <num> : read-only fetch of an already-bought order's 4x6 PDF label
                      via Shopify's ShippingLabelsDocumentCreate operation.
"""
from __future__ import annotations

import base64
import datetime
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from playwright.sync_api import sync_playwright

WS = "/root/.openclaw/workspace"
STORE = "1bndby-p8"
PROFILE = "/root/.openclaw/browser-profiles/nan-macbook"
SESSION_PATH = f"{WS}/.secrets/nan_shopify_session.json"
APP_ENV_PATH = f"{WS}/.secrets/shopify_nanhealth_app.env"
# Egress for admin.shopify.com: only the work iMac (owner decision 2026-12-11:
# "not through the MacBook, through the iMac at work"). One stable IP keeps
# the Shopify session valid; the MacBook was often offline and every refresh
# then failed with ERR_PROXY_CONNECTION_FAILED.
PROXY_PORTS = (1083,)  # workimac-socks-shopify: work iMac 2012, same egress IP as the staff who log in to NAN Shopify (owner, 2026-12-11)


def _live_proxy() -> str:
    import socket
    for port in PROXY_PORTS:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=3) as sk:
                sk.settimeout(5)
                # SOCKS5 greeting: require a real SOCKS answer, not just TCP.
                sk.sendall(b"\x05\x01\x00")
                if sk.recv(2) == b"\x05\x00":
                    return f"socks5://127.0.0.1:{port}"
        except OSError:
            continue
    return f"socks5://127.0.0.1:{PROXY_PORTS[0]}"


PROXY_URL = _live_proxy()
API_VERSION = "2026-10"
DEFAULT_DOC_CREATE_URL = (
    "https://admin.shopify.com/api/operations/"
    "245be9c290577e7fc82d1207c4c8ebaa6845f47ba2a03a0e14206614dd97dbbd/"
    f"ShippingLabelsDocumentCreate/shopify/{STORE}"
)
CHROME_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_TOKEN_CACHE: dict[str, object] = {"shop": None, "token": None, "until": 0.0}


def load_env(path: str) -> dict[str, str]:
    d: dict[str, str] = {}
    if not os.path.exists(path):
        return d
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.strip().split("=", 1)
                d[k.strip()] = v.strip().strip('"').strip("'")
    return d


def admin_token() -> tuple[str, str]:
    now = time.time()
    if _TOKEN_CACHE["token"] and _TOKEN_CACHE["shop"] and now < float(_TOKEN_CACHE["until"]):
        return str(_TOKEN_CACHE["shop"]), str(_TOKEN_CACHE["token"])
    e = load_env(APP_ENV_PATH)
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
    _TOKEN_CACHE["shop"] = e["NANHEALTH_SHOP"]
    _TOKEN_CACHE["token"] = tok
    _TOKEN_CACHE["until"] = now + max(ttl, 60)
    return e["NANHEALTH_SHOP"], tok


def shopify_gql(query: str, variables: dict | None = None) -> dict:
    shop, tok = admin_token()
    req = urllib.request.Request(
        f"https://{shop}/admin/api/{API_VERSION}/graphql.json",
        data=json.dumps({"query": query, "variables": variables or {}}).encode(),
        headers={"X-Shopify-Access-Token": tok, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r).get("data") or {}


def first_open_order_id() -> str | None:
    data = shopify_gql(
        '{ orders(first: 5, query: "fulfillment_status:unfulfilled status:open") { nodes { legacyResourceId } } }'
    )
    nodes = (data.get("orders") or {}).get("nodes") or []
    return str(nodes[0]["legacyResourceId"]) if nodes else None


def find_order_by_number(order_number: str) -> dict | None:
    clean = re.sub(r"^#+", "", str(order_number or "").strip())
    if not clean:
        return None
    data = shopify_gql(
        'query($q: String!) { orders(first: 5, query: $q) { nodes { name legacyResourceId fulfillments(first: 10) { id trackingInfo { number url company } } } } }',
        {"q": f"name:#{clean}"},
    )
    for n in (data.get("orders") or {}).get("nodes") or []:
        if str(n.get("name") or "").lstrip("#") == clean:
            return n
    return None


def launch_ctx(p):
    return p.chromium.launch_persistent_context(
        PROFILE,
        executable_path="/usr/bin/google-chrome",
        headless=False,
        proxy={"server": PROXY_URL},
        viewport={"width": 1440, "height": 1000},
        args=["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    )


def load_session_safe() -> dict:
    if not os.path.exists(SESSION_PATH):
        return {}
    try:
        with open(SESSION_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_session_atomic(payload: dict) -> None:
    tmp = f"{SESSION_PATH}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.chmod(tmp, 0o600)
    os.replace(tmp, SESSION_PATH)


def is_doc_create_op_url(url: str) -> bool:
    return bool(url) and "/api/operations/" in url and "/ShippingLabelsDocumentCreate/" in url


def save_doc_create_url(doc_url: str) -> None:
    if not is_doc_create_op_url(doc_url):
        return
    clean_url = doc_url.split("?", 1)[0]
    try:
        prev = load_session_safe()
        if prev.get("doc_create_url") == clean_url:
            return
        prev["doc_create_url"] = clean_url
        save_session_atomic(prev)
    except Exception:
        pass


def get_doc_create_url() -> str:
    prev = load_session_safe()
    u = str(prev.get("doc_create_url") or "").strip()
    return u if is_doc_create_op_url(u) else DEFAULT_DOC_CREATE_URL


def fetch_pdf_bytes_from_url(url: str, timeout: int = 20) -> bytes | None:
    if not url:
        return None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": CHROME_UA}, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
        if raw and raw[:5] == b"%PDF-":
            return raw
    except Exception:
        pass
    return None


def create_label_pdf_http(
    label_gid: str,
    cookies: list[dict],
    csrf: str,
    doc_create_url: str | None = None,
) -> tuple[str | None, bytes | None]:
    """Call Shopify's ShippingLabelsDocumentCreate GraphQL operation over pure HTTP
    and download the signed 4x6 thermal PDF from GCS (~1.2s total)."""
    if not label_gid or not csrf:
        return None, None
    cookie_hdr = "; ".join(
        f"{c['name']}={c['value']}"
        for c in cookies
        if "shopify.com" in str(c.get("domain", ""))
    )
    if not cookie_hdr:
        return None, None
    op_url = doc_create_url or get_doc_create_url()
    body = json.dumps(
        {
            "operationName": "ShippingLabelsDocumentCreate",
            "variables": {
                "shippingLabels": [label_gid],
                "artifacts": ["LABEL"],
                "pageSize": None,
                "contentDisposition": "INLINE",
            },
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        op_url,
        data=body,
        headers={
            "User-Agent": CHROME_UA,
            "Accept": "application/json",
            "Content-Type": "application/json",
            "origin": "https://admin.shopify.com",
            "cookie": cookie_hdr,
            "x-csrf-token": csrf,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            j = json.load(r)
        doc = (j.get("data") or {}).get("shippingLabelsDocumentCreate") or {}
        pdf_url = doc.get("url")
        if pdf_url:
            raw = fetch_pdf_bytes_from_url(pdf_url, timeout=20)
            if raw:
                return pdf_url, raw
    except Exception:
        pass
    return None, None


def refresh_session() -> bool:
    oid = first_open_order_id()
    captured: dict = {}
    csrf_seen: list[str] = []

    with sync_playwright() as p:
        ctx = launch_ctx(p)
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()

        def on_req(req):
            h = req.headers
            if h.get("x-csrf-token"):
                csrf_seen.append(h["x-csrf-token"])
            if "FetchShippingRates" in req.url and not captured:
                parsed = urllib.parse.urlparse(req.url)
                qs = urllib.parse.parse_qs(parsed.query)
                vars_obj = None
                if "variables" in qs:
                    try:
                        vars_obj = json.loads(qs["variables"][0])
                    except Exception:
                        pass
                elif req.post_data:
                    try:
                        pd = json.loads(req.post_data)
                        vars_obj = pd.get("variables") if isinstance(pd, dict) else None
                    except Exception:
                        pass
                captured["method"] = req.method
                captured["url"] = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
                captured["csrf"] = h.get("x-csrf-token") or ""
                captured["variables"] = vars_obj

        pg.on("request", on_req)
        target_url = (
            f"https://admin.shopify.com/store/{STORE}/orders/{oid}"
            if oid
            else f"https://admin.shopify.com/store/{STORE}/orders"
        )
        pg.goto(target_url, wait_until="domcontentloaded", timeout=45000)
        if oid:
            btn = pg.locator("main").get_by_text("Create shipping label", exact=False).first
            try:
                btn.wait_for(state="visible", timeout=25000)
                btn.click(timeout=15000)
                deadline = time.time() + 20.0
                while time.time() < deadline and not captured:
                    pg.wait_for_timeout(200)
            except Exception as e:
                print(f"[refresh] label page open warn: {e}", file=sys.stderr)
        else:
            deadline = time.time() + 15.0
            while time.time() < deadline and not csrf_seen:
                pg.wait_for_timeout(300)
        cookies = ctx.cookies()
        in_admin = "admin.shopify.com/store" in pg.url
        ctx.close()

    csrf = captured.get("csrf") or (csrf_seen[-1] if csrf_seen else "")
    if not in_admin or not csrf:
        return False

    prev = load_session_safe()
    req_obj = dict(prev.get("request") or {})
    if captured.get("url"):
        req_obj["url"] = captured["url"]
    if captured.get("method"):
        req_obj["method"] = captured["method"]
    if captured.get("variables"):
        req_obj["variables"] = captured["variables"]
    hdrs = dict(req_obj.get("headers") or {})
    hdrs["x-csrf-token"] = csrf
    req_obj["headers"] = hdrs
    prev["request"] = req_obj
    prev["cookies"] = [
        {"name": c["name"], "value": c["value"], "domain": c["domain"]}
        for c in cookies
        if "shopify.com" in c["domain"]
    ]
    prev["refreshed_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    save_session_atomic(prev)
    return True


def norm_text(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


def match_rate_in_list(
    rates: list[dict],
    carrier_code: str,
    service_code: str,
    carrier: str,
    service: str,
) -> dict | None:
    cc = (carrier_code or "").strip().lower()
    sc = (service_code or "").strip().lower()
    if cc and sc:
        for r in rates:
            if (
                str(r.get("carrierCode") or "").strip().lower() == cc
                and str(r.get("serviceCode") or "").strip().lower() == sc
            ):
                return r
    want_svc = norm_text(service)
    want_car = norm_text(carrier)
    for r in rates:
        r_svc = norm_text(r.get("serviceName") or r.get("name") or "")
        r_car = norm_text(r.get("carrierName") or "")
        if want_svc and r_svc == want_svc and (not want_car or want_car in r_car or r_car in want_car):
            return r
    for r in rates:
        r_svc = norm_text(r.get("serviceName") or r.get("name") or "")
        if want_svc and (want_svc in r_svc or r_svc in want_svc):
            return r
    return None


def set_custom_package_and_weight(pg, pkg: dict) -> dict:
    """Apply box LxWxH (in) and total weight (lb) on Shopify's label page.
    Returns pkgMethod, weightApplied, and changed (True only if box or weight
    actually differed from what Shopify already had selected)."""
    l_in = float(pkg["l"])
    w_in = float(pkg["w"])
    h_in = float(pkg["h"])
    wt_lb = float(pkg["weight_lb"])
    info = {"pkgMethod": "unchanged", "weightApplied": False, "changed": False}

    # 1. Check current package button label; if it doesn't already match L x W x H,
    #    open the package picker and pick an exact match or add a custom package.
    pkg_btn = pg.locator('button[aria-label="Select a package"]').first
    if pkg_btn.count() > 0:
        cur_txt = (pkg_btn.inner_text() or "").replace("×", "x")
        dim_pat = rf"\b{int(round(l_in))}\s*x\s*{int(round(w_in))}\s*x\s*{int(round(h_in))}\b"
        if re.search(dim_pat, cur_txt, re.I):
            info["pkgMethod"] = "already_selected"
        else:
            pkg_btn.click(timeout=10000)
            pg.wait_for_timeout(450)
            # NOTE: Polaris ActionList popovers use fixed positioning / shadow DOM where
            # el.offsetParent can be null even when visible on screen — check bounding rect!
            matched_saved = pg.evaluate(
                """([l, w, h]) => {
                    const pat = new RegExp(`\\\\b${l}\\\\s*[x×]\\\\s*${w}\\\\s*[x×]\\\\s*${h}\\\\b`, 'i');
                    function findAndClick(root) {
                        for (const el of root.querySelectorAll('button[role="menuitem"], [role="option"], [role="menuitem"], .Polaris-ActionList__Item')) {
                            if (el.getAttribute('aria-label') === 'Select a package') continue;
                            const t = (el.innerText || '').trim();
                            const r = el.getBoundingClientRect();
                            if (pat.test(t) && r.width > 0 && r.height > 0) {
                                el.click();
                                return t.slice(0, 60);
                            }
                        }
                        for (const el of root.querySelectorAll('*')) {
                            if (el.shadowRoot) {
                                const hit = findAndClick(el.shadowRoot);
                                if (hit) return hit;
                            }
                        }
                        return null;
                    }
                    return findAndClick(document.body);
                }""",
                [int(round(l_in)), int(round(w_in)), int(round(h_in))],
            )
            if matched_saved:
                info["pkgMethod"] = f"saved:{matched_saved}"
                info["changed"] = True
                pg.wait_for_timeout(350)
            else:
                clicked_add = pg.evaluate(
                    """() => {
                        function walk(root) {
                            for (const el of root.querySelectorAll('button, s-internal-button, [role=menuitem]')) {
                                const t = (el.innerText || el.textContent || '').trim();
                                if (/^add package$/i.test(t)) {
                                    el.click();
                                    return true;
                                }
                            }
                            for (const el of root.querySelectorAll('*')) {
                                if (el.shadowRoot && walk(el.shadowRoot)) return true;
                            }
                            return false;
                        }
                        return walk(document.body);
                    }"""
                )
                if clicked_add:
                    pg.wait_for_timeout(600)
                    pkg_name = f"CC-{int(round(l_in))}x{int(round(w_in))}x{int(round(h_in))}"
                    # Fill Add Package fields via React-compatible native setter (proven to create
                    # exact custom LxWxH boxes cleanly inside Shopify's Polaris modal).
                    filled = pg.evaluate(
                        """([l, w, h, name]) => {
                            const setVal = (el, val) => {
                                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                                setter.call(el, String(val));
                                el.dispatchEvent(new Event('input', { bubbles: true }));
                                el.dispatchEvent(new Event('change', { bubbles: true }));
                                el.dispatchEvent(new Event('blur', { bubbles: true }));
                            };
                            const hits = {};
                            function walk(root) {
                                for (const el of root.querySelectorAll('input')) {
                                    const r = el.getBoundingClientRect();
                                    if (r.width === 0 || r.height === 0) continue;
                                    const label = (
                                        (el.id && root.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent) ||
                                        el.getAttribute('aria-label') ||
                                        el.getAttribute('name') ||
                                        ''
                                    ).toLowerCase();
                                    if (label.includes('length') && !hits.l) { setVal(el, l); hits.l = true; }
                                    else if (label.includes('width') && !hits.w) { setVal(el, w); hits.w = true; }
                                    else if (label.includes('height') && !hits.h) { setVal(el, h); hits.h = true; }
                                    else if (label.includes('weight') && !hits.wt) { setVal(el, 0.1); hits.wt = true; }
                                    else if (label.includes('name') && !hits.name) { setVal(el, name); hits.name = true; }
                                }
                                for (const el of root.querySelectorAll('*')) {
                                    if (el.shadowRoot) walk(el.shadowRoot);
                                }
                            }
                            const dialog = document.querySelector('[role=dialog]') || document.body;
                            walk(dialog);
                            return hits;
                        }""",
                        [round(l_in, 2), round(w_in, 2), round(h_in, 2), pkg_name],
                    )
                    filled_ok = bool(filled.get("l") and filled.get("w") and filled.get("h"))
                    if filled_ok:
                        pg.wait_for_timeout(300)
                        pg.evaluate(
                            """() => {
                                const dialog = document.querySelector('[role=dialog]') || document.body;
                                function walk(root) {
                                    for (const el of root.querySelectorAll('button, s-internal-button')) {
                                        const t = (el.innerText || el.textContent || '').trim();
                                        if (/^(add package|save)$/i.test(t)) {
                                            el.click();
                                            return true;
                                        }
                                    }
                                    for (const el of root.querySelectorAll('*')) {
                                        if (el.shadowRoot && walk(el.shadowRoot)) return true;
                                    }
                                    return false;
                                }
                                return walk(dialog);
                            }"""
                        )
                        # Wait up to 3.0s for dialog to close cleanly
                        dlg_end = time.time() + 3.0
                        while time.time() < dlg_end:
                            if pg.locator('[role=dialog]').count() == 0:
                                break
                            pg.wait_for_timeout(150)
                        if pg.locator('[role=dialog]').count() > 0:
                            pg.keyboard.press("Escape")
                            pg.wait_for_timeout(300)
                        else:
                            info["pkgMethod"] = f"created:{pkg_name}"
                            info["changed"] = True
                            # Ensure the package dropdown popover is completely closed before clicking Total Weight
                            # (otherwise clicking Total Weight can click an item inside the open popover!).
                            pg.wait_for_timeout(400)
                            has_open_menu = pg.evaluate(
                                """() => {
                                    for (const el of document.querySelectorAll('button[role="menuitem"], .Polaris-ActionList__Item')) {
                                        const r = el.getBoundingClientRect();
                                        if (r.width > 50 && r.height > 20) return true;
                                    }
                                    return false;
                                }"""
                            )
                            if has_open_menu:
                                pg.keyboard.press("Escape")
                                pg.wait_for_timeout(350)
                            # Let Shopify settle the newly selected package's default weight before editing Total Weight.
                            pg.wait_for_timeout(500)

    # 2. Set Total weight (with package) in pounds using REAL Playwright keyboard events
    #    (raw HTMLInputElement.prototype.value setter does NOT trigger React/Polaris requote!).
    wt_target = pg.evaluate(
        """() => {
            let target = null;
            const rootEl = document.querySelector('main') || document.body;
            function walk(root) {
                for (const el of root.querySelectorAll('input[type="number"]')) {
                    if (el.closest('[role=dialog]')) continue;
                    const id = el.id || '';
                    if (id.includes('LineItem') || id.startsWith('P0-')) continue;
                    const r = el.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) continue;
                    target = { id, value: el.value };
                }
                for (const el of root.querySelectorAll('*')) {
                    if (el.shadowRoot) walk(el.shadowRoot);
                }
            }
            walk(rootEl);
            return target;
        }"""
    )
    target_wt = round(wt_lb, 3)
    if wt_target and wt_target.get("id"):
        try:
            cur_val = float(wt_target.get("value"))
        except (TypeError, ValueError):
            cur_val = None
        if cur_val is not None and abs(cur_val - target_wt) < 0.005:
            info["weightApplied"] = True
        else:
            wt_str = f"{target_wt:g}"
            loc = pg.locator(f'input[id="{wt_target["id"]}"]').first
            loc.scroll_into_view_if_needed(timeout=5000)
            loc.click(force=True, timeout=5000)
            pg.keyboard.press("Control+A")
            pg.keyboard.press("Backspace")
            pg.keyboard.type(wt_str, delay=20)
            pg.keyboard.press("Enter")
            pg.keyboard.press("Tab")
            pg.wait_for_timeout(200)
            info["weightApplied"] = True
            info["changed"] = True
    return info


def set_shipping_date(pg, ship_date: str | None) -> tuple[str | None, bool]:
    if not ship_date or not re.match(r"^\d{4}-\d{2}-\d{2}$", ship_date):
        return None, False
    dt = datetime.date.fromisoformat(ship_date)
    mon_abbr = dt.strftime("%b")
    day_num = str(dt.day)
    year_str = str(dt.year)
    chosen = pg.evaluate(
        """([mon, day, yr]) => {
            const patVal = new RegExp(`${mon}\\\\s+0?${day}\\\\s+${yr}`, 'i');
            const patTxt = new RegExp(`${mon},?\\\\s+0?${day}\\\\b`, 'i');
            function walk(root) {
                for (const sel of root.querySelectorAll('select[name="Shipping date"]')) {
                    for (const opt of sel.options) {
                        if (patVal.test(opt.value) || patTxt.test(opt.textContent || '')) {
                            const already = sel.value === opt.value;
                            if (!already) {
                                sel.value = opt.value;
                                sel.dispatchEvent(new Event('change', { bubbles: true }));
                            }
                            return { label: opt.textContent || opt.value, changed: !already };
                        }
                    }
                }
                for (const el of root.querySelectorAll('*')) {
                    if (el.shadowRoot) {
                        const hit = walk(el.shadowRoot);
                        if (hit) return hit;
                    }
                }
                return null;
            }
            return walk(document.body);
        }""",
        [mon_abbr, day_num, year_str],
    )
    if isinstance(chosen, dict):
        return chosen.get("label"), bool(chosen.get("changed"))
    return None, False


def find_order_page_label_handles(pg) -> dict:
    """Inspect current DOM for Shopify's Polaris reprint/label buttons and ShippingLabel GIDs."""
    try:
        return pg.evaluate(
            """() => {
                const labelGids = [];
                let printBtnId = null;
                function walk(root) {
                    for (const el of root.querySelectorAll('[id]')) {
                        const id = el.id || '';
                        const m = id.match(/gid:\\/\\/shopify\\/ShippingLabel\\/(\\d+)/);
                        if (m && !labelGids.includes(m[0])) labelGids.push(m[0]);
                        if (!printBtnId && (id.startsWith('PRINT_SHIPPING_LABEL-') || id.startsWith('shippingLabel-gid://shopify/ShippingLabel/'))) {
                            printBtnId = id;
                        }
                    }
                    for (const el of root.querySelectorAll('*')) {
                        if (el.shadowRoot) walk(el.shadowRoot);
                    }
                }
                walk(document);
                return { labelGids, printBtnId };
            }"""
        )
    except Exception:
        return {"labelGids": [], "printBtnId": None}


def click_print_button_by_id(pg, btn_id: str) -> bool:
    if not btn_id:
        return False
    try:
        return bool(
            pg.evaluate(
                """(targetId) => {
                    function walk(root) {
                        const direct = root.getElementById ? root.getElementById(targetId) : null;
                        if (direct) { direct.click(); return true; }
                        for (const el of root.querySelectorAll('[id]')) {
                            if (el.id === targetId) { el.click(); return true; }
                        }
                        for (const el of root.querySelectorAll('*')) {
                            if (el.shadowRoot && walk(el.shadowRoot)) return true;
                        }
                        return false;
                    }
                    return walk(document);
                }""",
                btn_id,
            )
        )
    except Exception:
        return False


def retrieve_pdf_after_purchase(
    ctx,
    pg,
    oid: str,
    doc_urls: list[str],
    post_buy_label_gids: list[str],
    csrf_seen: list[str],
) -> tuple[str | None, str | None]:
    """Retrieve real %PDF- bytes (4x6 thermal label) via 3 fast fallback tiers.
    Always reloads /orders/{oid} cleanly if handles aren't visible yet (handles
    the Shopify SPA post-buy race where tracking exists 1-3s before the order
    page renders the ShippingLabel button). Returns (pdf_base64, label_url)."""
    # Tier 1: Already intercepted a ShippingLabelsDocumentCreate URL
    if doc_urls:
        raw = fetch_pdf_bytes_from_url(doc_urls[-1], timeout=20)
        if raw:
            return base64.b64encode(raw).decode("ascii"), doc_urls[-1]

    # Tier 2: Pure-HTTP ShippingLabelsDocumentCreate if we already captured the purchased ShippingLabel GID
    cookies = ctx.cookies()
    csrf = csrf_seen[-1] if csrf_seen else ""
    if post_buy_label_gids and csrf:
        for gid in reversed(post_buy_label_gids):
            pdf_url, raw = create_label_pdf_http(gid, cookies, csrf)
            if raw:
                return base64.b64encode(raw).decode("ascii"), pdf_url

    # Tier 3: Load/reload the order page (up to 2 fresh loads) to find the real
    # ShippingLabel GID / Reprint button once Shopify attaches the label document.
    order_url = f"https://admin.shopify.com/store/{STORE}/orders/{oid}"
    handles: dict = {"labelGids": [], "printBtnId": None}
    tried_gids: set[str] = set(post_buy_label_gids)

    for attempt in range(2):
        # On attempt 0, give the current page 1.2s ONLY if it is already on /orders/{oid};
        # otherwise navigate/reload cleanly so we never poll stale pre-purchase DOM.
        if attempt == 0 and f"/orders/{oid}" in pg.url:
            quick_end = time.time() + 1.2
            while time.time() < quick_end:
                if doc_urls:
                    raw = fetch_pdf_bytes_from_url(doc_urls[-1], timeout=20)
                    if raw:
                        return base64.b64encode(raw).decode("ascii"), doc_urls[-1]
                handles = find_order_page_label_handles(pg)
                if handles.get("labelGids") or handles.get("printBtnId"):
                    break
                pg.wait_for_timeout(200)

        if not handles.get("labelGids") and not handles.get("printBtnId"):
            try:
                if f"/orders/{oid}" in pg.url:
                    pg.reload(wait_until="domcontentloaded", timeout=25000)
                else:
                    pg.goto(order_url, wait_until="domcontentloaded", timeout=25000)
            except Exception:
                pass
            wait_sec = 5.0 if attempt == 0 else 6.0
            deadline = time.time() + wait_sec
            while time.time() < deadline:
                if doc_urls:
                    raw = fetch_pdf_bytes_from_url(doc_urls[-1], timeout=20)
                    if raw:
                        return base64.b64encode(raw).decode("ascii"), doc_urls[-1]
                handles = find_order_page_label_handles(pg)
                if handles.get("labelGids") or handles.get("printBtnId"):
                    break
                pg.wait_for_timeout(250)

        if handles.get("labelGids") or handles.get("printBtnId"):
            break

    # Try pure-HTTP with the DOM-discovered ShippingLabel GID (with 1 short retry if PDF is still rendering)
    cookies = ctx.cookies()
    csrf = csrf_seen[-1] if csrf_seen else csrf
    for gid in reversed(handles.get("labelGids") or []):
        if gid in tried_gids:
            continue
        tried_gids.add(gid)
        for http_try in range(2):
            pdf_url, raw = create_label_pdf_http(gid, cookies, csrf)
            if raw:
                return base64.b64encode(raw).decode("ascii"), pdf_url
            if http_try == 0:
                pg.wait_for_timeout(1000)

    # Finally, JS-click the Reprint button inside the authenticated Shopify page
    btn_id = handles.get("printBtnId")
    if btn_id:
        before_cnt = len(doc_urls)
        if click_print_button_by_id(pg, btn_id):
            wait_end = time.time() + 8.0
            while time.time() < wait_end and len(doc_urls) == before_cnt:
                pg.wait_for_timeout(200)
            if len(doc_urls) > before_cnt:
                raw = fetch_pdf_bytes_from_url(doc_urls[-1], timeout=20)
                if raw:
                    return base64.b64encode(raw).decode("ascii"), doc_urls[-1]

    return None, (doc_urls[-1] if doc_urls else None)


def _parse_fetch_rates_vars(req) -> dict | None:
    try:
        parsed = urllib.parse.urlparse(req.url)
        qs = urllib.parse.parse_qs(parsed.query)
        if "variables" in qs:
            return json.loads(qs["variables"][0])
        if req.post_data:
            pd = json.loads(req.post_data)
            if isinstance(pd, dict) and isinstance(pd.get("variables"), dict):
                return pd["variables"]
    except Exception:
        pass
    return None


def _pkg_matches_target(req_pkg: dict | None, target_pkg: dict) -> bool:
    if not isinstance(req_pkg, dict):
        return False
    try:
        rw = float(req_pkg.get("weight"))
        rl = float(req_pkg.get("length"))
        rwi = float(req_pkg.get("width"))
        rh = float(req_pkg.get("height"))
    except (TypeError, ValueError):
        return False
    wt_unit = str(req_pkg.get("weightUnit") or "POUNDS").upper()
    if wt_unit == "OUNCES":
        rw /= 16.0
    elif wt_unit == "GRAMS":
        rw /= 453.592
    elif wt_unit == "KILOGRAMS":
        rw *= 2.20462
    dim_unit = str(req_pkg.get("dimensionUnit") or "INCHES").upper()
    if dim_unit in ("CENTIMETERS", "CM"):
        rl /= 2.54
        rwi /= 2.54
        rh /= 2.54
    elif dim_unit in ("MILLIMETERS", "MM"):
        rl /= 25.4
        rwi /= 25.4
        rh /= 25.4
    return (
        abs(rw - float(target_pkg["weight_lb"])) <= 0.01
        and abs(rl - float(target_pkg["l"])) <= 0.5
        and abs(rwi - float(target_pkg["w"])) <= 0.5
        and abs(rh - float(target_pkg["h"])) <= 0.5
    )


def buy_via_admin(job: dict) -> dict:
    t_start = time.time()
    timing_ms: dict[str, int] = {}

    order_number = job["orderNumber"]
    oid = job["shopifyOrderId"]
    carrier = job.get("carrier") or ""
    service = job.get("service") or ""
    carrier_code = job.get("carrierCode") or ""
    service_code = job.get("serviceCode") or ""
    expected_price = job.get("expectedPrice")
    pkg = job["pkg"]
    ship_date = job.get("shipDate")
    dry_run = bool(job.get("dryRun"))

    latest_rates: list[dict] = []
    latest_rates_pkg: list[dict | None] = [None]
    rate_seq = [0]
    doc_urls: list[str] = []
    post_buy_label_gids: list[str] = []
    csrf_seen: list[str] = []
    buy_clicked = [False]
    purchase_refusal_errors: list[str] = []

    with sync_playwright() as p:
        ctx = launch_ctx(p)
        t_launch = time.time()
        timing_ms["launch"] = int((t_launch - t_start) * 1000)
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()

        def on_req(req):
            h = req.headers
            if h.get("x-csrf-token"):
                csrf_seen.append(h["x-csrf-token"])
            if is_doc_create_op_url(req.url):
                save_doc_create_url(req.url)

        def on_res(res):
            u = res.url
            if "FetchShippingRates" in u and "/api/operations/" in u:
                try:
                    j = res.json()
                    groups = (j.get("data") or {}).get("shippingRates") or []
                    if groups:
                        req_vars = _parse_fetch_rates_vars(res.request)
                        req_pkg = (
                            (((req_vars or {}).get("shippingLabels") or [{}])[0].get("shipment") or {}).get("package")
                            if isinstance(req_vars, dict)
                            else None
                        )
                        latest_rates.clear()
                        latest_rates.extend(groups[0].get("shippingRates") or [])
                        latest_rates_pkg[0] = req_pkg
                        rate_seq[0] += 1
                except Exception:
                    pass
                return
            if is_doc_create_op_url(u):
                save_doc_create_url(u)
                try:
                    j = res.json()
                    pdf_u = ((j.get("data") or {}).get("shippingLabelsDocumentCreate") or {}).get("url")
                    if pdf_u:
                        doc_urls.append(pdf_u)
                except Exception:
                    pass
                return
            if buy_clicked[0] and "admin.shopify.com/api/operations/" in u:
                ct = (res.headers.get("content-type") or "").lower()
                if "json" in ct:
                    try:
                        txt = res.text()
                        for gid in re.findall(r"gid://shopify/ShippingLabel/\d+", txt):
                            if gid not in post_buy_label_gids:
                                post_buy_label_gids.append(gid)
                        # Detect synchronous refusal from Shopify's label purchase mutation so we
                        # return 422 PURCHASE_REFUSED instead of locking the order in OUTCOME_UNKNOWN.
                        if any(k in u for k in ("PurchaseShippingLabel", "BuyShippingLabel", "ShippingLabelPurchase")):
                            j = json.loads(txt)
                            data_obj = j.get("data") or {}
                            for val in data_obj.values():
                                if isinstance(val, dict):
                                    uerrs = val.get("userErrors") or []
                                    labels_out = val.get("shippingLabels") or val.get("purchasedShippingLabels") or []
                                    if uerrs and not labels_out:
                                        for ue in uerrs:
                                            msg = str(ue.get("message") or ue).strip()
                                            if msg and msg not in purchase_refusal_errors:
                                                purchase_refusal_errors.append(msg)
                    except Exception:
                        pass
            elif ".pdf" in u.lower() and "storage.googleapis.com" in u.lower():
                if u not in doc_urls:
                    doc_urls.append(u)

        def attach(target_pg):
            target_pg.on("request", on_req)
            target_pg.on("response", on_res)

        ctx.on("page", attach)
        attach(pg)

        pg.goto(f"https://admin.shopify.com/store/{STORE}/orders/{oid}", wait_until="domcontentloaded", timeout=45000)

        create_btn = pg.locator("main").get_by_text("Create shipping label", exact=False).first
        try:
            create_btn.wait_for(state="visible", timeout=25000)
        except Exception as e:
            in_admin = "admin.shopify.com/store" in pg.url
            ctx.close()
            if not in_admin:
                return {
                    "_httpStatus": 422,
                    "ok": False,
                    "bought": False,
                    "code": "SESSION_EXPIRED",
                    "error": "Shopify admin session expired — refresh session before buying.",
                }
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "UI_ERROR",
                "error": f"Could not open Create shipping label page: {e}",
            }

        t_order = time.time()
        timing_ms["orderPage"] = int((t_order - t_launch) * 1000)

        try:
            create_btn.click(timeout=15000)
        except Exception as e:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "UI_ERROR",
                "error": f"Could not click Create shipping label: {e}",
            }

        # Wait for the label form ("Select a package" button) to become visible (~2s),
        # instead of blocking up to 25s for an initial FetchShippingRates that never fires
        # on orders with no default package selected yet.
        try:
            pg.locator('button[aria-label="Select a package"]').first.wait_for(
                state="visible", timeout=15000
            )
        except Exception:
            pass
        # Allow any in-flight initial FetchShippingRates up to 2.0s to land before editing.
        # IMPORTANT: use pg.wait_for_timeout() (NOT time.sleep) so sync_playwright pumps on_res!
        init_deadline = time.time() + 2.0
        while time.time() < init_deadline and rate_seq[0] == 0:
            pg.wait_for_timeout(150)
        t_rates = time.time()
        timing_ms["labelForm"] = int((t_rates - t_order) * 1000)

        seq_before = rate_seq[0]
        pkg_info = set_custom_package_and_weight(pg, pkg)
        date_applied, date_changed = set_shipping_date(pg, ship_date)
        needs_requote = (
            bool(pkg_info.get("changed"))
            or date_changed
            or rate_seq[0] == 0
            or not _pkg_matches_target(latest_rates_pkg[0], pkg)
        )

        # Wait for Shopify to return rates for the EXACT target box + weight (pumping Playwright events).
        if needs_requote:
            rq_deadline = time.time() + 14.0
            while time.time() < rq_deadline:
                if rate_seq[0] > seq_before and _pkg_matches_target(latest_rates_pkg[0], pkg):
                    break
                pg.wait_for_timeout(150)
            if rate_seq[0] > seq_before:
                pg.wait_for_timeout(350)
        t_requote = time.time()
        timing_ms["requote"] = int((t_requote - t_rates) * 1000)

        # Revalidate that the final live rates actually correspond to our target box & weight
        # (prevents buying a rate quoted for a stale/wrong package after timeout or late overwrite).
        if not _pkg_matches_target(latest_rates_pkg[0], pkg):
            ctx.close()
            got = latest_rates_pkg[0] or {}
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "PACKAGE_MISMATCH",
                "timingMs": timing_ms,
                "error": (
                    f"Shopify live rates were quoted for {got.get('length')}×{got.get('width')}×{got.get('height')} "
                    f"/ {got.get('weight')} {got.get('weightUnit') or 'lb'} instead of "
                    f"{pkg['l']}×{pkg['w']}×{pkg['h']} / {pkg['weight_lb']} lb — label NOT bought."
                ),
            }

        matched = match_rate_in_list(latest_rates, carrier_code, service_code, carrier, service)
        if not matched:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "RATE_NOT_FOUND",
                "error": f"Chosen rate '{carrier} {service}' not found among {len(latest_rates)} live Shopify rates.",
            }

        live_price = float(((matched.get("charge") or {}).get("total") or {}).get("amount") or 0)
        matched_carrier = matched.get("carrierName") or carrier
        matched_service = matched.get("serviceName") or service

        if expected_price is not None and live_price > float(expected_price) + max(1.0, float(expected_price) * 0.05):
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "PRICE_CHANGED",
                "error": f"Live Shopify price for {matched_carrier} {matched_service} is ${live_price:.2f}, above expected ${float(expected_price):.2f} — label NOT bought.",
            }

        # Select the matching rate in the Shopify UI and wait briefly for summary total to reflect price
        selected_ui = False
        try:
            rate_loc = pg.locator("main").get_by_text(matched_service, exact=False).first
            if rate_loc.count() > 0:
                rate_loc.scroll_into_view_if_needed(timeout=5000)
                rate_loc.click(timeout=10000)
                selected_ui = True
        except Exception:
            selected_ui = False

        if not selected_ui:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "RATE_NOT_CLICKABLE",
                "error": f"Could not select '{matched_service}' in Shopify label UI — label NOT bought.",
            }

        price_str = f"${live_price:.2f}"
        summary_txt = ""
        price_confirmed_in_summary = False
        sum_deadline = time.time() + 4.0
        while time.time() < sum_deadline:
            try:
                summary_txt = pg.locator("main").inner_text(timeout=3000)[:500].replace("\n", " | ")
                if price_str in summary_txt:
                    price_confirmed_in_summary = True
                    break
            except Exception:
                pass
            pg.wait_for_timeout(150)

        t_select = time.time()
        timing_ms["select"] = int((t_select - t_requote) * 1000)

        if dry_run:
            timing_ms["total"] = int((time.time() - t_start) * 1000)
            ctx.close()
            return {
                "_httpStatus": 200,
                "ok": True,
                "dryRun": True,
                "bought": False,
                "matchedCarrier": matched_carrier,
                "matchedService": matched_service,
                "matchedPrice": live_price,
                "priceConfirmedInSummary": price_confirmed_in_summary,
                "pkgInfo": pkg_info,
                "ratesPkg": latest_rates_pkg[0],
                "dateApplied": date_applied,
                "needsRequote": needs_requote,
                "liveRatesCount": len(latest_rates),
                "timingMs": timing_ms,
                "summaryPreview": summary_txt[:220],
            }

        if not price_confirmed_in_summary:
            # Check if Shopify refused to price an international label because Total weight < customs items weight.
            customs_warn = ""
            try:
                full_txt = pg.locator("main").inner_text(timeout=2000)
                if "update item weight on the customs declaration" in full_txt.lower():
                    m_reset = re.search(r"Reset to\s+([0-9.]+\s*(?:lb|oz|kg|g))", full_txt, re.I)
                    min_hint = f" (Shopify default: {m_reset.group(1)})" if m_reset else ""
                    customs_warn = (
                        f"Total weight ({pkg['weight_lb']} lb) is below Shopify's customs items weight{min_hint} — "
                        "increase package weight to at least the customs total or update item weights in Shopify."
                    )
            except Exception:
                pass
            ctx.close()
            if customs_warn:
                return {
                    "_httpStatus": 422,
                    "ok": False,
                    "bought": False,
                    "code": "CUSTOMS_WEIGHT_MISMATCH",
                    "error": customs_warn,
                }
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "SUMMARY_MISMATCH",
                "error": f"Shopify summary did not reflect {price_str} after selecting {matched_service} — label NOT bought.",
            }

        # SINGLE-SHOT PURCHASE CLICK — NEVER RETRY AFTER THIS LINE.
        buy_btn = pg.locator("main").get_by_text("Buy shipping label", exact=False).first
        if buy_btn.count() == 0:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "BUY_BUTTON_MISSING",
                "error": "Buy shipping label button not found — label NOT bought.",
            }
        try:
            is_btn_disabled = buy_btn.is_disabled() or (buy_btn.get_attribute("aria-disabled") == "true")
        except Exception:
            is_btn_disabled = False
        if is_btn_disabled:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "BUY_BUTTON_DISABLED",
                "error": "Buy shipping label button is disabled in Shopify (check customs/address) — label NOT bought.",
            }
        buy_clicked[0] = True
        buy_btn.click(timeout=15000)

        # Wait up to 45s for fulfillment tracking to appear via official Shopify Admin API
        # (pumping Playwright events with wait_for_timeout so purchase errors/label GIDs arrive live).
        tracking = None
        tracking_url = None
        poll_deadline = time.time() + 45.0
        pg.wait_for_timeout(800)
        while time.time() < poll_deadline:
            try:
                d = shopify_gql(
                    'query($q: String!) { orders(first: 1, query: $q) { nodes { displayFulfillmentStatus fulfillments(first: 10) { trackingInfo { number url company } } } } }',
                    {"q": f"name:#{order_number}"},
                )
                nodes = (d.get("orders") or {}).get("nodes") or []
                fulfillment_status = ""
                if nodes:
                    fulfillment_status = str(nodes[0].get("displayFulfillmentStatus") or "").upper()
                    for f in nodes[0].get("fulfillments") or []:
                        for ti in f.get("trackingInfo") or []:
                            if ti.get("number"):
                                tracking = ti["number"]
                                tracking_url = ti.get("url")
                                break
                if tracking:
                    break
                # Only treat a purchase mutation userErrors response as a clean refusal when
                # NO ShippingLabel GID was seen anywhere AND Shopify confirms UNFULFILLED with 0 tracking.
                if (
                    purchase_refusal_errors
                    and not post_buy_label_gids
                    and fulfillment_status == "UNFULFILLED"
                ):
                    ctx.close()
                    return {
                        "_httpStatus": 422,
                        "ok": False,
                        "bought": False,
                        "code": "PURCHASE_REFUSED",
                        "timingMs": timing_ms,
                        "error": f"Shopify refused label purchase: {'; '.join(purchase_refusal_errors)}",
                    }
            except Exception:
                pass
            pg.wait_for_timeout(700)

        t_track = time.time()
        timing_ms["buyAndTrack"] = int((t_track - t_select) * 1000)

        # Retrieve the real 4x6 thermal %PDF- bytes via ShippingLabelsDocumentCreate
        pdf_b64 = None
        label_url = None
        if tracking:
            pdf_b64, label_url = retrieve_pdf_after_purchase(
                ctx, pg, oid, doc_urls, post_buy_label_gids, csrf_seen
            )

        t_pdf = time.time()
        timing_ms["pdf"] = int((t_pdf - t_track) * 1000)
        timing_ms["total"] = int((t_pdf - t_start) * 1000)
        ctx.close()

        if not tracking:
            return {
                "_httpStatus": 502,
                "ok": False,
                "bought": "unknown",
                "code": "OUTCOME_UNKNOWN",
                "timingMs": timing_ms,
                "error": "Buy button clicked but tracking did not appear within 45s — check Shopify before retrying.",
            }

        return {
            "_httpStatus": 200,
            "ok": True,
            "bought": True,
            "tracking": tracking,
            "trackingUrl": tracking_url,
            "carrier": matched_carrier,
            "service": matched_service,
            "price": live_price,
            "pdfBase64": pdf_b64,
            "labelUrl": label_url,
            "timingMs": timing_ms,
        }


def fetch_existing_pdf(order_number: str, include_b64: bool = False) -> dict:
    """Read-only helper to fetch real %PDF- bytes on an already-bought order."""
    t0 = time.time()
    order = find_order_by_number(order_number)
    if not order:
        return {"ok": False, "error": f"Order #{order_number} not found"}
    oid = str(order["legacyResourceId"])
    tracking = next(
        (
            ti["number"]
            for f in (order.get("fulfillments") or [])
            for ti in (f.get("trackingInfo") or [])
            if ti.get("number")
        ),
        None,
    )
    doc_urls: list[str] = []
    csrf_seen: list[str] = []
    with sync_playwright() as p:
        ctx = launch_ctx(p)
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()

        def on_req(req):
            if req.headers.get("x-csrf-token"):
                csrf_seen.append(req.headers["x-csrf-token"])
            if is_doc_create_op_url(req.url):
                save_doc_create_url(req.url)

        def on_res(res):
            if is_doc_create_op_url(res.url):
                save_doc_create_url(res.url)
                try:
                    j = res.json()
                    pdf_u = ((j.get("data") or {}).get("shippingLabelsDocumentCreate") or {}).get("url")
                    if pdf_u:
                        doc_urls.append(pdf_u)
                except Exception:
                    pass

        ctx.on("page", lambda np: (np.on("request", on_req), np.on("response", on_res)))
        pg.on("request", on_req)
        pg.on("response", on_res)

        pdf_b64, label_url = retrieve_pdf_after_purchase(ctx, pg, oid, doc_urls, [], csrf_seen)
        ctx.close()

    raw_len = len(base64.b64decode(pdf_b64)) if pdf_b64 else 0
    out: dict = {
        "ok": bool(pdf_b64),
        "orderNumber": f"#{str(order_number).lstrip('#')}",
        "shopifyOrderId": oid,
        "tracking": tracking,
        "hasPdf": bool(pdf_b64),
        "pdfBytes": raw_len,
        "hasLabelUrl": bool(label_url),
        "elapsedMs": int((time.time() - t0) * 1000),
    }
    if include_b64:
        out["pdfBase64"] = pdf_b64
        out["pdf_base64"] = pdf_b64
        out["labelUrl"] = label_url
        out["label_url"] = label_url
    return out


def resolve_draft_label_id(shopify_order_id: str) -> dict:
    """Read-only helper: open an order's Create shipping label page and capture
    its real draft ShippingLabel GID from the initial FetchShippingRates request.
    Required for DDP international orders so pure-HTTP /quote returns the exact
    DDP-only rates Shopify permits on that order."""
    oid = re.sub(r"[^0-9]", "", str(shopify_order_id or ""))
    if not oid:
        return {"ok": False, "error": "shopifyOrderId is required"}
    t0 = time.time()
    seen_id: list[str] = []
    with sync_playwright() as p:
        ctx = launch_ctx(p)
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()

        def on_req(req):
            if "FetchShippingRates" in req.url and "/api/operations/" in req.url and not seen_id:
                v = _parse_fetch_rates_vars(req)
                if isinstance(v, dict):
                    lbls = v.get("shippingLabels") or []
                    if lbls and isinstance(lbls[0], dict) and lbls[0].get("id"):
                        seen_id.append(str(lbls[0]["id"]))

        pg.on("request", on_req)
        pg.goto(f"https://admin.shopify.com/store/{STORE}/orders/{oid}", wait_until="domcontentloaded", timeout=45000)
        try:
            btn = pg.locator("main").get_by_text("Create shipping label", exact=False).first
            btn.wait_for(state="visible", timeout=20000)
            btn.click(timeout=15000)
            deadline = time.time() + 15.0
            while time.time() < deadline and not seen_id:
                pg.wait_for_timeout(150)
        except Exception as e:
            ctx.close()
            return {"ok": False, "shopifyOrderId": oid, "error": str(e)}
        ctx.close()
    if not seen_id:
        return {"ok": False, "shopifyOrderId": oid, "error": "No draft ShippingLabel GID captured"}
    return {
        "ok": True,
        "shopifyOrderId": oid,
        "shippingLabelId": seen_id[0],
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def main() -> None:
    if "--refresh-session" in sys.argv:
        ok = refresh_session()
        print("REFRESH_OK" if ok else "REFRESH_FAILED", flush=True)
        sys.exit(0 if ok else 1)
    if "--buy-json" in sys.argv:
        job = json.loads(sys.stdin.read())
        res = buy_via_admin(job)
        print(json.dumps(res, ensure_ascii=False), flush=True)
        sys.exit(0 if res.get("ok") else 1)
    if "--fetch-pdf" in sys.argv:
        idx = sys.argv.index("--fetch-pdf")
        if idx + 1 >= len(sys.argv):
            print("Missing order number for --fetch-pdf", file=sys.stderr)
            sys.exit(2)
        include_b64 = "--include-b64" in sys.argv
        res = fetch_existing_pdf(sys.argv[idx + 1], include_b64=include_b64)
        print(json.dumps(res, ensure_ascii=False), flush=True)
        sys.exit(0 if res.get("ok") else 1)
    if "--resolve-label-id" in sys.argv:
        idx = sys.argv.index("--resolve-label-id")
        if idx + 1 >= len(sys.argv):
            print("Missing shopifyOrderId for --resolve-label-id", file=sys.stderr)
            sys.exit(2)
        res = resolve_draft_label_id(sys.argv[idx + 1])
        print(json.dumps(res, ensure_ascii=False), flush=True)
        sys.exit(0 if res.get("ok") else 1)
    print(
        "Usage: nan_admin_buy.py --refresh-session | --buy-json | --fetch-pdf <orderNumber> [--include-b64] | --resolve-label-id <shopifyOrderId>",
        file=sys.stderr,
    )
    sys.exit(2)


if __name__ == "__main__":
    main()
