#!/usr/bin/env python3
"""Сборка ПАКЕТНОГО обращения по одному классу дефекта.

Формула подтверждена фактом: кейс 22167316661 признан Amazon валидным именно
как паттерн (один класс дефекта + данные их собственного аудита + CSV).
Поштучные обращения (adjustments_case_builder.py) остаются для единичных
крупных строк.

Запуск:
  python3 scripts/adjustments_batch_case.py --store amzcommerce --klass GROSS_WEIGHT
  python3 scripts/adjustments_batch_case.py --store salutem --klass DISCREPANCY --min-amount 10
"""
import argparse
import csv
import json
import os

STORES = {
    "salutem": {
        "audit": "data/adjustments/audit_salutem.json",
        "legal": "Salutem Solutions LLC",
        "vps": "209.208.63.54",
        "email": "amazon@salutem.solutions",
    },
    "amzcommerce": {
        "audit": "data/adjustments/audit_amzcommerce.json",
        "legal": "AMZ Commerce LLC",
        "vps": "209.208.78.229",
        "email": "amz.commerce@salutem.solutions",
    },
    # Retailer Distributor заблокирован — подача запрещена навсегда.
}

CLASS_TEXT = {
    "GROSS_WEIGHT": (
        "Carrier-audited weight anomaly with matching dimensions",
        "In every transaction listed below the carrier's audited dimensions match the "
        "dimensions we declared at label purchase within one inch per side (sides compared "
        "as a set, since carriers reorder length/width/height), while the audited weight is 1.5x to "
        "{maxratio:.1f}x higher than the declared weight. A package cannot gain weight in "
        "transit while keeping its exact size. This pattern is consistent with a "
        "measurement error rather than a genuine re-weigh.",
    ),
    "GROSS_DIM": (
        "Carrier-audited dimension anomaly on stock cartons",
        "In every transaction listed below exactly one dimension is recorded as at least "
        "twice the declared value, while the other two sides are captured correctly. "
        "These are stock cartons with the size printed on the box. This pattern is "
        "consistent with a measurement error rather than a genuine oversize package.",
    ),
    "DISCREPANCY": (
        "Shipping charge corrections without a supporting re-measurement record",
        "In every transaction listed below the carrier's audited measurements differ from "
        "the values we declared at label purchase, but the difference is not explained by "
        "any change in packaging on our side: the same stock cartons ship every day "
        "without a correction.",
    ),
}

PRECEDENT = (
    "This request follows the same pattern as case 22167316661, in which Amazon reviewed "
    "our declared values against the carrier's records and concluded that the pattern was "
    "\"consistent with a measurement error rather than a genuine oversize package\" and "
    "that our dispute was valid, escalating it to the Seller Shipping Business Team."
)


def dims_close(row):
    """Каждая сторона аудита отличается от заявленной не более чем на дюйм."""
    dec = sorted(
        v for v in (row.get("enteredDimL"), row.get("enteredDimW"), row.get("enteredDimH")) if v
    )
    aud = sorted(
        v for v in (row.get("auditedDimL"), row.get("auditedDimW"), row.get("auditedDimH")) if v
    )
    if len(dec) != 3 or len(aud) != 3:
        return False
    return all(abs(a - d) <= 1.0 for d, a in zip(dec, aud))


def lbs(row):
    w = row.get("enteredWeight") or 0
    return w / 16.0 if row.get("enteredWeightUnit") == "OZ" else w


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", required=True, choices=sorted(STORES))
    ap.add_argument("--klass", required=True, choices=sorted(CLASS_TEXT))
    ap.add_argument("--min-amount", type=float, default=0.0)
    args = ap.parse_args()

    cfg = STORES[args.store]
    rows = [
        r
        for r in json.load(open(cfg["audit"]))
        if r.get("auditClass") == args.klass
        and abs(r.get("transactionTotal") or 0) >= args.min_amount
    ]
    if args.klass == "GROSS_WEIGHT":
        # В обращении утверждается, что габариты совпали. Классификатор ставит
        # GROSS_WEIGHT по весу раньше проверки сторон, поэтому строки с реально
        # расходящимися габаритами отсюда выбрасываются — иначе в письме будет ложь.
        rows = [r for r in rows if dims_close(r)]
    if not rows:
        raise SystemExit("нет строк под фильтр — обращение не собирается")

    rows.sort(key=lambda r: r.get("transactionTotal") or 0)
    total = sum(r["transactionTotal"] for r in rows)

    ratios = []
    for r in rows:
        dw, aw = lbs(r), r.get("auditedWeight") or 0
        if dw:
            ratios.append(aw / dw)
    maxratio = max(ratios) if ratios else 0

    slug = f"{args.store}_{args.klass.lower()}_{len(rows)}"
    csv_path = f"media/dispute_{slug}.csv"
    os.makedirs("media", exist_ok=True)
    with open(csv_path, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(
            [
                "Order ID", "Tracking", "Carrier", "Transaction date",
                "Declared L", "Declared W", "Declared H", "Declared weight (lb)",
                "Audited L", "Audited W", "Audited H", "Audited weight (lb)",
                "Label already paid ($)", "Additional charge ($)",
            ]
        )
        for r in rows:
            w.writerow(
                [
                    r["orderId"], r.get("trackingNumber", ""), r.get("carrier", ""),
                    r.get("transactionDate", ""),
                    r.get("enteredDimL"), r.get("enteredDimW"), r.get("enteredDimH"),
                    round(lbs(r), 2),
                    r.get("auditedDimL"), r.get("auditedDimW"), r.get("auditedDimH"),
                    r.get("auditedWeight"),
                    r.get("amountAlreadyPaid"), r.get("transactionTotal"),
                ]
            )

    title, body = CLASS_TEXT[args.klass]
    worst = rows[:5]
    lines = [
        f"Subject: {title} — {len(rows)} Buy Shipping transactions, ${abs(total):.2f}",
        "",
        "Hello,",
        "",
        f"We are disputing {len(rows)} shipping charge corrections applied to Amazon Buy "
        f"Shipping labels on this selling account, totalling ${abs(total):.2f}.",
        "",
        body.format(maxratio=maxratio),
        "",
        "Most extreme examples (full list attached as CSV):",
    ]
    for r in worst:
        lines.append(
            f"  - {r['orderId']} ({r.get('carrier','')} {r.get('trackingNumber','')}): "
            f"declared {r.get('enteredDimL')}x{r.get('enteredDimW')}x{r.get('enteredDimH')} in, "
            f"{lbs(r):.1f} lb -> audited {r.get('auditedDimL')}x{r.get('auditedDimW')}x"
            f"{r.get('auditedDimH')} in, {r.get('auditedWeight')} lb; charged "
            f"${abs(r['transactionTotal']):.2f}"
        )
    lines += [
        "",
        "All figures above are taken from Amazon's own Payments > Transaction Details "
        "pages (Customer Entered Dimensions vs Carrier Audited Dimensions).",
        "",
        # 🔴 Номер кейса другого селлер-аккаунта в обращении = добровольная
        # related-связка. Прецедент цитируется только внутри своего аккаунта.
        PRECEDENT if args.store == "salutem" else
        "A package cannot change its measured size or weight between the label purchase "
        "and the carrier scan when the packaging is unchanged; we ask for the underlying "
        "carrier record rather than a policy restatement.",
        "",
        f"We ask you to review these {len(rows)} transactions and refund the "
        f"${abs(total):.2f} charged, or provide the carrier's re-measurement record "
        "(scan image and reason code) for each transaction.",
        "",
        "Thank you,",
        cfg["legal"],
    ]

    out_dir = f"data/adjustments/cases/{args.store}"
    os.makedirs(out_dir, exist_ok=True)
    out_path = f"{out_dir}/BATCH-{args.klass}.md"
    open(out_path, "w").write("\n".join(lines) + "\n")

    print(f"{cfg['legal']} | VPS {cfg['vps']} | email {cfg['email']}")
    print(f"класс {args.klass}: {len(rows)} строк, ${abs(total):.2f}")
    print(f"текст  -> {out_path}")
    print(f"CSV    -> {csv_path}")


if __name__ == "__main__":
    main()
