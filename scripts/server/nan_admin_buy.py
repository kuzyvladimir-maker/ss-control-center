#!/usr/bin/env python3
"""Playwright helper for NAN Health Shopify Admin:
  --refresh-session : opens an open NAN order's "Create shipping label" page to
                      capture fresh cookies, x-csrf-token, AND the current
                      FetchShippingRates persisted-query URL hash + template.
  --buy-json        : reads a single JSON job from stdin and runs a single-shot
                      Shopify Admin label purchase (for FedEx & International
                      orders not supported by Shopify's shippingLabelPurchase
                      GraphQL mutation). Supports dryRun: true ($0 verification).
"""
from __future__ import annotations

import base64
import datetime
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from playwright.sync_api import sync_playwright

WS = "/root/.openclaw/workspace"
STORE = "1bndby-p8"
PROFILE = "/root/.openclaw/browser-profiles/nan-macbook"
SESSION_PATH = f"{WS}/.secrets/nan_shopify_session.json"
APP_ENV_PATH = f"{WS}/.secrets/shopify_nanhealth_app.env"
PROXY_URL = "socks5://127.0.0.1:1082"
API_VERSION = "2026-10"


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
        return e["NANHEALTH_SHOP"], json.load(r)["access_token"]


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


def launch_ctx(p):
    return p.chromium.launch_persistent_context(
        PROFILE,
        executable_path="/usr/bin/google-chrome",
        headless=False,
        proxy={"server": PROXY_URL},
        viewport={"width": 1440, "height": 1000},
        args=["--disable-blink-features=AutomationControlled"],
    )


def save_session_atomic(payload: dict) -> None:
    tmp = f"{SESSION_PATH}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.chmod(tmp, 0o600)
    os.replace(tmp, SESSION_PATH)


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
        for _ in range(12):
            time.sleep(2)
            if "admin.shopify.com/store" in pg.url and "moment" not in pg.title().lower():
                break
        if oid and "admin.shopify.com/store" in pg.url:
            btn = pg.locator("main").get_by_text("Create shipping label", exact=False).first
            try:
                btn.wait_for(state="visible", timeout=20000)
                btn.click(timeout=15000)
                for _ in range(25):
                    time.sleep(1)
                    if captured:
                        break
            except Exception as e:
                print(f"[refresh] label page open warn: {e}", file=sys.stderr)
        cookies = ctx.cookies()
        in_admin = "admin.shopify.com/store" in pg.url
        ctx.close()

    csrf = captured.get("csrf") or (csrf_seen[-1] if csrf_seen else "")
    if not in_admin or not csrf:
        return False

    prev = {}
    if os.path.exists(SESSION_PATH):
        try:
            prev = json.load(open(SESSION_PATH, "r", encoding="utf-8"))
        except Exception:
            prev = {}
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
    """Apply box LxWxH (in) and total weight (lb) on Shopify's label page."""
    l_in = float(pkg["l"])
    w_in = float(pkg["w"])
    h_in = float(pkg["h"])
    wt_lb = float(pkg["weight_lb"])
    info = {"pkgMethod": "unchanged", "weightApplied": False}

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
            time.sleep(1.5)
            # First check if a saved package in the popover matches L x W x H
            matched_saved = pg.evaluate(
                """([l, w, h]) => {
                    const pat = new RegExp(`\\\\b${l}\\\\s*[x×]\\\\s*${w}\\\\s*[x×]\\\\s*${h}\\\\b`, 'i');
                    function findAndClick(root) {
                        for (const el of root.querySelectorAll('button, [role=option], [role=menuitem], li')) {
                            const t = (el.innerText || '').trim();
                            if (pat.test(t) && el.offsetParent !== null) {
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
            else:
                # Click "Add package" inside the open popover (piercing Shadow DOM)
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
                    time.sleep(1.5)
                    # Fill Length, Width, Height, Package weight (0.1 lb), Name inside modal
                    pkg_name = f"CC-{int(round(l_in))}x{int(round(w_in))}x{int(round(h_in))}"
                    filled = pg.evaluate(
                        """([l, w, h, name]) => {
                            const setVal = (el, val) => {
                                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                                setter.call(el, String(val));
                                el.dispatchEvent(new Event('input', { bubbles: true }));
                                el.dispatchEvent(new Event('change', { bubbles: true }));
                            };
                            const hits = {};
                            function walk(root) {
                                for (const el of root.querySelectorAll('input')) {
                                    const label = (
                                        (el.id && root.querySelector(`label[for="${el.id}"]`)?.textContent) ||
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
                        [l_in, w_in, h_in, pkg_name],
                    )
                    if filled.get("l") and filled.get("w") and filled.get("h"):
                        time.sleep(0.5)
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
                        time.sleep(1.5)
                        info["pkgMethod"] = f"created:{pkg_name}"

    # 2. Set Total weight (with package) in pounds.
    #    Find the weight input NOT having "LineItem" in its id (the total weight field).
    wt_set = pg.evaluate(
        """(wt) => {
            const setVal = (el, val) => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                setter.call(el, String(val));
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new Event('blur', { bubbles: true }));
            };
            let target = null;
            function walk(root) {
                for (const el of root.querySelectorAll('input[type="number"]')) {
                    const id = el.id || '';
                    if (id.includes('LineItem') || id.startsWith('P0-')) continue;
                    if (el.offsetParent === null) continue;
                    // Total weight input typically has decimal value like 1.2625
                    target = el;
                }
                for (const el of root.querySelectorAll('*')) {
                    if (el.shadowRoot) walk(el.shadowRoot);
                }
            }
            walk(document.body);
            if (!target) return false;
            setVal(target, wt);
            return true;
        }""",
        round(wt_lb, 3),
    )
    info["weightApplied"] = bool(wt_set)
    return info


def set_shipping_date(pg, ship_date: str | None) -> str | None:
    if not ship_date or not re.match(r"^\d{4}-\d{2}-\d{2}$", ship_date):
        return None
    dt = datetime.date.fromisoformat(ship_date)
    # Shopify <select name="Shipping date"> option values look like "Mon Nov 30 2026 ..."
    # and labels look like "Today", "Mon, Nov 30", "Tue, Dec 1".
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
                            sel.value = opt.value;
                            sel.dispatchEvent(new Event('change', { bubbles: true }));
                            return opt.textContent || opt.value;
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
    return chosen


def buy_via_admin(job: dict) -> dict:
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
    rate_seq = [0]
    pdf_urls: list[str] = []

    with sync_playwright() as p:
        ctx = launch_ctx(p)
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()

        def on_res(res):
            u = res.url
            if "FetchShippingRates" in u:
                try:
                    j = res.json()
                    groups = (j.get("data") or {}).get("shippingRates") or []
                    if groups:
                        latest_rates.clear()
                        latest_rates.extend(groups[0].get("shippingRates") or [])
                        rate_seq[0] += 1
                except Exception:
                    pass
            elif ".pdf" in u.lower() or "shipping_labels" in u.lower() and "pdf" in (res.headers.get("content-type") or "").lower():
                pdf_urls.append(u)

        pg.on("response", on_res)
        pg.goto(f"https://admin.shopify.com/store/{STORE}/orders/{oid}", wait_until="domcontentloaded", timeout=45000)
        for _ in range(12):
            time.sleep(1.5)
            if "admin.shopify.com/store" in pg.url and "moment" not in pg.title().lower():
                break
        if "admin.shopify.com/store" not in pg.url:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "SESSION_EXPIRED",
                "error": "Shopify admin session expired — refresh session before buying.",
            }

        create_btn = pg.locator("main").get_by_text("Create shipping label", exact=False).first
        try:
            create_btn.wait_for(state="visible", timeout=20000)
            create_btn.click(timeout=15000)
        except Exception as e:
            ctx.close()
            return {
                "_httpStatus": 422,
                "ok": False,
                "bought": False,
                "code": "UI_ERROR",
                "error": f"Could not open Create shipping label page: {e}",
            }

        # Wait for initial rates
        for _ in range(25):
            time.sleep(1)
            if rate_seq[0] > 0:
                break

        seq_before = rate_seq[0]
        pkg_info = set_custom_package_and_weight(pg, pkg)
        date_applied = set_shipping_date(pg, ship_date)
        # Wait briefly for Shopify to re-fetch rates after weight/box/date change
        for _ in range(12):
            time.sleep(1)
            if rate_seq[0] > seq_before:
                time.sleep(1.5)
                break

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

        # Select the matching rate in the Shopify UI
        selected_ui = False
        try:
            rate_loc = pg.locator("main").get_by_text(matched_service, exact=False).first
            if rate_loc.count() > 0:
                rate_loc.scroll_into_view_if_needed(timeout=5000)
                rate_loc.click(timeout=10000)
                time.sleep(1.5)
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

        summary_txt = pg.locator("main").inner_text(timeout=5000)[:400].replace("\n", " | ")
        price_str = f"${live_price:.2f}"
        price_confirmed_in_summary = price_str in summary_txt

        if dry_run:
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
                "dateApplied": date_applied,
                "liveRatesCount": len(latest_rates),
                "summaryPreview": summary_txt[:220],
            }

        if not price_confirmed_in_summary:
            ctx.close()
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
        buy_btn.click(timeout=15000)

        # Wait up to 45s for fulfillment tracking to appear via official Shopify Admin API.
        tracking = None
        tracking_url = None
        for _ in range(18):
            time.sleep(2.5)
            d = shopify_gql(
                'query($q: String!) { orders(first: 1, query: $q) { nodes { fulfillments(first: 10) { trackingInfo { number url company } } } } }',
                {"q": f"name:#{order_number}"},
            )
            nodes = (d.get("orders") or {}).get("nodes") or []
            if nodes:
                for f in nodes[0].get("fulfillments") or []:
                    for ti in f.get("trackingInfo") or []:
                        if ti.get("number"):
                            tracking = ti["number"]
                            tracking_url = ti.get("url")
                            break
            if tracking:
                break

        # Best-effort PDF download from captured URL or Print link inside authenticated session
        pdf_b64 = None
        label_url = pdf_urls[-1] if pdf_urls else None
        if not label_url:
            try:
                href = pg.evaluate(
                    """() => {
                        for (const a of document.querySelectorAll('a[href]')) {
                            if (/label|pdf|print/i.test(a.href) || /print.*label/i.test(a.innerText || '')) {
                                return a.href;
                            }
                        }
                        return null;
                    }"""
                )
                if href:
                    label_url = href
            except Exception:
                pass
        if label_url:
            try:
                resp = ctx.request.get(label_url, timeout=25000)
                if resp.ok:
                    raw = resp.body()
                    if raw[:5] == b"%PDF-":
                        pdf_b64 = base64.b64encode(raw).decode("ascii")
            except Exception:
                pass

        ctx.close()

        if not tracking:
            return {
                "_httpStatus": 502,
                "ok": False,
                "bought": "unknown",
                "code": "OUTCOME_UNKNOWN",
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
    print("Usage: nan_admin_buy.py --refresh-session | --buy-json", file=sys.stderr)
    sys.exit(2)


if __name__ == "__main__":
    main()
