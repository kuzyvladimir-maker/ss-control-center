#!/usr/bin/env python3
"""Сборка поштучных обращений в Amazon по shipping adjustment.

Amazon (кейс 22167069131, 21.09.2026) сам задал формат спора:
  "dispute it by contacting us with the order ID and the specific discrepancy
   you've identified, and we can escalate it for further review"

Значит — одно обращение = один заказ = одно конкретное расхождение.
Пачки отбиваются шаблонным отказом (проверено на кейсе 22167699051).

Источник данных: data/adjustments/audit_salutem.json (Seller Central event-details, read-only).
Выход: data/adjustments/cases/<store>/<orderId>.md + queue.csv

🔴 storeId обязателен. Каждый аккаунт подаётся из своего кабинета со своего VPS.
   Retailer Distributor исключён полностью — аккаунт заблокирован.
"""
import argparse
import csv
import json
import os
import sys

STORES = {
    "salutem": {
        "name": "Salutem Solutions LLC",
        "vps": "209.208.63.54",
        "email": "amazon@salutem.solutions",
        "audit": "data/adjustments/audit_salutem.json",
    },
    "amzcommerce": {
        "name": "AMZ Commerce LLC",
        "vps": "209.208.78.229",
        "email": "kezabaluev@gmail.com -> amz.commerce@salutem.solutions",
        "audit": "data/adjustments/audit_amzcommerce.json",
    },
}
BLOCKED = {"retailer", "retailerdistributor"}

# Классы, которые идут в спор. SCANNER_NOISE/MATCH/SURCHARGE_ONLY не спорим:
# +1 дюйм — это допуск сканера, а сурчарджи лечатся флагом Residential при покупке лейбла.
DISPUTABLE = {"GROSS_DIM", "GROSS_WEIGHT", "DISCREPANCY"}


def billable_lbs(l, w, h, weight_lbs, divisor=139.0):
    """Оплачиваемый вес = max(фактический, объёмный). Делитель FedEx/UPS для retail — 139."""
    if None in (l, w, h):
        return weight_lbs
    dim = (l * w * h) / divisor
    return max(weight_lbs or 0, dim)


def build_text(r, store):
    el, ew, eh = r["enteredDimL"], r["enteredDimW"], r["enteredDimH"]
    al, aw, ah = r["auditedDimL"], r["auditedDimW"], r["auditedDimH"]
    dec_w = r["declaredWeightLbs"]
    aud_w = r["auditedWeight"]

    # какая сторона поехала сильнее всего
    pairs = sorted(zip(sorted([el, ew, eh]), sorted([al, aw, ah])))
    worst = max(pairs, key=lambda p: (p[1] / p[0]) if p[0] else 0)
    dim_factor = (worst[1] / worst[0]) if worst[0] else 1.0
    w_factor = (aud_w / dec_w) if dec_w else 1.0

    if r["auditClass"] == "GROSS_DIM":
        claim = (
            f"One dimension of this package was recorded as {worst[1]:.0f} in where the actual "
            f"carton measures {worst[0]:.0f} in — a {dim_factor:.1f}x error. The other two sides "
            f"were captured correctly, which is not consistent with a genuine re-measurement."
        )
    elif r["auditClass"] == "GROSS_WEIGHT":
        claim = (
            f"The audited weight of {aud_w:g} lb is {w_factor:.1f}x the declared weight of "
            f"{dec_w:g} lb. The package contents cannot account for that difference."
        )
    else:
        claim = (
            f"The audited measurements ({al:g}x{aw:g}x{ah:g} in, {aud_w:g} lb) differ materially "
            f"from the declared ones ({el:g}x{ew:g}x{eh:g} in, {dec_w:g} lb)."
        )

    charges = "\n".join(
        f"  - {c['label']}: {'-' if c['amount'] < 0 else '+'}${abs(c['amount']):.2f}"
        for c in r.get("charges", [])
    )

    return f"""Subject: Shipping charge correction dispute — order {r['orderId']} (tracking {r['trackingNumber']})

Hello,

I am disputing a single shipping charge correction on order {r['orderId']}.

Order ID: {r['orderId']}
Tracking: {r['trackingNumber']} ({r['carrier']})
Transaction date: {r['transactionDate']}
Label already paid: ${r['amountAlreadyPaid']:.2f}
Additional amount charged: ${abs(r['transactionTotal']):.2f}

Declared at purchase: {el:g} x {ew:g} x {eh:g} in, {dec_w:g} lb
Carrier audited:      {al:g} x {aw:g} x {ah:g} in, {aud_w:g} lb

Specific discrepancy:
{claim}

Charge breakdown as shown in Transaction Details:
{charges}

We declare the true weight and the true dimensions of every shipment. These are stock
cartons with the size printed on the box, and the same carton ships every day without
a correction. Please escalate this transaction for further review and refund the
${abs(r['transactionTotal']):.2f} charge, or provide the carrier's re-measurement record
(scan image and reason code) supporting it.

Thank you,
{store['name']}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", required=True, help="salutem | amzcommerce")
    ap.add_argument("--min-amount", type=float, default=10.0,
                    help="порог по сумме списания для классов кроме GROSS_DIM")
    ap.add_argument("--out", default="data/adjustments/cases")
    args = ap.parse_args()

    key = args.store.lower().replace("_", "").replace("-", "")
    if key in BLOCKED:
        sys.exit("🔴 Retailer Distributor заблокирован — обращения по нему не подаются.")
    if key not in STORES:
        sys.exit(f"Неизвестный store: {args.store}. Доступны: {', '.join(STORES)}")
    store = STORES[key]

    if not os.path.exists(store["audit"]):
        sys.exit(f"Нет файла аудита {store['audit']} — сначала собрать его с VPS {store['vps']}.")

    rows = json.load(open(store["audit"]))
    queue = []
    for r in rows:
        cls = r.get("auditClass")
        if cls not in DISPUTABLE:
            continue
        amount = abs(r["transactionTotal"])
        if cls != "GROSS_DIM" and amount < args.min_amount:
            continue
        queue.append(r)

    queue.sort(key=lambda r: r["transactionTotal"])

    outdir = os.path.join(args.out, key)
    os.makedirs(outdir, exist_ok=True)
    for r in queue:
        path = os.path.join(outdir, f"{r['orderId']}.md")
        with open(path, "w") as f:
            f.write(build_text(r, store))

    with open(os.path.join(outdir, "queue.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["order_id", "date", "carrier", "class", "amount_usd", "tracking",
                    "declared", "audited", "store", "vps", "case_id", "status"])
        for r in queue:
            w.writerow([
                r["orderId"], r["transactionDate"], r["carrier"], r["auditClass"],
                f"{abs(r['transactionTotal']):.2f}", r["trackingNumber"],
                f"{r['enteredDimL']:g}x{r['enteredDimW']:g}x{r['enteredDimH']:g}/{r['declaredWeightLbs']:g}lb",
                f"{r['auditedDimL']:g}x{r['auditedDimW']:g}x{r['auditedDimH']:g}/{r['auditedWeight']:g}lb",
                store["name"], store["vps"], "", "PENDING",
            ])

    total = sum(abs(r["transactionTotal"]) for r in queue)
    print(f"{store['name']} (VPS {store['vps']}): {len(queue)} обращений на ${total:.2f}")
    print(f"→ {outdir}/")


if __name__ == "__main__":
    main()
