# E-Commerce Research Triage `[CC]` & `[SF+CC]` (2026-12-06)

> **Source:** Overnight e-commerce research by Jackie (`02.10–06.12.2026`, `server:/root/.openclaw/workspace/wiki/learning/research/2026-12-06-ecommerce-compilation-oct-dec.md`), handed off from Still Frozen General & Tech HQ (`bcad49e5-87ee-4511-acb0-20e683bbf056`).
> **Audit status:** Primary-source verification + SS Command Center codebase audit completed `2026-12-06`.

---

## 1. Key Corrections & Codebase Audit Findings (Done 2026-12-06)

| Item | Initial Status | Verified Reality in SS Command Center | Action Needed |
|---|---|---|---|
| **SP-API Settlement V2 (11.11)** | Check scripts | **✅ ALREADY COMPLIANT.** Amazon deprecated `GET_V2_SETTLEMENT_REPORT_DATA_XML` and v1 `FLAT_FILE`; `GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2` is the active replacement. All SSCC routes (`settlement-reports.ts`, `adjustments-amazon`, `payouts.ts`, `settlement-sync`) and server scripts (`fetch_settlements.py`, `amz_label_costs.py`) already use `FLAT_FILE_V2` + Finances API. | None (closed). |
| **LabelsBank / Label Integrity** | Official channels only | **✅ ALREADY COMPLIANT.** SSCC buys labels exclusively via Veeqo / Amazon Buy Shipping / Shopify (`src/app/api/shipping/buy/route.ts`, `nan-buy`). | None (closed). |
| **Walmart Approved Carriers (13.10)** | Check carriers | **✅ COMPLIANT.** SSCC ships Walmart orders exclusively via UPS, USPS, and FedEx through Veeqo (all official approved carriers). | Monitor only. |
| **Amazon Ads Legacy Reporting** | `~` 17.12 read-only | **🔄 DATE SHIFTED (✔ primary docs).** Amazon moved legacy Sponsored Ads / DVA reporting read-only date from Dec 17, 2026 to **Jan 18, 2027**; permanent shutdown & deletion stays **Jan 31, 2027**. | Still export 24-mo CSVs + run Unified Reporting migration in Dec. |
| **Amazon EUDR (30.12)** | `~` EU shipments | **N/A for US-only operations.** Applies only to EU-bound goods containing cattle, cocoa, coffee, palm oil, rubber, soy, or wood. | Skip unless EU expansion opens. |
| **Inactivity Clocks** | Walmart 455d / TikTok 350d | **✅ ACTIVE.** Both Walmart and TikTok Shop US (`7495884234476784482`, synced today) have live recent orders. | Keep monitored. |

---

## 2. Verified Actionable Deadlines (`[CC]` & `[SF+CC]`)

### 🔴 Immediate (Next 2 Weeks)
1. **08–09.12.2026 — Fed Rate Decision (✔):** Market pricing +25 bps (3.75–4.00% → 4.00–4.25%). Review credit-line cost sensitivity and maintain working-capital liquidity reserve (Owner / Finance).
2. **18.12.2026 — Amazon US FBM Returns (✔ confirmed via `amazon.com`):**
   - **Rule:** All domestic US FBM returns (except heavy/bulky) require either a **prepaid return shipping label uploaded directly in Manage Seller-Fulfilled Returns** (Buyer-Seller Messaging does NOT satisfy it) OR a **full returnless refund** within **7 calendar days** (weekends/holidays included). Otherwise Amazon auto-refunds from seller funds.
   - **Next steps:**
     - Audit `Manage Seller-Fulfilled Returns` settings on each of the 5 Amazon accounts (strictly from each account's VPS).
     - Define low-price returnless-refund threshold per SKU vs prepaid return label cost.
     - Optional SSCC engineering follow-up: surface open FBM return requests with a 7-day countdown inside Customer Hub / Dashboard.
3. **Immediately (active since 02.11.2026) — Amazon $1M Liability Insurance & Account Health (✔):**
   - Ingestibles (supplements / food) require verified $1M commercial liability insurance under enhanced safety rules.
   - Verify policy upload status + Account Health across all 5 Amazon accounts (from each account's VPS), plus check main ASINs for image hijacking.

### 🟠 Late December 2026
4. **By 31.12.2026 — Amazon Seller Assistant Quick Plus (✔):** Free 12-month Quick Plus claim for primary account owners — verify eligibility from each account's VPS.
5. **December (ahead of 18.01 / 31.01.2027) — Amazon Ads & Business Reports Export (✔):** Export 24 months of Sponsored Ads / DVA CSVs (SKU, campaign, search term) + Business Reports and run the Unified Reporting migration banner before Jan 18 read-only / Jan 31 permanent deletion.
6. **December (`[SF+CC]`) — AI-Readiness for Top 10–20 SKUs (✔):** Prepare structured machine-readable attributes (exact ingredients/supplement facts, pack count, delivery window, return terms) aligned with **Product Truth Platform** and **Walmart Agent Profiles / MCP Gateway**.

### 🟡 January–February 2027
7. **11.01.2027 — Amazon Branded-Packaging Bundle Policy (✔ confirmed via `amazon.com`):**
   - Custom multi-brand/repackaged bundles under one ASIN must be manufacturer-packaged unless in an **exempt gifting browse node**, covered by a brand **Letter of Authorization (LOA)**, or built as a **Virtual Bundle** (30-day grace on Account Health notice).
   - **Next step:** Audit all active Amazon bundle ASINs to verify gifting browse node eligibility or LOA documentation.
8. **15.01.2027 & 01.02.2027 — Amazon FBA Fee Changes (✔ primary-source re-verified 08.12 via `amazon.com` / `aboutamazon.com`):**
   - **15.01.2027:** Avg **+$0.19/unit** FBA fulfillment fee increase (small standard: +$0.20 `<$10`, +$0.40 `$10–$50`, +$0.70 `>$50`; large standard: +$0.12 `$10–$50`, +$0.47 `>$50`); Low-Price FBA narrowed; Returns Processing Fees aligned (Apparel/Shoes Jan 15, other high-return categories Feb 1). **Correction (08.12):** the April 2026 **fuel & logistics surcharge remains in effect** (only holiday peak fees end mid-January).
   - **01.02.2027:** Storage utilization surcharge eliminated; aged inventory surcharge merged into a single age-based monthly storage rate (`< 6 months` turnover = flat/lower; `> 6 months` = higher unified rate); low-inventory fee shifts off trailing 30/90-day sales.
   - **Next step (FBA SKUs only — FBM unaffected):** Open *Profit Analytics → Fee Change Comparison* in Seller Central (from each account's VPS), recalculate net margin per FBA ASIN (ads/returns/storage), and flag `60–90+` day / `> 6 mo` aging stock.
9. **17.01.2027 — USPS +20% APV Repricing Fee (✔ USPS PRC Docket `CP2027-1`, pending final PRC approval):**
   - Shortpaid weight/dims via USPS APV incur postage difference **+ 20% fee** (and overpayments lose 20% of refunds); expanded Weight & Dimension Noncompliance Fee + ~5.9% average rate increase.
   - **Next step:** Run packed-box weight/dimension audit in SSCC (`auditedWeight` / `auditedDims`) across all active USPS SKUs, prioritizing frozen/chilled and multi-packs.
10. **January 2027 — Walmart Item-Level Return Rate Enforcement (✔ primary-source re-verified 08.12 via `walmart.com`):**
    - Seller-accountable returns (`defective`, `damaged`, `incorrect`, `arrived late`) over a rolling 60-day window (account thresholds `<= 6%` new / `<= 9%` resold) can trigger **SKU-level warnings or temporary unpublish** even when account averages are healthy (WFS exempt; seller-fulfilled targeted). Return policy exemptions also remove the Walmart+ badge (since 19.10).
    - **SSCC codebase audit (08.12):** `walmartPerformanceSnapshot` currently tracks **account-level** `returns` only (latest snapshot `2026-12-04`: `value: 0`, `threshold: 6`, `status: NOT_AVAILABLE`) and SSCC has no `/v3/returns` SKU-level sync yet.
    - **Next steps:** Pull `Seller Center → Returns → View returns insight`, audit high-return SKUs (fix listings/packaging/kitting, pause ads on loss-making SKUs), and consider adding a read-only Walmart SKU-level returns monitor in SSCC ahead of Jan 2027.
11. **31.01.2027 — Amazon Holiday Returns Window (✔):** Purchases Nov 1–Dec 31 remain returnable through Jan 31 — keep cash reserve (supplements are non-restockable).
