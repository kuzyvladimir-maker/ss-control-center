#!/usr/bin/env python3
"""Разбор сырых ответов Seller Central /payments/api/event-details в плоский вид.

Вход  — raw_*.json от харвестера (orderId -> {rows, details}).
Выход — audit_salutem.json: одна запись на транзакцию-списание.

usage: adjustments_audit_parse.py <raw.json> [<raw2.json> ...] <out.json>
"""
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGETS = ROOT / "data/adjustments/targets_raw.json"

DETAILS_URL = "https://sellercentral.amazon.com/payments/event/details?financialEventId={}"

# Строки-итоги и строки-габариты — это не статьи начисления перевозчика.
NOT_A_CHARGE = re.compile(
    r"^(Amount already paid|Total Charge from Carrier|Transaction Total"
    r"|Customer Entered Dimensions|Carrier Audited Dimensions|Transaction date"
    r"|The shipping services purchased)",
    re.I,
)


def text_of(n):
    if not isinstance(n, dict):
        return ""
    t = n.get("type")
    if t == "PlainText":
        return n.get("textContent") or ""
    if t == "Emphasized":
        return text_of(n.get("emphasizedContent"))
    if t == "HoverTooltip":
        return text_of(n.get("anchorContent"))
    if t == "Link":
        return text_of(n.get("linkBody"))
    if t == "LocalizedCurrency":
        return str((n.get("currency") or {}).get("amount", ""))
    if t == "LocalizedDate":
        return str(n.get("dateEpochMillis"))
    if t == "TemplateText":
        s = n.get("textContent") or ""
        for k, v in (n.get("substitutions") or {}).items():
            s = s.replace("{%s}" % k, text_of(v))
        return re.sub(r"\s+", " ", s).strip()
    return n.get("textContent") or ""


def amount_of(n):
    if not isinstance(n, dict):
        return None
    if n.get("type") == "LocalizedCurrency":
        return (n.get("currency") or {}).get("amount")
    if n.get("type") == "Link":
        return amount_of(n.get("linkBody"))
    return None


def content_of(n):
    """substitutions.content шаблона "{text} {content}", напр. "25.0 X 14.0 X 17.0 IN"."""
    if isinstance(n, dict) and n.get("type") == "TemplateText":
        return text_of((n.get("substitutions") or {}).get("content"))
    return text_of(n)


def first_date_ms(n):
    if isinstance(n, dict):
        if n.get("type") == "LocalizedDate" and isinstance(n.get("dateEpochMillis"), int):
            return n["dateEpochMillis"]
        for v in n.values():
            hit = first_date_ms(v)
            if hit is not None:
                return hit
    elif isinstance(n, list):
        for v in n:
            hit = first_date_ms(v)
            if hit is not None:
                return hit
    return None


def flatten(sections, acc=None):
    acc = [] if acc is None else acc
    for s in sections or []:
        if not isinstance(s, dict):
            continue
        if s.get("sectionName"):
            acc.append({"label": text_of(s["sectionName"]), "values": s.get("sectionValues") or []})
        if s.get("childrenSections"):
            flatten(s["childrenSections"], acc)
    return acc


def parse_dims(raw):
    m = re.search(r"([\d.]+)\s*X\s*([\d.]+)\s*X\s*([\d.]+)\s*([A-Z]+)?", raw or "", re.I)
    if not m:
        return None
    return {"l": float(m.group(1)), "w": float(m.group(2)), "h": float(m.group(3)),
            "unit": (m.group(4) or "IN").upper()}


def parse_weight(raw):
    m = re.search(r"([\d.]+)\s*([A-Z]+)", raw or "", re.I)
    if not m:
        return None
    return {"value": float(m.group(1)), "unit": m.group(2).upper()}


def parse_details(order_id, event_id, doc, row_date_ms):
    entries = flatten(doc.get("eventSections") or [])

    def pick(pat):
        for e in entries:
            if re.search(pat, e["label"] or "", re.I):
                return e
        return None

    entered = pick(r"^Customer Entered Dimensions")
    audited = pick(r"^Carrier Audited Dimensions")

    def dim_text(e):
        # label = "Customer Entered Dimensions: 12 X 12 X 10 IN"
        return re.sub(r"^[^:]*:\s*", "", e["label"]) if e else ""

    def weight_text(e):
        return content_of(e["values"][0]) if e and e.get("values") else ""

    def money(pat):
        e = pick(pat)
        if not e:
            return None
        for v in e["values"]:
            a = amount_of(v)
            if a is not None:
                return a
        return None

    charges = []
    for e in entries:
        if not e["label"] or NOT_A_CHARGE.match(e["label"]):
            continue
        for v in e["values"]:
            a = amount_of(v)
            if a is not None:
                charges.append({"label": e["label"], "amount": a})

    date_ms = first_date_ms(doc)
    if date_ms is None:
        date_ms = row_date_ms

    ed, ad = parse_dims(dim_text(entered)), parse_dims(dim_text(audited))
    ew, aw = parse_weight(weight_text(entered)), parse_weight(weight_text(audited))

    return {
        "orderId": order_id,
        "financialEventId": event_id,
        "transactionDateMs": date_ms,
        "transactionDate": (datetime.fromtimestamp(date_ms / 1000, timezone.utc).date().isoformat()
                            if date_ms else None),
        "enteredDimL": ed["l"] if ed else None,
        "enteredDimW": ed["w"] if ed else None,
        "enteredDimH": ed["h"] if ed else None,
        "enteredDimUnit": ed["unit"] if ed else None,
        "enteredWeight": ew["value"] if ew else None,
        "enteredWeightUnit": ew["unit"] if ew else None,
        "auditedDimL": ad["l"] if ad else None,
        "auditedDimW": ad["w"] if ad else None,
        "auditedDimH": ad["h"] if ad else None,
        "auditedDimUnit": ad["unit"] if ad else None,
        "auditedWeight": aw["value"] if aw else None,
        "auditedWeightUnit": aw["unit"] if aw else None,
        "charges": charges,
        "amountAlreadyPaid": money(r"^Amount already paid"),
        "totalChargeFromCarrier": money(r"^Total Charge from Carrier"),
        "transactionTotal": money(r"^Transaction Total"),
        "transactionDetailsUrl": DETAILS_URL.format(event_id),
    }


def load_tracking():
    """Трек-номера на странице платежей нет — берём из модуля списаний."""
    by_order = {}
    for r in json.loads(TARGETS.read_text()):
        by_order.setdefault(r["orderId"], []).append(r)
    return by_order


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        sys.exit("usage: adjustments_audit_parse.py <raw...> <out.json>")
    out_path = Path(args[-1])
    raw = {}
    for f in args[:-1]:
        p = Path(f)
        if p.exists():
            raw.update(json.loads(p.read_text()))

    tracking = load_tracking()
    results = []
    for order_id, payload in raw.items():
        rows_by_id = {r["id"]: r for r in (payload.get("rows") or [])}
        if not (payload.get("details") or {}):
            # Amazon не показал транзакцию Adjustment по заказу — данных аудита нет вообще.
            for src in tracking.get(order_id, []):
                results.append({
                    "orderId": order_id,
                    "financialEventId": None,
                    "transactionDateMs": None,
                    "transactionDate": src.get("adjustmentDate"),
                    "charges": [],
                    "amountAlreadyPaid": src.get("originalLabelCost"),
                    "totalChargeFromCarrier": None,
                    "transactionTotal": src.get("adjustmentAmount"),
                    "transactionDetailsUrl": None,
                    "trackingNumber": src.get("trackingNumber"),
                    "carrier": src.get("carrier"),
                    "sku": src.get("sku"),
                    "declaredWeightLbs": src.get("declaredWeightLbs"),
                    "originalLabelCost": src.get("originalLabelCost"),
                    "noAuditData": True,
                })
            continue
        for event_id, doc in (payload.get("details") or {}).items():
            if not isinstance(doc, dict) or doc.get("__status"):
                results.append({"orderId": order_id, "financialEventId": event_id,
                                "error": "details HTTP %s" % (doc or {}).get("__status")})
                continue
            row = rows_by_id.get(event_id) or {}
            rec = parse_details(order_id, event_id, doc, row.get("dateMs"))
            cands = tracking.get(order_id, [])
            exact = next((c for c in cands
                          if rec["transactionTotal"] is not None
                          and abs(c["adjustmentAmount"] - rec["transactionTotal"]) < 0.005), None)
            src = exact or (cands[0] if cands else {})
            rec["trackingNumber"] = src.get("trackingNumber")
            rec["carrier"] = src.get("carrier")
            rec["sku"] = src.get("sku")
            rec["declaredWeightLbs"] = src.get("declaredWeightLbs")
            rec["originalLabelCost"] = src.get("originalLabelCost")
            results.append(rec)

    results.sort(key=lambda r: r.get("transactionTotal") or 0)
    out_path.write_text(json.dumps(results, indent=1, ensure_ascii=False))
    print("orders=%d rows=%d -> %s" % (len(raw), len(results), out_path))


if __name__ == "__main__":
    main()
