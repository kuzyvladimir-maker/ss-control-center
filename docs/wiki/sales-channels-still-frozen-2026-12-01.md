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

## Procurement: Still Frozen orders missing from Veeqo (2026-12-01, commit 27a0dc75c)
- Owner did not see #1005 in Procurement: Veeqo never imported it (absent in every status), and Procurement reads only Veeqo `awaiting_fulfillment`.
- Now `fetchProcurementCardsWithWarnings` also reads `/still-frozen-open-orders`; a PAID + UNFULFILLED order older than 30 min that Veeqo lacks in any status (`fetchOrdersInRange`) is returned as `missingInVeeqo` (`src/lib/procurement/still-frozen-missing.ts`) and shown read-only above the list: buy quantity = line qty × multipack, SF-DLV lines excluded, no "Bought" button (no Veeqo notes to write). Check failure → visible notice, never silent.
- Root cause of the failed Veeqo import (found 2026-12-01 16:30 ET): Veeqo keeps only the first 250 variants of each Shopify product, so delivery-code lines `SF-DLV-<state>-<code>` for 41 states + DC (42 of 49 regions) are unknown to it and those orders are never imported. Details and options: [[still-frozen-veeqo-import-gap]].

## Units metric
- Still Frozen `units` = quantity of product lines only; `SF-DLV-*` / `SF delivery code` lines excluded (Shopify `subtotalLineItemsQuantity` included them). 29–30 Nov: 2 units, revenue unchanged $228.91.

## Open owner decision: where to buy Still Frozen labels
- Amazon Buy Shipping / A-to-z protection applies only to Amazon orders — not to Shopify orders shipped via Veeqo.
- Shopify Shipping: up to $200 included insurance on eligible US labels (Grow+ plan with Shopify Payments; UPS/USPS services up to $100); claims via Shopify/Shipsurance.
- Spoilage from delay is generally not covered by carriers for perishables.
- **Correction (2026-12-01 10:55 ET):** Still Frozen is on the Shopify **Basic** plan (Admin API `shop.plan.displayName`), so the $200 included Shopify insurance does NOT apply. Veeqo and Shopify Shipping then give the same base carrier coverage; the earlier recommendation "buy via Shopify" was withdrawn.
- Owner's words (2026-12-01, given before the correction): «Мы делаем тогда синхронизацию и интеграцию нашего Шупифай в наш командный центр». Shown the corrected fact and asked to confirm: keep Veeqo (live today) vs build Shopify-admin buying like NAN (browser automation, needs a Still Frozen admin session, no extra insurance on Basic).
- #1005 Veeqo import: Jackie asked (group ss-control-center, 2026-12-01 10:54 ET) to find the cause and re-import via Veeqo's own import — never create it manually (duplicate risk).

## Cancelled orders share no base with sales (2026-12-01, commit 1bf76e70f)
- Sales Overview counted cancelled orders in Orders / Units / Avg order (not in revenue); the Dashboard excludes them. CMO found Still Frozen Last month 3/3, $76.30 vs Dashboard 2 orders.
- Now both `summarize` functions (`/api/sales-overview`, `/periods`) and the channel/store/daily counters use non-cancelled orders only; cancelled orders stay in the orders list and in `cancelled`.
- Live check: Still Frozen Nov = $228.91 · 2 orders · 2 units · AOV $114.46 · 1 cancelled (#1003), equal to Dashboard.
- Known remaining difference (owner decision, not changed): Sales Overview also includes Veeqo-only channels (eBay, Amazon FBA, Direct) that the Dashboard does not show — Nov all channels $53,526.76/611 vs $53,386.23/605.
