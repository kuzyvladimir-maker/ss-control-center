#!/usr/bin/env python3
"""
Sync Veeqo Amazon products' title & main image to match live buyer-facing Amazon.com.

Veeqo's Amazon integration does not pull updated titles or main images after
initial product import, so Veeqo inventory and new orders can display stale
infographics or old titles that no longer match https://www.amazon.com/dp/{ASIN}.

Safety invariants:
  - Strictly Amazon-only products: requires positive Amazon channel evidence
    and ZERO non-Amazon channels linked on the Veeqo product (protects even
    explicit `--product-ids` runs).
  - Never overwrites multi-ASIN or multi-sellable ambiguous masters: if a
    product has >1 sellable, every sellable must resolve to the same single ASIN.
  - Non-destructive image updates: appends a new Amazon MAIN image at
    display_position 0 and shifts existing images to 1..N (never discards prior
    gallery photos), and requires a verified <= 1 MB image size.
  - One PUT, zero blind PUT retries: only idempotent GET calls retry; on an
    ambiguous PUT error, reads current state via GET instead of retrying.
  - Verified readback: confirms persisted title, main_image_src, and gallery
    min-position via GET after every PUT; fails on mismatch.
  - Allowlisted error metadata only (operation, status_code, request_id) —
    never logs or emits raw upstream response bodies, secrets, or PII.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import email.utils
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

VEEQO_BASE = "https://api.veeqo.com"
SPAPI_BASE = "https://sellingpartnerapi-na.amazon.com"
LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token"
MARKETPLACE_US = "ATVPDKIKX0DER"
VEEQO_MAX_IMAGE_BYTES = 1_000_000  # Veeqo UI limit: Maximum file size 1 MB
MAX_ORDER_PAGES = 50
MAX_CATALOG_PAGES_PER_BATCH = 5

ASIN_RE = re.compile(r"^[A-Z0-9]{10}$")
AMAZON_PATH_ASIN_RE = re.compile(
    r"/(?:dp|gp/product)/(B0[A-Z0-9]{8}|[A-Z0-9]{10})(?:[/?#]|$)",
    re.IGNORECASE,
)
VEEQO_THUMB_B64_RE = re.compile(r"/rs:[^/]+/(.+)$")
CONTENT_RANGE_TOTAL_RE = re.compile(r"/(\d+)$")
NON_AMAZON_TYPE_RE = re.compile(
    r"walmart|shopify|ebay|tiktok|etsy|manual|still[\s_-]*frozen|nan[\s_-]*health",
    re.IGNORECASE,
)

STORE_ENV_PREFIXES: Tuple[Tuple[str, str], ...] = (
    ("salutem", "AMZ_SALUTEM"),
    ("amz", "AMZ_AMZCOMMERCE"),
    ("commerce", "AMZ_AMZCOMMERCE"),
    ("retailer", "AMZ_RETAILERDIST"),
    ("distributor", "AMZ_RETAILERDIST"),
    ("personal", "AMZ_VLADIMIRPERSONAL"),
    ("vladimir", "AMZ_VLADIMIRPERSONAL"),
)
CATALOG_TOKEN_FALLBACK_ORDER: Tuple[str, ...] = (
    "AMZ_SALUTEM",
    "AMZ_AMZCOMMERCE",
    "AMZ_RETAILERDIST",
    "AMZ_VLADIMIRPERSONAL",
)


class SanitizedApiError(RuntimeError):
    """Error carrying only allowlisted metadata (never raw upstream response bodies)."""

    def __init__(
        self,
        service: str,
        operation: str,
        status_code: Optional[int] = None,
        request_id: Optional[str] = None,
        code: str = "upstream_error",
    ):
        self.service = service
        self.operation = operation
        self.status_code = status_code
        self.request_id = request_id
        self.code = code
        parts = [f"{service} {operation} failed ({code})"]
        if status_code is not None:
            parts.append(f"status={status_code}")
        if request_id:
            parts.append(f"request_id={request_id}")
        super().__init__(" ".join(parts))

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "service": self.service,
            "operation": self.operation,
            "code": self.code,
        }
        if self.status_code is not None:
            out["status_code"] = self.status_code
        if self.request_id:
            out["request_id"] = self.request_id
        return out


def parse_retry_after(header_value: Optional[str], default: float = 2.0, cap: float = 15.0) -> float:
    """Parse numeric seconds or HTTP-date Retry-After header cleanly."""
    if not header_value:
        return min(default, cap)
    raw = str(header_value).strip()
    try:
        secs = float(raw)
        return max(0.0, min(secs, cap))
    except ValueError:
        pass
    try:
        parsed = email.utils.parsedate_to_datetime(raw)
        if parsed is not None:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=dt.timezone.utc)
            delta = (parsed - dt.datetime.now(dt.timezone.utc)).total_seconds()
            return max(0.0, min(delta, cap))
    except Exception:
        pass
    return min(default, cap)


def extract_request_id(headers: Any) -> Optional[str]:
    if not headers:
        return None
    for name in ("x-request-id", "x-amzn-requestid", "x-amzn-errortype", "x-correlation-id"):
        val = headers.get(name)
        if val and isinstance(val, str) and val.strip():
            return val.strip()[:80]
    return None


def load_env_file(path: str) -> Dict[str, str]:
    values: Dict[str, str] = {}
    if not path or not os.path.exists(path):
        return values
    with open(path, "r", encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k:
                values[k] = v
    return values


def normalize_asin(raw: Any) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    s = raw.strip().upper()
    return s if ASIN_RE.match(s) else None


def is_amazon_host_url(url: Any) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urllib.parse.urlparse(url.strip())
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    return host == "amazon.com" or host.endswith(".amazon.com")


def extract_asin_from_url(url: Any) -> Optional[str]:
    if not is_amazon_host_url(url):
        return None
    parsed = urllib.parse.urlparse(str(url).strip())
    m = AMAZON_PATH_ASIN_RE.search(parsed.path or "")
    return normalize_asin(m.group(1)) if m else None


def decode_veeqo_image_url(url: Any) -> Optional[str]:
    """Unwrap Veeqo's `thumbnails.veeqo.com/.../rs:fit:W:H/<base64>` proxy URL."""
    if not isinstance(url, str) or not url.strip():
        return None
    cleaned = url.strip()
    if "thumbnails.veeqo.com" in cleaned:
        m = VEEQO_THUMB_B64_RE.search(cleaned)
        if m:
            b64 = m.group(1).replace("/", "")
            b64 += "=" * (-len(b64) % 4)
            try:
                decoded = base64.urlsafe_b64decode(b64.encode("ascii")).decode(
                    "utf-8", errors="ignore"
                )
                if decoded.startswith("http"):
                    return decoded.strip()
            except Exception:
                pass
    return cleaned


def is_amazon_channel(channel: Optional[Dict[str, Any]]) -> bool:
    if not isinstance(channel, dict):
        return False
    type_code = str(channel.get("type_code") or "").strip().lower()
    if type_code:
        return "amazon" in type_code
    name = str(channel.get("name") or "").strip().lower()
    if NON_AMAZON_TYPE_RE.search(name):
        return False
    return "amazon" in name


def infer_spapi_prefix(channel_name: Optional[str]) -> Optional[str]:
    low = (channel_name or "").strip().lower()
    for needle, prefix in STORE_ENV_PREFIXES:
        if needle in low:
            return prefix
    return None


def _channel_link_status(channel_obj: Any, channel_type_code: Any = None, url: Any = None) -> str:
    """
    Classify a single linked channel entry on a Veeqo product/sellable.
    Every supplied (non-None) signal (`channel_type_code`, `channel_obj`, `url`)
    must be well-typed and positively agree on Amazon — any whitespace-only,
    non-string, conflicting, or unresolved signal fails closed as `non_amazon`.
    """
    saw_amazon = False
    if channel_type_code is not None:
        if not isinstance(channel_type_code, str) or not channel_type_code.strip():
            return "non_amazon"
        if "amazon" not in channel_type_code.strip().lower():
            return "non_amazon"
        saw_amazon = True
    if channel_obj is not None:
        if not isinstance(channel_obj, dict) or not is_amazon_channel(channel_obj):
            return "non_amazon"
        saw_amazon = True
    if url is not None:
        if not isinstance(url, str) or not url.strip() or not is_amazon_host_url(url):
            return "non_amazon"
        saw_amazon = True
    return "amazon" if saw_amazon else "non_amazon"


def validate_amazon_only_product(
    product: Dict[str, Any],
) -> Tuple[str, Optional[str], List[str]]:
    """
    Verify that a Veeqo product is strictly Amazon-only and maps cleanly to one
    unique ASIN across ALL its sellables before allowing a master PUT.

    Every linked entry in `active_channels`, `channel_products`, and
    `sellables[*].channel_sellables[*]` must be positively recognized as Amazon;
    any non-Amazon OR unresolved linked channel (e.g. TikTok `{channel: {id: ...}}`)
    causes fail-closed `skip_shared_non_amazon`.
    """
    has_amazon_evidence = False

    # 1. Inspect product-level active_channels (every entry must be Amazon)
    for ch in product.get("active_channels") or []:
        if not isinstance(ch, dict):
            return "skip_shared_non_amazon", None, []
        if not is_amazon_channel(ch):
            return "skip_shared_non_amazon", None, []
        has_amazon_evidence = True

    # 2. Inspect product-level channel_products (every entry must be Amazon)
    prod_asins: List[str] = []
    for cp in product.get("channel_products") or []:
        if not isinstance(cp, dict):
            return "skip_shared_non_amazon", None, []
        status = _channel_link_status(
            cp.get("channel"), cp.get("channel_type_code"), cp.get("url")
        )
        if status != "amazon":
            return "skip_shared_non_amazon", None, []
        has_amazon_evidence = True
        url = cp.get("url")
        if isinstance(url, str) and url.strip():
            if not is_amazon_host_url(url):
                return "skip_shared_non_amazon", None, []
            a = extract_asin_from_url(url)
            if a and a not in prod_asins:
                prod_asins.append(a)

    # 3. Inspect EVERY sellable and its channel_sellables
    sellables = [s for s in (product.get("sellables") or []) if isinstance(s, dict)]
    all_asins: List[str] = list(prod_asins)
    sellable_asin_sets: List[List[str]] = []

    for sl in sellables:
        sl_asins: List[str] = []
        for cs in sl.get("channel_sellables") or []:
            if not isinstance(cs, dict):
                return "skip_shared_non_amazon", None, []
            status = _channel_link_status(
                cs.get("channel"), cs.get("channel_type_code"), cs.get("url")
            )
            if status != "amazon":
                return "skip_shared_non_amazon", None, []
            has_amazon_evidence = True
            url = cs.get("url")
            if isinstance(url, str) and url.strip():
                if not is_amazon_host_url(url):
                    return "skip_shared_non_amazon", None, []
                a = extract_asin_from_url(url)
                if a:
                    if a not in sl_asins:
                        sl_asins.append(a)
                    if a not in all_asins:
                        all_asins.append(a)
        sellable_asin_sets.append(sl_asins)

    if not has_amazon_evidence:
        return "skip_no_amazon_evidence", None, []

    if len(all_asins) > 1:
        return "skip_multi_asin", None, all_asins

    if len(sellables) > 1:
        # Every single sellable must explicitly resolve to the same single ASIN.
        if len(all_asins) != 1:
            return "skip_multi_sellable_ambiguous", None, all_asins
        target = all_asins[0]
        for sl_asins in sellable_asin_sets:
            if sl_asins != [target]:
                return "skip_multi_sellable_ambiguous", None, all_asins
        return "ok", target, all_asins

    if len(all_asins) == 1:
        return "ok", all_asins[0], all_asins

    return "ok_needs_sku_lookup", None, []


def pick_best_main_images(
    images: Sequence[Dict[str, Any]],
) -> List[str]:
    """
    Order candidate `MAIN` image links from Catalog Items API by preference:
      1. Web-sized (400..1200px), closest to 600px (crisp and always < 1 MB)
      2. High-res (>1200px), smallest first
      3. Remaining MAIN images, largest first
    Strictly excludes PT01/PT02 infographic slots.
    """
    mains: List[Tuple[int, str]] = []
    seen = set()
    for im in images or []:
        if not isinstance(im, dict):
            continue
        variant = str(im.get("variant") or "").strip().upper()
        link = str(im.get("link") or "").strip()
        if variant != "MAIN" or not link or link in seen:
            continue
        seen.add(link)
        h = int(im.get("height") or 0)
        w = int(im.get("width") or 0)
        mains.append((max(h, w), link))

    if not mains:
        return []

    tier1 = sorted(
        [(dim, u) for dim, u in mains if 400 <= dim <= 1200],
        key=lambda x: abs(x[0] - 600),
    )
    tier2 = sorted(
        [(dim, u) for dim, u in mains if dim > 1200],
        key=lambda x: x[0],
    )
    tier3 = sorted(
        [(dim, u) for dim, u in mains if dim < 400],
        key=lambda x: -x[0],
    )
    return [u for _, u in (tier1 + tier2 + tier3)]


def _select_us_marketplace(
    entries: Sequence[Dict[str, Any]],
    marketplace_id: str,
) -> Dict[str, Any]:
    """Strictly require exact US marketplaceId (never accept foreign or untagged entries)."""
    for e in entries:
        if isinstance(e, dict) and e.get("marketplaceId") == marketplace_id:
            return e
    return {}


def parse_catalog_items_response(
    data: Dict[str, Any],
    marketplace_id: str = MARKETPLACE_US,
) -> Dict[str, Dict[str, Any]]:
    """Parse Catalog Items API `2022-04-01` batch page -> {asin: {title, main_candidates}}."""
    out: Dict[str, Dict[str, Any]] = {}
    for item in data.get("items") or []:
        if not isinstance(item, dict):
            continue
        asin = normalize_asin(item.get("asin"))
        if not asin:
            continue

        summary = _select_us_marketplace(item.get("summaries") or [], marketplace_id)
        raw_title = summary.get("itemName")
        title = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else None

        img_set = _select_us_marketplace(item.get("images") or [], marketplace_id)
        candidates = pick_best_main_images(img_set.get("images") or [])
        if title or candidates:
            out[asin] = {"title": title, "main_candidates": candidates}
    return out


def _parse_position(raw: Any) -> Optional[int]:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            return int(raw.strip())
        except ValueError:
            return None
    return None


def _normalize_gallery_images(
    product_images: Sequence[Dict[str, Any]],
) -> List[Tuple[int, Optional[int], Optional[str]]]:
    """
    Normalize Veeqo gallery entries into `(id, parsed_pos_or_None, decoded_url)`
    sorted with valid numeric positions first, and missing/nonnumeric positions
    placed LAST (never coerced to 0).
    """
    normalized: List[Tuple[int, Optional[int], Optional[str]]] = []
    for im in product_images or []:
        if not isinstance(im, dict) or im.get("id") is None:
            continue
        try:
            img_id = int(im["id"])
        except (TypeError, ValueError):
            continue
        pos = _parse_position(im.get("display_position"))
        url = decode_veeqo_image_url(
            im.get("picture_url_original") or im.get("src") or im.get("picture_url")
        )
        normalized.append((img_id, pos, url))

    normalized.sort(
        key=lambda row: (
            row[1] is None,
            row[1] if row[1] is not None else 0,
            row[0],
        )
    )
    return normalized


def is_product_synced(
    product: Dict[str, Any],
    product_images: Sequence[Dict[str, Any]],
    *,
    target_title: Optional[str],
    target_image_url: Optional[str],
) -> Tuple[bool, bool]:
    """Check `(title_ok, image_ok)` against persisted Veeqo product + gallery state."""
    current_title = str(product.get("title") or "").strip()
    title_ok = (target_title is None) or (current_title == target_title.strip())

    if target_image_url is None:
        return title_ok, True

    current_main = decode_veeqo_image_url(product.get("main_image_src"))
    decoded_imgs = _normalize_gallery_images(product_images)
    positioned = [x for x in decoded_imgs if x[1] is not None]
    if not positioned:
        image_ok = False
    else:
        min_pos = min(x[1] for x in positioned if x[1] is not None)
        min_entries = [x for x in positioned if x[1] == min_pos]
        image_ok = (
            current_main == target_image_url
            and len(min_entries) == 1
            and min_entries[0][2] == target_image_url
        )
    return title_ok, image_ok


def build_veeqo_update_payload(
    product: Dict[str, Any],
    product_images: Sequence[Dict[str, Any]],
    *,
    target_title: Optional[str],
    target_image_url: Optional[str],
) -> Tuple[Optional[Dict[str, Any]], List[str]]:
    """
    Compute the minimal, non-destructive `PUT /products/{id}` payload needed to
    align Veeqo's title and position-0 main image with buyer-facing Amazon.com.
    Never overwrites or discards existing gallery photos.
    """
    title_ok, image_ok = is_product_synced(
        product,
        product_images,
        target_title=target_title,
        target_image_url=target_image_url,
    )

    changes: Dict[str, Any] = {}
    reasons: List[str] = []

    if target_title and not title_ok:
        changes["title"] = target_title.strip()
        reasons.append("title")

    if target_image_url and not image_ok:
        decoded_imgs = _normalize_gallery_images(product_images)
        existing_match = next(
            (x for x in decoded_imgs if x[2] == target_image_url), None
        )
        images_attributes: List[Dict[str, Any]] = []
        if existing_match is not None:
            match_id = existing_match[0]
            images_attributes.append({"id": match_id, "display_position": 0})
            pos = 1
            for img_id, _, _ in decoded_imgs:
                if img_id == match_id:
                    continue
                images_attributes.append({"id": img_id, "display_position": pos})
                pos += 1
            reasons.append("image_reorder")
        else:
            # Non-destructive: prepend the new Amazon MAIN image at display_position 0
            # and shift ALL existing gallery images to unique positions 1..N.
            images_attributes.append(
                {"src": target_image_url, "display_position": 0}
            )
            for pos, (img_id, _, _) in enumerate(decoded_imgs, start=1):
                images_attributes.append({"id": img_id, "display_position": pos})
            reasons.append("image_prepend_pos0")

        changes["images_attributes"] = images_attributes

    if not changes:
        return None, []
    return {"product": changes}, reasons


class VeeqoClient:
    def __init__(self, api_key: str, min_interval: float = 0.35):
        self.api_key = api_key
        self.min_interval = min_interval
        self._last_ts = 0.0

    def _pace(self) -> None:
        gap = time.monotonic() - self._last_ts
        if gap < self.min_interval:
            time.sleep(self.min_interval - gap)
        self._last_ts = time.monotonic()

    def request(
        self,
        method: str,
        path: str,
        payload: Optional[Dict[str, Any]] = None,
        retries: int = 3,
    ) -> Any:
        method_up = method.upper()
        # Safety invariant: NEVER blindly retry non-idempotent writes (PUT/POST/DELETE).
        max_attempts = retries if method_up == "GET" else 1
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"x-api-key": self.api_key}
        if data is not None:
            headers["Content-Type"] = "application/json"
        url = f"{VEEQO_BASE}{path}"
        op = f"{method_up} {path.split('?')[0]}"

        for attempt in range(1, max_attempts + 1):
            self._pace()
            req = urllib.request.Request(url, data=data, headers=headers, method=method_up)
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    raw = resp.read().decode("utf-8")
                    return json.loads(raw) if raw else None
            except urllib.error.HTTPError as err:
                req_id = extract_request_id(err.headers)
                if method_up == "GET" and err.code == 429 and attempt < max_attempts:
                    time.sleep(parse_retry_after(err.headers.get("Retry-After"), default=attempt * 2.0))
                    continue
                if method_up == "GET" and err.code >= 500 and attempt < max_attempts:
                    time.sleep(attempt * 1.5)
                    continue
                raise SanitizedApiError(
                    "veeqo", op, status_code=err.code, request_id=req_id, code="http_error"
                ) from None
            except urllib.error.URLError:
                if method_up == "GET" and attempt < max_attempts:
                    time.sleep(attempt * 1.5)
                    continue
                raise SanitizedApiError(
                    "veeqo", op, code="network_error"
                ) from None
            except TimeoutError:
                if method_up == "GET" and attempt < max_attempts:
                    time.sleep(attempt * 1.5)
                    continue
                raise SanitizedApiError(
                    "veeqo", op, code="timeout"
                ) from None


class SpApiClient:
    def __init__(self, env: Dict[str, str]):
        self.env = env
        self._tokens: Dict[str, Tuple[str, float]] = {}

    def get_access_token(self, prefix: str) -> str:
        cached = self._tokens.get(prefix)
        if cached and time.monotonic() < cached[1]:
            return cached[0]
        cid = self.env.get(f"{prefix}_LWA_CLIENT_ID") or self.env.get("AMZ_LWA_CLIENT_ID")
        csec = self.env.get(f"{prefix}_LWA_CLIENT_SECRET") or self.env.get(
            "AMZ_LWA_CLIENT_SECRET"
        )
        rtok = self.env.get(f"{prefix}_REFRESH_TOKEN")
        if not (cid and csec and rtok):
            raise SanitizedApiError("spapi", f"lwa_token:{prefix}", code="missing_credentials")
        body = urllib.parse.urlencode(
            {
                "grant_type": "refresh_token",
                "refresh_token": rtok,
                "client_id": cid,
                "client_secret": csec,
            }
        ).encode("utf-8")
        req = urllib.request.Request(LWA_TOKEN_URL, data=body)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raise SanitizedApiError(
                "spapi",
                f"lwa_token:{prefix}",
                status_code=err.code,
                request_id=extract_request_id(err.headers),
                code="auth_error",
            ) from None
        except Exception:
            raise SanitizedApiError("spapi", f"lwa_token:{prefix}", code="network_error") from None

        token = payload["access_token"]
        expires_in = int(payload.get("expires_in") or 3600)
        self._tokens[prefix] = (token, time.monotonic() + max(expires_in - 120, 60))
        return token

    def _fetch_catalog_page(
        self, prefix: str, asins: Sequence[str], page_token: Optional[str] = None
    ) -> Dict[str, Any]:
        params = {
            "identifiers": ",".join(asins),
            "identifiersType": "ASIN",
            "marketplaceIds": MARKETPLACE_US,
            "includedData": "images,summaries",
            "pageSize": "20",
        }
        if page_token:
            params["pageToken"] = page_token
        url = f"{SPAPI_BASE}/catalog/2022-04-01/items?{urllib.parse.urlencode(params)}"

        # Respect throttling (429/503) on the SAME store before considering fallback.
        for attempt in range(1, 3):
            token = self.get_access_token(prefix)
            req = urllib.request.Request(url, headers={"x-amz-access-token": token})
            try:
                with urllib.request.urlopen(req, timeout=25) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as err:
                req_id = extract_request_id(err.headers)
                if err.code in (429, 503) and attempt < 2:
                    time.sleep(parse_retry_after(err.headers.get("Retry-After"), default=2.0))
                    continue
                raise SanitizedApiError(
                    "spapi",
                    "catalog_items",
                    status_code=err.code,
                    request_id=req_id,
                    code="throttled" if err.code == 429 else "http_error",
                ) from None
            except Exception:
                raise SanitizedApiError("spapi", "catalog_items", code="network_error") from None
        raise SanitizedApiError("spapi", "catalog_items", code="throttled")

    def get_catalog_batch(self, asins: Sequence[str]) -> Dict[str, Dict[str, Any]]:
        if not asins:
            return {}
        last_err: Optional[SanitizedApiError] = None
        for prefix in CATALOG_TOKEN_FALLBACK_ORDER:
            try:
                combined: Dict[str, Dict[str, Any]] = {}
                next_token: Optional[str] = None
                for _ in range(MAX_CATALOG_PAGES_PER_BATCH):
                    data = self._fetch_catalog_page(prefix, asins, page_token=next_token)
                    combined.update(parse_catalog_items_response(data, MARKETPLACE_US))
                    if not isinstance(data, dict):
                        raise SanitizedApiError("spapi", "catalog_items", code="malformed_pagination")
                    if "pagination" not in data:
                        return combined
                    pagination = data["pagination"]
                    if not isinstance(pagination, dict):
                        raise SanitizedApiError("spapi", "catalog_items", code="malformed_pagination")
                    if "nextToken" not in pagination:
                        return combined
                    tok = pagination["nextToken"]
                    if not isinstance(tok, str):
                        raise SanitizedApiError("spapi", "catalog_items", code="malformed_pagination")
                    if not tok.strip():
                        return combined
                    next_token = tok.strip()
                return combined
            except SanitizedApiError as err:
                last_err = err
                # Rotate to another store only on auth / missing credential errors
                if err.code in ("missing_credentials", "auth_error") or err.status_code in (401, 403):
                    continue
                raise
        if last_err is not None:
            raise last_err
        raise SanitizedApiError("spapi", "catalog_items", code="no_stores_configured")

    def lookup_asin_by_sku(self, prefix: str, sku: str) -> Optional[str]:
        seller_id = self.env.get(f"{prefix}_SELLER_ID")
        if not seller_id or not sku:
            return None
        try:
            token = self.get_access_token(prefix)
            encoded_sku = urllib.parse.quote(sku, safe="")
            qs = urllib.parse.urlencode(
                {"marketplaceIds": MARKETPLACE_US, "includedData": "summaries"}
            )
            url = f"{SPAPI_BASE}/listings/2021-08-01/items/{seller_id}/{encoded_sku}?{qs}"
            req = urllib.request.Request(url, headers={"x-amz-access-token": token})
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            summary = _select_us_marketplace(data.get("summaries") or [], MARKETPLACE_US)
            return normalize_asin(summary.get("asin"))
        except Exception:
            return None


def measure_image_bytes(url: str) -> Optional[int]:
    """Measure exact byte size via HEAD Content-Length, falling back to a 1-byte Range GET."""
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=10) as resp:
            cl = resp.headers.get("Content-Length")
            if cl and cl.isdigit():
                return int(cl)
    except Exception:
        pass
    try:
        req = urllib.request.Request(url, headers={"Range": "bytes=0-0"}, method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            cr = resp.headers.get("Content-Range") or ""
            m = CONTENT_RANGE_TOTAL_RE.search(cr)
            if m:
                return int(m.group(1))
            cl = resp.headers.get("Content-Length")
            if cl and cl.isdigit() and resp.status == 200:
                return int(cl)
    except Exception:
        pass
    return None


def pick_under_1mb_image(
    candidates: Sequence[str],
    head_size_fn: Optional[Callable[[str], Optional[int]]] = None,
) -> Optional[str]:
    """
    Pick the highest-priority candidate MAIN image with a VERIFIED numeric byte
    size <= 1 MB (Veeqo's upload cap). Never selects an unverified candidate.
    """
    if not candidates:
        return None
    measure = head_size_fn or measure_image_bytes
    for url in candidates:
        size = measure(url)
        if isinstance(size, int) and 0 < size <= VEEQO_MAX_IMAGE_BYTES:
            return url
    return None


def collect_amazon_product_ids_from_orders(
    orders: Iterable[Dict[str, Any]],
) -> Dict[int, Dict[str, Optional[str]]]:
    """Extract distinct Amazon Veeqo product_ids with their channel name & sample SKU."""
    products: Dict[int, Dict[str, Optional[str]]] = {}
    for order in orders:
        ch = order.get("channel")
        if not is_amazon_channel(ch):
            continue
        ch_name = str((ch or {}).get("name") or "")
        for li in order.get("line_items") or []:
            sellable = li.get("sellable") or {}
            prod = sellable.get("product") or {}
            pid = sellable.get("product_id") or prod.get("id")
            if isinstance(pid, int) and pid > 0 and pid not in products:
                sku = str(sellable.get("sku_code") or sellable.get("sku") or "").strip() or None
                products[pid] = {"channel_name": ch_name, "sku": sku}
    return products


def _fetch_paginated_orders(
    veeqo: VeeqoClient,
    params: Dict[str, str],
    max_pages: int = MAX_ORDER_PAGES,
) -> Tuple[List[Dict[str, Any]], bool]:
    orders: List[Dict[str, Any]] = []
    truncated = False
    for page in range(1, max_pages + 1):
        qs = urllib.parse.urlencode({**params, "page_size": "100", "page": str(page)})
        batch = veeqo.request("GET", f"/orders?{qs}")
        if not isinstance(batch, list) or not batch:
            break
        orders.extend(batch)
        if len(batch) < 100:
            break
        if page == max_pages:
            truncated = True
    return orders, truncated


def run_sync(
    *,
    veeqo: VeeqoClient,
    spapi: SpApiClient,
    product_ids: Sequence[int] = (),
    include_recent_shipped_days: int = 3,
    dry_run: bool = False,
) -> Dict[str, Any]:
    targets: Dict[int, Dict[str, Optional[str]]] = {}
    orders_truncated = False

    for pid in product_ids:
        targets[int(pid)] = {"channel_name": None, "sku": None}

    if not product_ids:
        open_orders, open_trunc = _fetch_paginated_orders(
            veeqo, {"status": "awaiting_fulfillment"}
        )
        orders_truncated = orders_truncated or open_trunc
        targets.update(collect_amazon_product_ids_from_orders(open_orders))

        if include_recent_shipped_days > 0:
            since = (
                dt.datetime.now(dt.timezone.utc)
                - dt.timedelta(days=include_recent_shipped_days)
            ).strftime("%Y-%m-%d %H:%M:%S")
            # Use updated_at_min so older orders shipped today are still captured.
            shipped_orders, ship_trunc = _fetch_paginated_orders(
                veeqo, {"status": "shipped", "updated_at_min": since}
            )
            orders_truncated = orders_truncated or ship_trunc
            for pid, meta in collect_amazon_product_ids_from_orders(shipped_orders).items():
                targets.setdefault(pid, meta)

    stats: Dict[str, Any] = {
        "checked": 0,
        "already_synced": 0,
        "updated": 0,
        "skipped_no_asin": 0,
        "skipped_multi_asin": 0,
        "skipped_shared_non_amazon": 0,
        "skipped_no_amazon_evidence": 0,
        "skipped_multi_sellable_ambiguous": 0,
        "skipped_no_catalog": 0,
        "orders_truncated": orders_truncated,
        "errors": 0,
        "details": [],
    }

    product_records: Dict[int, Dict[str, Any]] = {}
    product_images_map: Dict[int, List[Dict[str, Any]]] = {}
    asin_by_pid: Dict[int, str] = {}

    for pid, meta in targets.items():
        stats["checked"] += 1
        try:
            prod = veeqo.request("GET", f"/products/{pid}")
            if not isinstance(prod, dict):
                stats["errors"] += 1
                stats["details"].append(
                    {"product_id": pid, "action": "error", "error": {"code": "invalid_product"}}
                )
                continue
            imgs = veeqo.request("GET", f"/products/{pid}/images")
            if not isinstance(imgs, list):
                imgs = []
            product_records[pid] = prod
            product_images_map[pid] = imgs

            validation, asin, detail_asins = validate_amazon_only_product(prod)
            if validation == "skip_shared_non_amazon":
                stats["skipped_shared_non_amazon"] += 1
                stats["details"].append({"product_id": pid, "action": validation})
                continue
            if validation == "skip_no_amazon_evidence":
                stats["skipped_no_amazon_evidence"] += 1
                stats["details"].append({"product_id": pid, "action": validation})
                continue
            if validation == "skip_multi_asin":
                stats["skipped_multi_asin"] += 1
                stats["details"].append(
                    {"product_id": pid, "action": validation, "asins": detail_asins}
                )
                continue
            if validation == "skip_multi_sellable_ambiguous":
                stats["skipped_multi_sellable_ambiguous"] += 1
                stats["details"].append({"product_id": pid, "action": validation})
                continue

            if validation == "ok_needs_sku_lookup":
                prefix = infer_spapi_prefix(meta.get("channel_name"))
                if not prefix:
                    for ch in prod.get("active_channels") or []:
                        if isinstance(ch, dict) and is_amazon_channel(ch):
                            prefix = infer_spapi_prefix(ch.get("name"))
                            if prefix:
                                break
                sku = meta.get("sku")
                if not sku:
                    sellables = prod.get("sellables") or []
                    if len(sellables) == 1 and isinstance(sellables[0], dict):
                        sku = str(sellables[0].get("sku_code") or "").strip() or None
                if prefix and sku:
                    asin = spapi.lookup_asin_by_sku(prefix, sku)

            if not asin:
                stats["skipped_no_asin"] += 1
                stats["details"].append({"product_id": pid, "action": "skip_no_asin"})
                continue
            asin_by_pid[pid] = asin
        except SanitizedApiError as err:
            stats["errors"] += 1
            stats["details"].append(
                {"product_id": pid, "action": "error", "error": err.to_dict()}
            )
        except Exception:
            stats["errors"] += 1
            stats["details"].append(
                {"product_id": pid, "action": "error", "error": {"code": "unexpected_error"}}
            )

    # Batch query Amazon Catalog Items API (20 ASINs per call with pagination)
    distinct_asins = sorted(set(asin_by_pid.values()))
    catalog: Dict[str, Dict[str, Any]] = {}
    for i in range(0, len(distinct_asins), 20):
        chunk = distinct_asins[i : i + 20]
        try:
            catalog.update(spapi.get_catalog_batch(chunk))
        except SanitizedApiError as err:
            stats["errors"] += 1
            stats["details"].append(
                {"asins": chunk, "action": "catalog_error", "error": err.to_dict()}
            )
        except Exception:
            stats["errors"] += 1
            stats["details"].append(
                {"asins": chunk, "action": "catalog_error", "error": {"code": "unexpected_error"}}
            )

    # Apply diffs to drifted products and verify via GET readback
    for pid, asin in asin_by_pid.items():
        cat = catalog.get(asin)
        if not cat:
            stats["skipped_no_catalog"] += 1
            stats["details"].append(
                {"product_id": pid, "asin": asin, "action": "skip_no_catalog"}
            )
            continue

        target_title = cat.get("title")
        target_img = pick_under_1mb_image(cat.get("main_candidates") or [])
        payload, reasons = build_veeqo_update_payload(
            product_records[pid],
            product_images_map[pid],
            target_title=target_title,
            target_image_url=target_img,
        )
        if not payload:
            stats["already_synced"] += 1
            continue

        detail: Dict[str, Any] = {
            "product_id": pid,
            "asin": asin,
            "reasons": reasons,
            "target_image": target_img,
            "action": "would_update" if dry_run else "updated",
        }
        if dry_run:
            stats["updated"] += 1
            stats["details"].append(detail)
            continue

        pre_write_img_ids = {
            img_id for img_id, _, _ in _normalize_gallery_images(product_images_map[pid])
        }

        put_err: Optional[SanitizedApiError] = None
        try:
            veeqo.request("PUT", f"/products/{pid}", payload)
        except SanitizedApiError as err:
            # Ambiguous write (e.g. 502/timeout): NEVER retry PUT blindly —
            # read current state via GET below to check whether the write landed.
            put_err = err
        except Exception:
            put_err = SanitizedApiError("veeqo", f"PUT /products/{pid}", code="unexpected_error")

        # Mandatory GET readback verification of persisted title + gallery image
        # + survival of every pre-write gallery image ID.
        try:
            persisted_prod = veeqo.request("GET", f"/products/{pid}")
            persisted_imgs = veeqo.request("GET", f"/products/{pid}/images")
            if not isinstance(persisted_prod, dict) or not isinstance(persisted_imgs, list):
                raise SanitizedApiError("veeqo", f"GET /products/{pid}", code="invalid_readback")
            title_ok, image_ok = is_product_synced(
                persisted_prod,
                persisted_imgs,
                target_title=target_title,
                target_image_url=target_img,
            )
            persisted_img_ids = {
                img_id for img_id, _, _ in _normalize_gallery_images(persisted_imgs)
            }
            gallery_preserved = pre_write_img_ids.issubset(persisted_img_ids)
            detail["readback_title_ok"] = title_ok
            detail["readback_image_ok"] = image_ok
            detail["readback_gallery_preserved"] = gallery_preserved
            if title_ok and image_ok and gallery_preserved:
                stats["updated"] += 1
                if put_err is not None:
                    detail["recovered_after_put_error"] = put_err.to_dict()
                stats["details"].append(detail)
            else:
                stats["errors"] += 1
                if put_err is not None:
                    detail["action"] = "error"
                    detail["error"] = put_err.to_dict()
                elif not gallery_preserved:
                    detail["action"] = "readback_gallery_loss"
                    detail["missing_image_ids"] = sorted(pre_write_img_ids - persisted_img_ids)
                else:
                    detail["action"] = "readback_mismatch"
                stats["details"].append(detail)
        except SanitizedApiError as read_err:
            stats["errors"] += 1
            detail["action"] = "error"
            detail["error"] = (put_err or read_err).to_dict()
            stats["details"].append(detail)

    return stats


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Sync Veeqo Amazon product titles & main images to live Amazon.com."
    )
    parser.add_argument(
        "--veeqo-env",
        default="/root/.openclaw/workspace/.secrets/veeqo_api.env",
        help="Path to Veeqo API env file",
    )
    parser.add_argument(
        "--spapi-env",
        default="/root/.openclaw/workspace/.secrets/amazon_spapi.env",
        help="Path to Amazon SP-API env file",
    )
    parser.add_argument(
        "--product-ids",
        default=None,
        help="Optional comma-separated Veeqo product IDs to sync explicitly",
    )
    parser.add_argument(
        "--include-recent-shipped-days",
        type=int,
        default=3,
        help="Also include recently shipped Amazon orders from last N days (default 3)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Report drift without mutating Veeqo",
    )
    args = parser.parse_args(argv)

    explicit_ids: List[int] = []
    if args.product_ids is not None:
        if not args.product_ids.strip():
            print(
                json.dumps({"error": {"code": "invalid_product_ids"}}),
                file=sys.stderr,
            )
            return 2
        raw_tokens = [x.strip() for x in args.product_ids.split(",")]
        for tok in raw_tokens:
            if not tok or not tok.isdigit() or int(tok) <= 0:
                print(
                    json.dumps({"error": {"code": "invalid_product_ids"}}),
                    file=sys.stderr,
                )
                return 2
            explicit_ids.append(int(tok))

    veeqo_env = load_env_file(args.veeqo_env)
    veeqo_key = (
        veeqo_env.get("VEEQO_API_KEY")
        or veeqo_env.get("VEEQO_KEY")
        or os.environ.get("VEEQO_API_KEY")
    )
    if not veeqo_key:
        print(json.dumps({"error": {"code": "missing_veeqo_api_key"}}), file=sys.stderr)
        return 2

    spapi_env = {**os.environ, **load_env_file(args.spapi_env)}

    veeqo = VeeqoClient(veeqo_key)
    spapi = SpApiClient(spapi_env)
    try:
        stats = run_sync(
            veeqo=veeqo,
            spapi=spapi,
            product_ids=explicit_ids,
            include_recent_shipped_days=args.include_recent_shipped_days,
            dry_run=args.dry_run,
        )
    except SanitizedApiError as err:
        print(json.dumps({"error": err.to_dict()}, ensure_ascii=False), file=sys.stderr)
        return 1
    except Exception:
        print(json.dumps({"error": {"code": "unexpected_error"}}), file=sys.stderr)
        return 1

    print(json.dumps(stats, ensure_ascii=False))
    return 0 if stats["errors"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
