# TikTok Shop ↔ Veeqo & SS Command Center Integration

> Status: Live (2026-12-06)
> Shop: Salutem Vita (`shop_id: 7495884234476784482`) · Veeqo Channel: `1013701` (`TikTok channel`, `type_code: custom_integration`)

## Why This Exists

Veeqo channel `1013701` (`TikTok channel`) is configured as `custom_integration` with no native order pull from TikTok Shop. Without an API bridge, new TikTok Shop orders never appeared in Veeqo, Procurement, Shipping Labels, or Sales Analytics.

## Architecture

### 1. Server Sync (`server:/root/.openclaw/workspace/scripts/`)

- **`tiktok_veeqo_import.py`** — Imports seller-fulfilled `AWAITING_SHIPMENT` TikTok Shop orders into Veeqo channel `1013701` (`delivery_method_id: 1971034`).
  - **One order, one POST, zero automatic retry:** exclusive per-order `flock` (`order_lock`), fsynced atomic JSON ledger in `/root/.openclaw/workspace/data/tiktok_veeqo_import/`, `allow_redirects=False`. On deterministic client 4xx (except 408/429), persists terminal `state: "rejected"` with allowlisted error code only (zero customer PII). On 429/408/5xx/timeout, retains `state: "posting"` so subsequent runs only reconcile via GET.
  - **Full-pagination SKU resolution:** paginates Veeqo `/products` across all pages (`page_size=100`) and disambiguates multi-product SKUs via TikTok channel `1013701` `channel_sellables` (`channel_product_remote_title` / `remote_title`), holding unresolved matches.
  - **Ship-By SLA:** Veeqo ignores `dispatch_date` on `custom_integration`, so the importer stores **only** TikTok's `rts_sla_time` in `due_date` (never `delivery_sla_time`).
- **`tiktok_veeqo_sync.py`** — Runs every 5 minutes via cron (`TIKTOK_VEEQO_SYNC` under `/usr/bin/flock -n /tmp/tiktok_veeqo_sync.lock`, log `/var/log/tiktok-veeqo-sync.log`):
  1. Imports missing `AWAITING_SHIPMENT` orders (fails closed on incomplete pagination).
  2. Cancels unshipped Veeqo copies if cancelled in TikTok Shop (inside `order_lock`).
  3. Pushes Veeqo tracking + carrier back to TikTok Shop (`POST /fulfillment/202309/orders/{order_id}/packages`) after the 10-minute void grace period, with pre-POST `pushPendingTracking` marker + GET reconciliation. Multi-package orders (`>1` allocation or distinct tracking) are held (`multiPackageHold: true`) for manual review.
- **`tiktok_sales.py` + `nan_shipping_service.py`** — Exposes zero-PII `POST /tiktok-sales` (proxied at `https://mcp.salutem.solutions/nan-shipping/tiktok-sales`, Bearer `JACKIE_API_TOKEN`) returning `{ id, number, date, total, status, paid, units }`. `UNPAID` orders stay in the list with `paid: false` so status reporting includes them while revenue/sales exclude them.

### 2. SS Command Center Integration (`ss-control-center/src/`)

- **Channel identity & normalization:** `lib/veeqo/normalize.ts` normalizes Veeqo channel `1013701` (`custom_integration` / `"TikTok channel"`) to canonical `type_code: "tiktok"`, `name: "TikTok Shop"`; `lib/sales/channel-identity.ts` maps channel `1013701` to `"tiktok"`.
- **Store filter:** `lib/store-filter/shopify.ts` exposes `{ id: "tiktok", name: "TikTok Shop", channel: "TikTok" }` so TikTok Shop appears in the global store selector.
- **Sales & Analytics (graceful degradation):** `lib/sales/tiktok.ts` (`readTikTokSalesSafe`, `isCountableTikTokSale`) isolates bridge outages across `/api/dashboard/sales`, `/api/dashboard/charts`, `/api/sales-overview`, and `/api/sales-overview/periods`. Healthy channels still return HTTP 200 while `unavailableChannels: ["tiktok"]` triggers partial/unavailable notices in `SalesCardsRow`, `DashboardCharts`, and `/analytics`.
- **Ship-By consistency:** `lib/shipping/ship-by.ts` (`resolveShipBy`, `pickProcurementShipBy`) uses `dispatch_date ?? due_date` for TikTok across Shipping Labels, Dashboard Fulfillment, and Procurement (never preferring Veeqo's `expected_dispatch_date` or `deliver_by`).
- **Procurement & Shipping Labels:** TikTok orders appear automatically via Veeqo channel `1013701`, with a dedicated `TikTok Shop` filter chip in Procurement and `tiktok` store filtering in Shipping Labels and Dashboard Fulfillment.
