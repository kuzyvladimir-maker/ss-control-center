# Cumulative receipts chart — implementation result

Implemented the owner's clarified primary view: one local SVG line with calendar-day X and cumulative confirmed received USD Y, zero baseline, 41 zero-receipt plateaus in the live 46-day series, date/daily/cumulative hover or tap readout, responsive axes, empty/single-point states. KPIs and ledger tables remain under a collapsed disclosure. No CDN or private-data network calls added.

## Aggregation and reconciliation

`cumulative_chart` uses the existing deduplicated, filtered credit ledger and classification. Approvals and carrier auto-refunds are excluded. `complete` and `undated_cents` explicitly flag when a dated line cannot reconcile to the canonical KPI. Existing matching/dedup and legacy `chart` remain unchanged.

Live `GET /api/summary` via temporary loopback preview, 2026-11-18:

| Scope | Canonical confirmed KPI | Last cumulative point | Auto-refunds, separate |
|---|---:|---:|---:|
| All stores | $1,196.28 | $1,196.28 (2026-11-13) | $66.57 |
| Salutem | $1,196.28 | $1,196.28 | $64.40 |
| Amzcommerce | $0.00 | no points | $2.17 |

All-store series: 2026-09-29 through 2026-11-13, 46 calendar days; `complete=true`, `undated_cents=0`; $1,163.33 of confirmed credit remains unlinked and is still included at the unfiltered store/all level.

## Verification

- `python3 -I -m unittest discover -s tests -q`: **51 tests, OK**; 3 new targeted chart tests cover dedup, date gaps, auto/approval exclusion, filtering, single/empty state, and missing source.
- Temporary loopback preview on port 18791 (terminated afterward): endpoint cumulative last point reconciled to 119628 cents. Chromium headless rendered SVG/readout and collapsed details at 1280px and 390px without frontend error. Screenshots: `review_artifacts/chart-1280.png`, `review_artifacts/chart-390.png`; DOM checked after final mobile-axis refinement.
- No deployment, tunnel, persistent service restart, or source-data mutation.

Caveats: `approvals.csv` is absent (approval KPI unknown); amzcommerce source files are stale. If future confirmed credits have no valid calendar date, the line will show an explicit undated amount and `complete=false` rather than silently fabricating a date.
