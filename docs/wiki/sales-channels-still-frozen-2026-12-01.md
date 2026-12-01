---
title: Sales channels — Still Frozen and NAN Health on Dashboard and Sales Overview
type: decision-log
source: dashboard lane, commit a73dac783
privacy: internal
status: live
updated: 2026-12-01
---

# Sales channels: Still Frozen and NAN Health

## What changed (2026-12-01)
- Dashboard (`/`) and Sales Overview (`/analytics`) show **Amazon, Still Frozen, NAN Health** as separate branded channels (`ChannelMark`, `ChannelToggle` in `src/lib/channel-brands.tsx`, logos in `public/channels/`).
- Shopify brand identity comes **only from the Veeqo channel id** (`src/lib/sales/channel-identity.ts`): `1212612` → `still-frozen`, `775090` → `nan-health`. Never use display name or Shopify order number (unique only per shop).
- Still Frozen totals are read live from Shopify Admin through the server bridge `POST https://mcp.salutem.solutions/nan-shipping/still-frozen-sales` (`scripts/server/still_frozen_sales.py`, route in `nan_shipping_service.py`; no customer fields requested). Client: `src/lib/sales/still-frozen.ts`.
- Custom date ranges are inclusive Eastern days: `from=2026-11-29&to=2026-11-30` → `2026-11-29T05:00Z … 2026-12-01T04:59:59.999Z` (bug fixed: it used to shift a day back).

## Metric meaning
- Gross order total in shop USD, after discounts, including shipping and tax, before refunds. Cancelled orders excluded.
- **NAN Health is client fulfilment** — excluded from company sales; shown only when its channel is selected alone (`src/lib/sales/overview-scope.ts`).
- Shopify only returns the last 60 days of orders → older periods are flagged partial (`partialLastMonth`, `partialHistory`, `completeSince`).

## Verified on production (2026-12-01)
- Still Frozen 29–30 Nov: $228.91, 2 orders (#1004 $78.47, #1005 $150.44).
- All channels 29–30 Nov: $4,564.91 (Amazon $4,336 + Still Frozen $228.91).

## Ownership
- `/shipping` is the Shipping Labels lane; it consumes these keys (hyphenated: `still-frozen`, `nan-health`).
