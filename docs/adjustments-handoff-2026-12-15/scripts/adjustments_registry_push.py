#!/usr/bin/env python3
"""Мост сервер → модуль Adjustments (salutemsolutions.info/adjustments).

Единственный источник правды по спорам — база модуля. Сайт на Vercel файлов
сервера не видит, поэтому этот скрипт переносит туда:
  * очередь кейсов   data/adjustments/cases/<store>/queue.csv
  * новые штрафы     data/adjustments/cases/<store>/penalties.csv   (детектор shipping_penalty_monitor.py)
  * кредиты          data/adjustments/cases/<store>/credits.csv     (MiscAdjustment из SP-API)
  * heartbeat        .state/shipping_penalty_monitor/heartbeat.json → блок «Здоровье крон»

Ручка /api/adjustments/registry-sync идемпотентна: повторный запуск ничего не дублирует.
🔴 Один POST = один аккаунт. Файлы Salutem и AMZ Commerce никогда не смешиваются.

Запуск: python3 scripts/adjustments_registry_push.py [--dry-run]
Крон:   0 9,13,17 * * *  (America/New_York)
"""
import csv
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

WS = Path("/root/.openclaw/workspace")
CASES = WS / "data/adjustments/cases"
HEARTBEAT = WS / ".state/shipping_penalty_monitor/heartbeat.json"
STATE = WS / ".state/adjustments_registry_push.json"
URL = "https://salutemsolutions.info/api/adjustments/registry-sync"

STORES = {
    "salutem": {"storeId": "store1", "vps": "209.208.63.54"},
    "amzcommerce": {"storeId": "store3", "vps": "209.208.78.229"},
}

# Дата подачи кейса — из memory/shipping_adjustments_dispute_path.md.
# Новый кейс без даты получит дату первого импорта; дописать сюда при подаче.
FILED = {
    "salutem": {
        "22167316661": "2026-09-20",
        "22167069131": "2026-09-20",
        "22196683861": "2026-09-22",
        "22197250461": "2026-09-22",
        "22235365411": "2026-09-24",
        "22357089981": "2026-09-30",
    },
    "amzcommerce": {
        "22198202261": "2026-09-22",
        "22198660051": "2026-09-22",
        "22199016181": "2026-09-22",
        "22270543401": "2026-09-24",
        "22356228091": "2026-09-30",
    },
}

DISPUTABLE = {"STRONG", "CHECK"}


def token():
    tok = os.environ.get("JACKIE_API_TOKEN")
    if tok:
        return tok
    for line in open("/root/.openclaw/.env"):
        if line.startswith("JACKIE_API_TOKEN="):
            return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit("нет JACKIE_API_TOKEN")


def rows(path):
    if not path.exists():
        return []
    with open(path, newline="") as f:
        return list(csv.DictReader(f))


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def build(skey, cfg, hb):
    d = CASES / skey
    cases = []
    for r in rows(d / "queue.csv"):
        amount = num(r.get("amount_usd"))
        if not r.get("order_id") or amount is None or not r.get("case_id"):
            continue
        # Защита от смешения кабинетов: чужой VPS в строке — строку не шлём.
        if r.get("vps") and r["vps"] != cfg["vps"]:
            print(f"⚠️ {skey}: {r['order_id']} с чужим VPS {r['vps']} — пропущена", file=sys.stderr)
            continue
        first_case = r["case_id"].replace(",", ";").split(";")[0].strip()
        cases.append({
            "orderId": r["order_id"],
            "amount": amount,
            "caseId": r["case_id"],
            "status": r.get("status") or "FILED",
            "carrier": r.get("carrier") or None,
            "tracking": r.get("tracking") or None,
            "vps": r.get("vps") or cfg["vps"],
            "filedDate": FILED[skey].get(first_case),
            "summary": f"{r.get('class') or ''}: заявлено {r.get('declared') or '?'}, аудит {r.get('audited') or '?'}".strip(),
            "cls": r.get("class") or None,
            "declared": r.get("declared") or None,
            "audited": r.get("audited") or None,
        })

    penalties = []
    for r in rows(d / "penalties.csv"):
        amount = num(r.get("amount_usd"))
        if amount is None or not r.get("transaction_id"):
            continue
        penalties.append({
            "transactionId": r["transaction_id"],
            "orderId": r.get("order_id") or None,
            "date": r.get("date_et"),
            "amount": amount,
            "carrier": r.get("carrier") or None,
            "tracking": r.get("tracking") or None,
            "cls": r.get("class") or None,
            "disputable": r.get("disputable") or None,
            "reason": r.get("reason") or None,
            "declared": r.get("declared") or None,
            "audited": r.get("audited") or None,
            "labelPaid": num(r.get("label_paid_usd")),
            "carrierCharge": num(r.get("carrier_charge_usd")),
        })

    credits = []
    for r in rows(d / "credits.csv"):
        amount = num(r.get("amount_usd"))
        if amount is None or not r.get("transaction_id"):
            continue
        credits.append({
            "transactionId": r["transaction_id"],
            "date": r.get("date_et"),
            "amount": amount,
            "orderId": r.get("matched_order") or None,
            "kind": r.get("kind") or None,
        })

    runs = []
    st = (hb.get("stores") or {}).get(skey)
    if hb.get("started_et") and st is not None:
        runs.append({
            "job": "penalty-monitor",
            "startedAt": hb["started_et"],
            "finishedAt": hb.get("finished_et"),
            "ok": bool(st.get("ok")),
            "error": "; ".join(hb.get("errors") or []) or st.get("error"),
            "items": st.get("new") or 0,
        })
    return {"store": cfg["storeId"], "cases": cases, "penalties": penalties, "credits": credits, "runs": runs}


def post(body, tok):
    req = urllib.request.Request(
        URL,
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=280) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": f"HTTP {e.code}: {e.read().decode()[:300]}"}


def main():
    dry = "--dry-run" in sys.argv
    hb = json.loads(HEARTBEAT.read_text()) if HEARTBEAT.exists() else {}
    tok = None if dry else token()
    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    results, failed = {}, []
    for skey, cfg in STORES.items():
        body = build(skey, cfg, hb)
        if dry:
            results[skey] = {k: len(v) if isinstance(v, list) else v for k, v in body.items()}
            continue
        res = post(body, tok)
        ok = bool(res.get("ok"))
        if not ok:
            failed.append(f"{skey}: {res.get('error')}")
        # Свой heartbeat — отдельным вызовом, чтобы в модуле был виден и сбой моста.
        post({"store": cfg["storeId"], "runs": [{
            "job": "registry-sync",
            "startedAt": started,
            "finishedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "ok": ok,
            "error": None if ok else str(res.get("error"))[:900],
            "items": sum(len(body[k]) for k in ("cases", "penalties", "credits")),
        }]}, tok)
        results[skey] = res
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"at": started, "results": results}, ensure_ascii=False, indent=1))
    print(json.dumps(results, ensure_ascii=False, indent=1))
    if failed:
        print("ОШИБКА: " + " | ".join(failed), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
