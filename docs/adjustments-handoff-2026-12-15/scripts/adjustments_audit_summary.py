#!/usr/bin/env python3
"""Классификация разобранных списаний и сводка по классам."""
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AUDIT = ROOT / "data/adjustments/audit_salutem.json"
OUT = ROOT / "data/adjustments/audit_summary.md"

TO_LB = {"LB": 1.0, "LBS": 1.0, "OZ": 1 / 16.0, "KG": 2.20462}
SURCHARGE = re.compile(
    r"(Residential|Delivery Area|Super Rural|Address Correction|Fuel Surcharge"
    r"|Undeliverable|Other chargeback|Carrier Adjustment)", re.I)

CLASSES = ["MATCH", "SURCHARGE_ONLY", "SCANNER_NOISE", "DISCREPANCY",
           "GROSS_DIM", "GROSS_WEIGHT", "NO_AUDIT_DATA"]


def lbs(value, unit):
    if value is None:
        return None
    return value * TO_LB.get((unit or "LB").upper(), 1.0)


def classify(r):
    if r.get("error") or r.get("noAuditData"):
        return "NO_AUDIT_DATA"
    ed = [r.get("enteredDimL"), r.get("enteredDimW"), r.get("enteredDimH")]
    ad = [r.get("auditedDimL"), r.get("auditedDimW"), r.get("auditedDimH")]
    ew = lbs(r.get("enteredWeight"), r.get("enteredWeightUnit"))
    aw = lbs(r.get("auditedWeight"), r.get("auditedWeightUnit"))
    if any(v is None for v in ad) or aw is None or any(v is None for v in ed) or ew is None:
        return "NO_AUDIT_DATA"

    # перевозчик может переставить стороны местами — сравниваем отсортированные
    e, a = sorted(ed), sorted(ad)

    if any(av >= 2 * evv for av, evv in zip(a, e) if evv > 0):
        return "GROSS_DIM"
    if ew > 0 and aw >= 1.5 * ew:
        return "GROSS_WEIGHT"

    dims_equal = all(abs(av - evv) < 0.01 for av, evv in zip(a, e))
    weight_equal = abs(aw - ew) < 0.01
    if dims_equal and weight_equal:
        charges = r.get("charges") or []
        return "SURCHARGE_ONLY" if any(SURCHARGE.search(c["label"]) for c in charges) else "MATCH"

    noise_dims = all(av - evv <= 1.0 + 1e-9 for av, evv in zip(a, e))
    noise_weight = ew > 0 and abs(aw - ew) <= 0.10 * ew
    if noise_dims and noise_weight:
        return "SCANNER_NOISE"
    return "DISCREPANCY"


def main():
    rows = json.loads(AUDIT.read_text())
    counts, sums = Counter(), defaultdict(float)
    by_class = defaultdict(list)
    for r in rows:
        c = classify(r)
        r["auditClass"] = c
        counts[c] += 1
        sums[c] += r.get("transactionTotal") or 0.0
        by_class[c].append(r)
    AUDIT.write_text(json.dumps(rows, indent=1, ensure_ascii=False))

    total_sum = sum(sums.values())
    lines = [
        "# Аудит carrier-списаний Salutem Solutions — сводка по классам",
        "",
        "Источник: `data/adjustments/audit_salutem.json` (Seller Central "
        "`/payments/api/event-details`, только чтение, только аккаунт Salutem).",
        "Собрано: %d транзакций по %d заказам. Дата сборки: 2026-09-21." %
        (len(rows), len({r["orderId"] for r in rows})),
        "",
        "| Класс | Строк | Сумма, $ | Доля суммы |",
        "|---|---:|---:|---:|",
    ]
    for c in CLASSES:
        if not counts[c]:
            continue
        share = (sums[c] / total_sum * 100) if total_sum else 0
        lines.append("| %s | %d | %.2f | %.1f%% |" % (c, counts[c], sums[c], share))
    lines.append("| **Итого** | **%d** | **%.2f** | 100%% |" % (len(rows), total_sum))
    lines += [
        "",
        "## Правила классификации",
        "",
        "Стороны сравниваются отсортированными (перевозчик переставляет L/W/H). "
        "Вес приведён к фунтам: заявленный приходит в OZ, аудит — в LB.",
        "",
        "- **GROSS_DIM** — хотя бы одна сторона выросла в 2+ раза (проверяется первым).",
        "- **GROSS_WEIGHT** — вес вырос в 1.5+ раза.",
        "- **MATCH** — габариты и вес совпали, сурчарджей в начислении нет.",
        "- **SURCHARGE_ONLY** — габариты и вес совпали, начисление — сурчарджи "
        "(Residential, Delivery Area, Super Rural, Address Correction, Fuel и т.п.).",
        "- **SCANNER_NOISE** — каждая сторона выросла не более чем на дюйм и вес в пределах 10%.",
        "- **DISCREPANCY** — расхождение есть, но не грубое.",
        "- **NO_AUDIT_DATA** — в Seller Central по заказу нет транзакции Adjustment "
        "(в ленте только Billing/Refund), аудировать нечего.",
        "",
        "🔴 Все строки NO_AUDIT_DATA — с **положительной** суммой: это возвраты стоимости "
        "этикетки, попавшие в модуль списаний, а не начисления перевозчика. "
        "Сумма по аудированным классам (без NO_AUDIT_DATA) — %.2f $." %
        (total_sum - sums["NO_AUDIT_DATA"]),
        "",
        "## Топ-15 по размеру списания",
        "",
        "| Заказ | Класс | Заявлено | Аудит | Списание, $ |",
        "|---|---|---|---|---:|",
    ]
    top = sorted((r for r in rows if not r.get("error") and not r.get("noAuditData")),
                 key=lambda r: r.get("transactionTotal") or 0)[:15]
    for r in top:
        ed = "%gx%gx%g / %g lb" % (r["enteredDimL"], r["enteredDimW"], r["enteredDimH"],
                                   lbs(r["enteredWeight"], r["enteredWeightUnit"]))
        ad = "%gx%gx%g / %g lb" % (r["auditedDimL"], r["auditedDimW"], r["auditedDimH"],
                                   lbs(r["auditedWeight"], r["auditedWeightUnit"]))
        lines.append("| %s | %s | %s | %s | %.2f |" %
                     (r["orderId"], r["auditClass"], ed, ad, r["transactionTotal"]))
    lines.append("")
    OUT.write_text("\n".join(lines))
    for c in CLASSES:
        if counts[c]:
            print("%-16s %4d  %12.2f" % (c, counts[c], sums[c]))
    print("%-16s %4d  %12.2f -> %s" % ("TOTAL", len(rows), total_sum, OUT))


if __name__ == "__main__":
    main()
