#!/usr/bin/env python3
"""Монитор штрафов Amazon Buy Shipping (carrier shipping charge adjustments) — БЕЗ LLM.

Аккаунты: Salutem Solutions (SALUTEM, store1) и AMZ Commerce (AMZCOMMERCE, store3).
Каждый аккаунт — свой реестр, свои кейсы, свой VPS. Ничего не подаёт в Amazon сам.

Источники (проверено 01.10.2026):
  1. SP-API Finances 2024-06-19 /transactions — штраф = Adjustment/LabmanLabelChargeBack,
     item PostageBilling_PostageAdjustment, есть ORDER_ID и разбивка
     CustomerPackagingCharge (уплачено за лейбл) / CarrierPackagingCharge (выставил перевозчик).
     Кредит по спору = MiscellaneousLedgerAdjustment / MiscAdjustment (+), БЕЗ order id.
  2. SSCC /api/adjustments — обогащение: перевозчик, трекинг, заявленные/аудит-габариты.
  Аудит-габариты надёжно есть только в Seller Central Transaction Details (VPS аккаунта):
  `ingest-audit` принимает JSON харвестера (тот же формат, что adjustments_emit_harvester.py).

Команды:
  run            ежедневный прогон: тянет новое, дедуп по transactionId, классифицирует,
                 сверяет кредиты, пишет реестр и heartbeat, печатает отчёт или NO_REPLY.
  watchdog       dead-man switch: тревога, если heartbeat старше нормы или прогон без источников.
  status         сводка по реестрам.
  harvester STORE [out.js]   JS для консоли Chrome на VPS аккаунта (аудит по NEEDS_AUDIT).
  ingest-audit STORE raw.json  принять аудит из Seller Central, переклассифицировать.
  mark STORE ORDER_ID STATUS [CASE_ID]   ручная отметка после подачи/ответа (живая сессия).

Правила: запись закрывается (CREDITED_VERIFIED) ТОЛЬКО по кредиту в Payments (SP-API);
письмо об одобрении статус не меняет. Аккаунты не смешиваются ни в одном выводе пакета.
"""
import csv
import datetime as dt
import json
import math
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.request
from zoneinfo import ZoneInfo

WS = pathlib.Path("/root/.openclaw/workspace")
CFG_PATH = WS / "data/adjustments/monitor/config.json"
STATE_DIR = WS / ".state/shipping_penalty_monitor"
HEARTBEAT = STATE_DIR / "heartbeat.json"
LOG = STATE_DIR / "runs.log"
ET = ZoneInfo("America/New_York")
SSCC_URL = "https://salutemsolutions.info/api/adjustments?limit=1000"

sys.path.insert(0, str(WS / "scripts"))
import amz_spapi  # noqa: E402

FIELDS = [
    "transaction_id", "posted_utc", "date_et", "order_id", "amount_usd", "label_paid_usd",
    "carrier_charge_usd", "overcharge_ratio", "carrier", "tracking", "declared", "audited",
    "class", "disputable", "reason", "precedent", "case_id", "status",
    "credit_tx", "credit_date", "first_seen_et", "source",
]
CREDITS_FIELDS = ["transaction_id", "posted_utc", "date_et", "amount_usd", "kind",
                  "matched_order", "matched_in", "first_seen_et"]

# Ящики, которые уже закрыты/в работе — их монитор не перетирает.
TERMINAL = ("CREDITED", "DENIED_FINAL", "WITHDRAWN")


def now_et():
    return dt.datetime.now(ET)


def log(msg):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with open(LOG, "a") as f:
        f.write(f"{now_et().isoformat(timespec='seconds')} {msg}\n")


def load_cfg():
    return json.loads(CFG_PATH.read_text())


def read_csv(path, fields):
    p = WS / path if not str(path).startswith("/") else pathlib.Path(path)
    if not p.exists():
        return []
    with open(p, newline="") as f:
        return list(csv.DictReader(f))


def write_csv(path, rows, fields):
    p = WS / path if not str(path).startswith("/") else pathlib.Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    with open(tmp, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k, "") for k in fields})
    os.replace(tmp, p)


def to_et_date(iso):
    t = dt.datetime.fromisoformat(iso.replace("Z", "+00:00"))
    return t.astimezone(ET).date().isoformat()


# ---------------------------------------------------------------- SP-API
def spapi_transactions(store_key, after_utc, before_utc):
    out, token, pages = [], None, 0
    while True:
        params = ({"nextToken": token} if token else
                  {"postedAfter": after_utc, "postedBefore": before_utc,
                   "marketplaceId": "ATVPDKIKX0DER"})
        if token:  # nextToken требует те же фильтры
            params.update({"postedAfter": after_utc, "postedBefore": before_utc,
                           "marketplaceId": "ATVPDKIKX0DER"})
        d = amz_spapi.api(store_key, "GET", "/finances/2024-06-19/transactions", params)
        p = d.get("payload", d)
        out.extend(p.get("transactions") or [])
        token = p.get("nextToken")
        pages += 1
        if not token:
            return out, pages
        time.sleep(2.2)  # лимит 0.5 rps


def related(t, name):
    for r in t.get("relatedIdentifiers") or []:
        if r.get("relatedIdentifierName") == name:
            return r.get("relatedIdentifierValue") or ""
    return ""


def walk_breakdowns(bs, acc):
    for b in bs or []:
        acc.setdefault(b.get("breakdownType"), 0.0)
        acc[b.get("breakdownType")] += float((b.get("breakdownAmount") or {}).get("currencyAmount") or 0)
        walk_breakdowns(b.get("breakdowns"), acc)
    return acc


def parse_penalty(t):
    """LabmanLabelChargeBack с item PostageBilling_PostageAdjustment и отрицательной суммой."""
    if t.get("description") != "LabmanLabelChargeBack":
        return None
    items = t.get("items") or []
    if not any(i.get("description") == "PostageBilling_PostageAdjustment" for i in items):
        return None
    total = float(t["totalAmount"]["currencyAmount"])
    if total >= 0:
        return None
    acc = {}
    for i in items:
        walk_breakdowns(i.get("breakdowns"), acc)
    paid = acc.get("CustomerPackagingCharge")
    carrier = acc.get("CarrierPackagingCharge")
    ratio = ""
    if paid and carrier and paid > 0:
        ratio = f"{abs(carrier) / paid:.2f}"
    return {
        "transaction_id": t["transactionId"],
        "posted_utc": t["postedDate"],
        "date_et": to_et_date(t["postedDate"]),
        "order_id": related(t, "ORDER_ID"),
        "amount_usd": f"{-total:.2f}",
        "label_paid_usd": f"{paid:.2f}" if paid is not None else "",
        "carrier_charge_usd": f"{abs(carrier):.2f}" if carrier is not None else "",
        "overcharge_ratio": ratio,
        "source": "spapi_v2024",
    }


def parse_credit(t):
    items = t.get("items") or []
    total = float(t["totalAmount"]["currencyAmount"])
    if total <= 0:
        return None
    if t.get("transactionType") == "MiscellaneousLedgerAdjustment" and any(
            i.get("description") == "MiscAdjustment" for i in items):
        kind = "MiscAdjustment"
    elif t.get("description") == "LabmanLabelChargeBack" and any(
            i.get("description") == "PostageRefund_PostageAdjustment" for i in items):
        kind = "PostageRefund_PostageAdjustment"
    else:
        return None
    return {"transaction_id": t["transactionId"], "posted_utc": t["postedDate"],
            "date_et": to_et_date(t["postedDate"]), "amount_usd": f"{total:.2f}", "kind": kind,
            "order_id": related(t, "ORDER_ID")}


# ---------------------------------------------------------------- SSCC
def sscc_rows():
    tok = os.environ.get("JACKIE_API_TOKEN")
    if not tok:
        for line in open("/root/.openclaw/.env"):
            if line.startswith("JACKIE_API_TOKEN="):
                tok = line.split("=", 1)[1].strip().strip('"')
    req = urllib.request.Request(SSCC_URL, headers={"Authorization": f"Bearer {tok}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r).get("adjustments") or []


def sscc_match(rows, store, pen):
    amt = -float(pen["amount_usd"])
    cands = [r for r in rows if r.get("storeId") == store
             and abs(float(r.get("adjustmentAmount") or 0) - amt) < 0.005]
    by_order = [r for r in cands if pen["order_id"] and r.get("amazonOrderId") == pen["order_id"]]
    if by_order:
        return by_order[0]
    ts = pen["posted_utc"].replace(".000", "")
    by_ts = [r for r in cands if ts in (r.get("externalId") or "")]
    return by_ts[0] if len(by_ts) == 1 else None


def fmt_dims(l, w, h, wt):
    if not (l and w and h):
        return ""
    s = f"{float(l):g}x{float(w):g}x{float(h):g}"
    return s + (f"/{float(wt):g}lb" if wt else "")


def to_lb(v, unit):
    if v is None:
        return None
    return float(v) / 16 if (unit or "").upper().startswith("OZ") else float(v)


def enrich_from_sscc(pen, r):
    if not r:
        return
    pen["carrier"] = pen.get("carrier") or (r.get("carrier") or "")
    pen["tracking"] = pen.get("tracking") or (r.get("trackingNumber") or "")
    if not pen.get("order_id") and r.get("amazonOrderId"):
        pen["order_id"] = r["amazonOrderId"]
    if not pen.get("declared"):
        if r.get("enteredDimL"):
            pen["declared"] = fmt_dims(r["enteredDimL"], r["enteredDimW"], r["enteredDimH"],
                                       to_lb(r.get("enteredWeight"), r.get("enteredWeightUnit")))
        elif r.get("declaredDimL"):
            pen["declared"] = fmt_dims(r["declaredDimL"], r["declaredDimW"], r["declaredDimH"],
                                       r.get("declaredWeightLbs"))
    # UPS Track API отдаёт манифест (наши же данные), не аудит — подтверждено 21.09.2026.
    # FedEx Track API = аудит габаритов (вес у него ФАКТИЧЕСКИЙ, не оплачиваемый).
    src = (r.get("auditSource") or "").upper()
    if "UNRELIABLE" in src or "MANIFEST" in src:
        return
    if not pen.get("audited") and r.get("auditedDimL"):
        pen["audited"] = fmt_dims(r["auditedDimL"], r["auditedDimW"], r["auditedDimH"],
                                  to_lb(r.get("auditedWeight"), r.get("auditedWeightUnit")))


# ---------------------------------------------------------------- классификация
def parse_dw(s):
    m = re.match(r"([\d.]+)x([\d.]+)x([\d.]+)(?:/([\d.]+)lb)?", s or "")
    if not m:
        return None, None
    return sorted(float(m.group(i)) for i in (1, 2, 3)), (float(m.group(4)) if m.group(4) else None)


def classify(pen, credited_boxes):
    """Детерминированно. Опирается на исходы 20.09–01.10.2026:
    STRONG  — одна ось аномально выросла, остальные на месте (6 FedEx одобрены и зачислены 29.09);
    MEDIUM  — габариты совпали ±1", вес аудита ≥1.5x и не объясняется объёмным весом
              (эскалировалось, но AMZ Commerce 43 строки в итоге отказ);
    WEAK    — все стороны +1..3" (шум сканера), рост нескольких осей, объёмный вес реально
              больших габаритов — Amazon стабильно отказывает, подавать только пачкой/для протокола;
    NO      — замер не изменился: адресные надбавки (residential/DAS) — не оспоримо."""
    d, dw = parse_dw(pen.get("declared"))
    a, aw = parse_dw(pen.get("audited"))
    if not d or not a:
        r = float(pen["overcharge_ratio"]) if pen.get("overcharge_ratio") else 0
        pen["class"] = "NEEDS_AUDIT"
        pen["disputable"] = "UNKNOWN"
        pen["reason"] = ("нет аудит-габаритов; перевозчик выставил в %.1fx от уплаченного%s"
                         % (r, " — приоритет аудита" if r >= 3 or float(pen["amount_usd"]) >= 20 else "")
                         if r else "нет аудит-габаритов и разбивки")
        return
    # Перевозчики переставляют стороны: ищем перестановку аудита с ровно одной
    # аномальной осью (≥2x и +8") при двух остальных в пределах 1.5".
    from itertools import permutations
    for perm in permutations(a):
        g = [i for i in range(3) if perm[i] >= max(2 * d[i], d[i] + 8)]
        if len(g) == 1 and all(abs(perm[i] - d[i]) <= 1.5 for i in range(3) if i != g[0]):
            a = list(perm)
            break
    diffs = [a[i] - d[i] for i in range(3)]
    grown = [i for i in range(3) if a[i] >= max(2 * d[i], d[i] + 8)]
    close = all(abs(x) <= 1.0 for x in diffs)
    dimw_a = a[0] * a[1] * a[2] / 166
    dimw_d = d[0] * d[1] * d[2] / 166
    box = "x".join(f"{x:g}" for x in d)
    pen["precedent"] = ""
    if len(grown) == 1 and all(abs(diffs[i]) <= 1.5 for i in range(3) if i not in grown):
        pen["class"], pen["disputable"] = "GROSS_DIM", "STRONG"
        pen["reason"] = (f"одна ось {d[grown[0]]:g}→{a[grown[0]]:g}\", остальные совпали; "
                         "паттерн ошибки замера")
        if box in credited_boxes:
            pen["precedent"] = "та же коробка уже зачислена 29.09 (кейс 22167316661, только Salutem)"
        return
    if close:
        if aw and dw and aw >= 1.5 * dw and aw > dimw_a * 1.1:
            pen["class"], pen["disputable"] = "GROSS_WEIGHT", "MEDIUM"
            pen["reason"] = f"габариты совпали ±1\", вес {dw:g}→{aw:g} lb (x{aw / dw:.1f}) без роста объёма"
        elif aw and dw and aw > dw and aw <= dimw_a * 1.1 + 1:
            pen["class"], pen["disputable"] = "DECLARED_UNDER_DIMWEIGHT", "WEAK"
            pen["reason"] = (f"габариты совпали, но заявлен фактический вес {dw:g} lb ниже объёмного "
                             f"{dimw_d:.0f} lb; перевозчик взял объёмный — Amazon отказывает")
        elif (float(pen.get("overcharge_ratio") or 0) >= 2 and float(pen["amount_usd"]) >= 10):
            pen["class"], pen["disputable"] = "UNEXPLAINED_CHARGE", "CHECK"
            pen["reason"] = (f"замер не изменился, а перевозчик выставил x{pen['overcharge_ratio']} от "
                             "уплаченного — открыть Transaction Details: если Shipping Charge Correction "
                             "без роста замера, это MEDIUM")
        else:
            def billable(dims, wt, div):
                return max(wt or 0, math.ceil(dims[0] * dims[1] * dims[2] / div))
            if all(billable(a, aw, v) <= billable(d, dw, v) for v in (139, 166)):
                pen["class"], pen["disputable"] = "NO_BILLED_CHANGE", "MEDIUM"
                pen["reason"] = ("габариты ±1\", расчётный вес по аудиту не выше оплаченного (при делителях 139 и 166): "
                                 "доплату не объясняет ни вес, ни объём — требовать разбивку по статьям "
                                 "и котировку лейбла")
            else:
                pen["class"], pen["disputable"] = "SURCHARGE_ONLY", "NO"
                pen["reason"] = "габариты ±1\", расчётный вес вырос из-за округления сторон — объясняется замером"
        return
    if all(0 < x <= 3.0 for x in diffs) or all(-1 <= x <= 3.0 for x in diffs):
        pen["class"], pen["disputable"] = "UNIFORM_GROWTH", "WEAK"
        pen["reason"] = "стороны выросли на 1–3\" (шум сканера/выпирание) — Amazon стабильно отказывает"
        return
    pen["class"], pen["disputable"] = "DISCREPANCY", "WEAK"
    pen["reason"] = (f"несколько осей разъехались {box}→{'x'.join(f'{x:g}' for x in a)}; "
                     "объёмный вес по аудиту — прецеденты 22197250461 в основном отказ")


# ---------------------------------------------------------------- кредиты
def match_credit(cr, pools):
    """Кредит MiscAdjustment без order id → привязка по уникальной сумме (допуск $0.05).
    pools: список (имя, rows) открытых строк одного аккаунта."""
    amt = float(cr["amount_usd"])
    hits = []
    for name, rows in pools:
        for r in rows:
            st = r.get("status", "")
            if st.startswith("CREDITED"):
                try:
                    if abs(float(r.get("amount_usd") or 0) - amt) <= 0.05:
                        return ("already_credited", r)  # уже учтён (напр. 6 FedEx от 29.09)
                except ValueError:
                    pass
                continue
            try:
                a = float(r.get("amount_usd") or 0)
            except ValueError:
                continue
            if abs(a - amt) <= 0.05:
                hits.append((name, r))
    return hits[0] if len(hits) == 1 else (None if not hits else "AMBIGUOUS")


# ---------------------------------------------------------------- run
def heartbeat(data):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = HEARTBEAT.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False))
    os.replace(tmp, HEARTBEAT)


def cmd_run(args):
    cfg = load_cfg()
    amz_spapi.ENV.update(amz_spapi.load_env())
    quiet_ok = "--verbose" not in args
    hb = {"started_et": now_et().isoformat(timespec="seconds"), "stores": {}, "ok": False}
    try:
        sscc = sscc_rows()
        sscc_ok = True
    except Exception as e:  # обогащение не критично, но фиксируем
        sscc, sscc_ok = [], False
        log(f"SSCC fail: {e}")
    hb["sscc_ok"] = sscc_ok
    report, errors, any_source = [], [], False
    before = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    prev = json.loads(HEARTBEAT.read_text()) if HEARTBEAT.exists() else {}
    for skey, sc in cfg["stores"].items():
        # paused 2026-10-10: account blocked by Amazon — магазин с ключом "paused" в config.json
        # не опрашиваем и не считаем ошибкой; окно сохраняем, чтобы после снятия паузы догнать пропуск.
        if sc.get("paused"):
            hb["stores"][skey] = {"ok": True, "paused": sc["paused"],
                                  "window_end_utc": ((prev.get("stores") or {}).get(skey) or {}).get("window_end_utc")}
            continue
        st = {"ok": False}
        reg = read_csv(sc["registry"], FIELDS)
        seen = {r["transaction_id"] for r in reg}
        credits_path = str(pathlib.Path(sc["registry"]).with_name("credits.csv"))
        credits = read_csv(credits_path, CREDITS_FIELDS)
        seen_cr = {c["transaction_id"] for c in credits}
        # окно: от monitor_from (первый прогон) или от последнего успешного минус перекрытие
        start = dt.date.fromisoformat(sc["monitor_from"])
        last = (prev.get("stores") or {}).get(skey, {}).get("window_end_utc")
        if last:
            start = max(start, dt.date.fromisoformat(last[:10]) - dt.timedelta(days=cfg["overlap_days"]))
        # monitor_from в ET → полночь ET в UTC
        after = dt.datetime.combine(start, dt.time(0), ET).astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        try:
            tx, pages = spapi_transactions(sc["spapi"], after, before)
            any_source = True
            st.update(ok=True, pages=pages, transactions=len(tx), window_start_utc=after, window_end_utc=before)
        except Exception as e:
            errors.append(f"{sc['legal']}: SP-API {str(e)[:160]}")
            st["error"] = str(e)[:300]
            hb["stores"][skey] = st
            continue
        credited_boxes = set()
        for q in read_csv(sc["queue"], []):
            if (q.get("status") or "").startswith("CREDITED"):
                d, _ = parse_dw(q.get("declared"))
                if d:
                    credited_boxes.add("x".join(f"{x:g}" for x in d))
        if skey != "salutem":
            credited_boxes = set()  # прецедент другого аккаунта не используем
        new = []
        for t in tx:
            pen = parse_penalty(t)
            if pen and pen["transaction_id"] not in seen and pen["date_et"] >= sc["monitor_from"]:
                pen["first_seen_et"] = now_et().isoformat(timespec="minutes")
                enrich_from_sscc(pen, sscc_match(sscc, sc["sscc_store"], pen))
                classify(pen, credited_boxes)
                pen["status"] = "NEW_NEEDS_AUDIT" if pen["class"] == "NEEDS_AUDIT" else "NEW_CLASSIFIED"
                pen["case_id"] = ""
                reg.append(pen)
                seen.add(pen["transaction_id"])
                new.append(pen)
        # обогащение ранее найденных строк без аудита (SSCC мог догнать)
        for r in reg:
            if r.get("class") == "NEEDS_AUDIT" and (r.get("status") or "").startswith("NEW"):
                enrich_from_sscc(r, sscc_match(sscc, sc["sscc_store"], r))
                classify(r, credited_boxes)
                if r["class"] != "NEEDS_AUDIT":
                    r["status"] = "NEW_CLASSIFIED"
        # кредиты
        queue = read_csv(sc["queue"], [])
        new_credits = []
        for t in tx:
            cr = parse_credit(t)
            if not cr or cr["transaction_id"] in seen_cr:
                continue
            cr["first_seen_et"] = now_et().isoformat(timespec="minutes")
            if cr["kind"] == "MiscAdjustment":
                m = match_credit(cr, [("queue", queue), ("registry", reg)])
                if m == "AMBIGUOUS":
                    cr["matched_in"] = "AMBIGUOUS"
                elif m and m[0] == "already_credited":
                    cr["matched_in"], cr["matched_order"] = "already_credited", m[1].get("order_id", "")
                elif m:
                    name, row = m
                    cr["matched_in"], cr["matched_order"] = name, row.get("order_id", "")
                    row["status"] = f"CREDITED_{cr['date_et']}_VERIFIED_SPAPI"
                    if name == "registry":
                        row["credit_tx"], row["credit_date"] = cr["transaction_id"], cr["date_et"]
            else:
                cr["matched_order"] = cr.pop("order_id", "")
                cr["matched_in"] = "carrier_auto_refund"
            cr.pop("order_id", None)
            credits.append(cr)
            seen_cr.add(cr["transaction_id"])
            new_credits.append(cr)
        reg.sort(key=lambda r: (r["date_et"], r["transaction_id"]))
        write_csv(sc["registry"], reg, FIELDS)
        write_csv(credits_path, credits, CREDITS_FIELDS)
        if any(c.get("matched_in") == "queue" for c in new_credits) and queue:
            write_csv(sc["queue"], queue, list(queue[0].keys()))
        st.update(new=len(new), new_sum=round(sum(float(p["amount_usd"]) for p in new), 2),
                  total_rows=len(reg), total_sum=round(sum(float(p["amount_usd"]) for p in reg), 2),
                  new_credits=len(new_credits))
        hb["stores"][skey] = st
        if new or any(c["kind"] == "MiscAdjustment" and c.get("matched_in") != "already_credited"
                      for c in new_credits):
            report.append(store_report(sc, new, new_credits, reg))
    hb["ok"] = any_source and not errors
    hb["any_source"] = any_source
    hb["errors"] = errors
    hb["finished_et"] = now_et().isoformat(timespec="seconds")
    # окно следующего прогона не сдвигаем для упавшего магазина
    for skey in cfg["stores"]:
        if not hb["stores"].get(skey, {}).get("ok") and (prev.get("stores") or {}).get(skey):
            hb["stores"][skey].setdefault("window_end_utc", prev["stores"][skey].get("window_end_utc"))
    heartbeat(hb)
    log(json.dumps({k: hb[k] for k in ("ok", "errors")} | {"stores": {k: {x: v.get(x) for x in ("new", "new_sum", "new_credits")} for k, v in hb["stores"].items()}}, ensure_ascii=False))
    if not any_source:
        print("🚨 Монитор штрафов Amazon: НИ ОДИН источник данных не ответил.\n" + "\n".join(errors))
        return 2
    out = []
    if errors:
        out.append("⚠️ Монитор штрафов Amazon: часть источников упала:\n" + "\n".join(f"- {e}" for e in errors))
    out += report
    if out:
        out.append("Подача споров — только из живой сессии с VPS своего аккаунта: "
                   "`python3 scripts/shipping_penalty_monitor.py status`, памятка `memory/rule_shipping_penalty_monitor.md`.")
        print("\n\n".join(out))
    else:
        print("NO_REPLY" if quiet_ok else "Новых штрафов и кредитов нет.")
    return 1 if errors else 0


def store_report(sc, new, new_credits, reg):
    lines = [f"## {sc['legal']}"]
    if new:
        lines.append(f"Новых штрафов: **{len(new)} на ${sum(float(p['amount_usd']) for p in new):.2f}**")
        lines.append("")
        lines.append("| Дата | Заказ | Сумма | Класс | Оспоримо |")
        lines.append("|---|---|---:|---|---|")
        for p in sorted(new, key=lambda p: -float(p["amount_usd"]))[:10]:
            lines.append(f"| {p['date_et']} | `{p['order_id'] or '—'}` | ${p['amount_usd']} | {p['class']} | {p['disputable']} |")
        if len(new) > 10:
            lines.append(f"| … | ещё {len(new) - 10} | | | |")
    for c in new_credits:
        if c["kind"] == "MiscAdjustment" and c.get("matched_in") != "already_credited":
            tgt = c.get("matched_order") or ("неоднозначно" if c.get("matched_in") == "AMBIGUOUS" else "не привязан")
            lines.append(f"- ✅ Кредит в Payments ${c['amount_usd']} от {c['date_et']} → {tgt}")
    return "\n".join(lines)


# ---------------------------------------------------------------- watchdog
def cmd_watchdog(args):
    cfg = load_cfg()
    if not HEARTBEAT.exists():
        print("🚨 Монитор штрафов Amazon: heartbeat отсутствует — детектор ни разу не отработал.")
        return 2
    hb = json.loads(HEARTBEAT.read_text())
    fin = hb.get("finished_et")
    age = (now_et() - dt.datetime.fromisoformat(fin)).total_seconds() / 3600 if fin else 1e9
    probs = []
    if age > cfg["heartbeat_max_age_hours"]:
        probs.append(f"последний прогон {fin or 'неизвестно'} ({age:.0f} ч назад)")
    if not hb.get("any_source"):
        probs.append("последний прогон не получил данных ни из одного источника")
    for k, v in (hb.get("stores") or {}).items():
        if not v.get("ok"):
            probs.append(f"{k}: {v.get('error', 'нет данных')[:150]}")
    if probs:
        print("🚨 Dead-man: монитор штрафов Amazon молчит не потому, что всё хорошо.\n" +
              "\n".join(f"- {p}" for p in probs) +
              "\nПроверка: `openclaw automations runs <id>` и `.state/shipping_penalty_monitor/runs.log`.")
        return 2
    print("NO_REPLY")
    return 0


# ---------------------------------------------------------------- live-session helpers
def cmd_status(args):
    cfg = load_cfg()
    for skey, sc in cfg["stores"].items():
        reg = read_csv(sc["registry"], FIELDS)
        print(f"== {sc['legal']} (VPS {sc['vps']}) отсечка {sc['baseline_cutoff']}, с {sc['monitor_from']}")
        agg = {}
        for r in reg:
            k = (r["status"], r["disputable"])
            n, s = agg.get(k, (0, 0.0))
            agg[k] = (n + 1, s + float(r["amount_usd"]))
        for (st, dsp), (n, s) in sorted(agg.items()):
            print(f"  {st:<28} {dsp:<8} {n:>4}  ${s:,.2f}")
        print(f"  ИТОГО {len(reg)} ${sum(float(r['amount_usd']) for r in reg):,.2f}")


def cmd_harvester(args):
    cfg = load_cfg()
    sc = cfg["stores"][args[0]]
    orders = sorted({r["order_id"] for r in read_csv(sc["registry"], FIELDS)
                     if r["order_id"] and r["status"].startswith("NEW")
                     and r["disputable"] in ("UNKNOWN", "STRONG", "MEDIUM", "CHECK")})
    src = (WS / "scripts/adjustments_emit_harvester.py").read_text()
    js = src.split('JS = """', 1)[1].split('"""', 1)[0]
    js = js.replace("__ORDERS__", json.dumps(orders))
    out = pathlib.Path(args[1]) if len(args) > 1 else WS / f"media/harvest_{args[0]}_{now_et():%Y%m%d}.js"
    out.write_text(js.strip() + "\n")
    print(f"{len(orders)} заказов → {out}\nЗапускать ТОЛЬКО в Chrome на VPS {sc['vps']} ({sc['legal']}), "
          "затем copy(JSON.stringify(window.__RES)) → файл → ingest-audit.")


def cmd_ingest(args):
    import adjustments_audit_parse as P
    cfg = load_cfg()
    skey = args[0]
    sc = cfg["stores"][skey]
    raw = json.loads(pathlib.Path(args[1]).read_text())
    reg = read_csv(sc["registry"], FIELDS)
    credited_boxes = set()
    if skey == "salutem":
        for q in read_csv(sc["queue"], []):
            if (q.get("status") or "").startswith("CREDITED"):
                d, _ = parse_dw(q.get("declared"))
                if d:
                    credited_boxes.add("x".join(f"{x:g}" for x in d))
    n = 0
    for oid, payload in raw.items():
        rows = {r["id"]: r for r in payload.get("rows") or []}
        for eid, doc in (payload.get("details") or {}).items():
            if not isinstance(doc, dict) or doc.get("__status"):
                continue
            rec = P.parse_details(oid, eid, doc, (rows.get(eid) or {}).get("dateMs"))
            tot = rec.get("transactionTotal")
            for r in reg:
                if r["order_id"] == oid and tot is not None and abs(float(r["amount_usd"]) + tot) < 0.005:
                    r["declared"] = fmt_dims(rec["enteredDimL"], rec["enteredDimW"], rec["enteredDimH"],
                                             to_lb(rec["enteredWeight"], rec["enteredWeightUnit"]))
                    r["audited"] = fmt_dims(rec["auditedDimL"], rec["auditedDimW"], rec["auditedDimH"],
                                            to_lb(rec["auditedWeight"], rec["auditedWeightUnit"]))
                    classify(r, credited_boxes)
                    if r["status"].startswith("NEW"):
                        r["status"] = "NEW_CLASSIFIED"
                    r["source"] = "spapi_v2024+sellercentral_txdetails"
                    n += 1
    write_csv(sc["registry"], reg, FIELDS)
    print(f"обновлено строк: {n}")


def cmd_mark(args):
    cfg = load_cfg()
    skey, oid, status = args[0], args[1], args[2]
    case = args[3] if len(args) > 3 else ""
    if status.startswith("CREDITED"):
        sys.exit("CREDITED ставит только run по кредиту в Payments (SP-API), не руками.")
    sc = cfg["stores"][skey]
    reg = read_csv(sc["registry"], FIELDS)
    n = 0
    for r in reg:
        if r["order_id"] == oid:
            r["status"] = status
            if case:
                r["case_id"] = case
            n += 1
    write_csv(sc["registry"], reg, FIELDS)
    print(f"{n} строк {oid} → {status} {case}")


def cmd_reclassify(args):
    """Пересчёт класса у строк без спора (NEW_*) по текущему classify; поданные/закрытые не трогает."""
    cfg = load_cfg()
    for skey, sc in cfg["stores"].items():
        reg = read_csv(sc["registry"], FIELDS)
        ch = {}
        for r in reg:
            if not (r.get("status") or "").startswith("NEW") or not r.get("declared") or not r.get("audited"):
                continue
            old = r["class"]
            classify(r, set())
            if r["class"] != old:
                ch[(old, r["class"])] = ch.get((old, r["class"]), 0) + 1
        if "--dry" not in args:
            write_csv(sc["registry"], reg, FIELDS)
        print(skey, {f"{a}->{b}": n for (a, b), n in ch.items()})


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    args = sys.argv[2:]
    fn = {"run": cmd_run, "watchdog": cmd_watchdog, "status": cmd_status, "harvester": cmd_harvester,
          "ingest-audit": cmd_ingest, "mark": cmd_mark, "reclassify": cmd_reclassify}.get(cmd)
    if not fn:
        sys.exit(__doc__)
    try:
        rc = fn(args)
    except Exception as e:
        log(f"CRASH {cmd}: {e!r}")
        print(f"🚨 Монитор штрафов Amazon упал ({cmd}): {str(e)[:300]}")
        rc = 3
    sys.exit(rc or 0)


if __name__ == "__main__":
    main()
