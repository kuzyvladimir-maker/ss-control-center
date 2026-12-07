import assert from "node:assert/strict";
import { test } from "node:test";
import { pickProcurementShipBy, resolveShipBy } from "../ship-by";
import { bucketForYmd } from "../own-deadline";
import { salesChannelKey } from "../../sales/channel-identity";
import { procurementShipByBucket } from "../../procurement/still-frozen";

test("Amazon's revised Pacific ship-by moves stale Veeqo orders out of Overdue", () => {
  const revised = new Date("2026-12-08T07:59:59Z");
  for (const dispatch_date of ["2026-12-03T07:59:59Z", "2026-12-05T07:59:59Z"]) {
    const { shipBy, estimated } = resolveShipBy({ dispatch_date }, "amazon", revised);
    assert.equal(shipBy, "2026-12-07");
    assert.equal(estimated, false);
    assert.equal(bucketForYmd(shipBy!, "2026-12-06"), "tomorrow");
    assert.equal(bucketForYmd(shipBy!, "2026-12-07"), "today");
    assert.equal(bucketForYmd(shipBy!, "2026-12-08"), "overdue");
  }
});

test("Amazon falls back to dispatch, never to its delivery date", () => {
  const dates = {
    dispatch_date: "2026-12-05T07:59:59Z",
    due_date: "2026-12-12T07:59:59Z",
    created_at: "2026-12-03T17:58:00Z",
  };
  assert.deepEqual(resolveShipBy(dates, "amazon"), { shipBy: "2026-12-04", estimated: false });
  assert.deepEqual(resolveShipBy({ ...dates, dispatch_date: null }, "amazon"), {
    shipBy: null, estimated: false,
  });
  assert.deepEqual(resolveShipBy(dates, "walmart", new Date("2026-12-08T07:59:59Z")), {
    shipBy: "2026-12-04", estimated: false,
  });
});

test("TikTok, Shopify (NAN Health), and Still Frozen enforce 1-business-day ship-by without relaxing stricter SLA", () => {
  // Sunday Dec 6 order with TikTok 2-day SLA (Dec 8) → tightened to 1 business day (Mon Dec 7)
  const ttSunday = {
    dispatch_date: null,
    due_date: "2026-12-09T07:59:59Z", // Dec 8 PT
    created_at: "2026-12-06T18:00:00Z", // Sun Dec 6 PT
  };
  assert.deepEqual(resolveShipBy(ttSunday, "tiktok"), {
    shipBy: "2026-12-07",
    estimated: true,
  });
  assert.equal(pickProcurementShipBy(ttSunday, "tiktok"), "2026-12-07");

  // If TikTok SLA is same-day (earlier than +1 business day), keep TikTok's stricter SLA
  // AND return bare Pacific YYYY-MM-DD in Procurement so ET/PT bucketing agrees with Dashboard.
  const ttStrict = {
    dispatch_date: "2026-12-09T07:59:59Z", // Tue Dec 8 PT (later)
    due_date: "2026-12-08T07:59:59Z", // Mon Dec 7 PT (stricter rts_sla_time)
    created_at: "2026-12-07T16:00:00Z", // Mon Dec 7 PT (+1 bday = Tue Dec 8)
  };
  assert.deepEqual(resolveShipBy(ttStrict, "tiktok"), {
    shipBy: "2026-12-07",
    estimated: false,
  });
  const procStrict = pickProcurementShipBy(ttStrict, "tiktok");
  assert.equal(procStrict, "2026-12-07");
  assert.equal(
    procurementShipByBucket(procStrict, new Date("2026-12-07T18:00:00Z")),
    "today",
  );
  // ET/PT rollover check: 10 PM PT Dec 7 = 1 AM ET Dec 8 (2026-12-08T06:00:00Z)
  // Must stay "today" in Procurement just like Shipping Dashboard's Pacific bucket.
  const latePtEarlyEt = new Date("2026-12-08T06:00:00Z");
  assert.equal(procurementShipByBucket(procStrict, latePtEarlyEt), "today");
  assert.equal(bucketForYmd(procStrict!, "2026-12-07"), "today");

  // Shopify / NAN Health / Still Frozen: +1 business day in Shipping & Procurement,
  // ignoring Veeqo expected_dispatch_date so all views agree.
  const shopifyFri = {
    created_at: "2026-12-04T18:00:00Z", // Fri Dec 4 PT → Mon Dec 7
    expected_dispatch_date: "2026-12-15T12:00:00Z",
  };
  for (const ch of ["shopify", "nan-health", "still-frozen"]) {
    assert.deepEqual(resolveShipBy(shopifyFri, ch), {
      shipBy: "2026-12-07",
      estimated: true,
    });
    assert.equal(pickProcurementShipBy(shopifyFri, ch), "2026-12-07");
  }

  // Walmart fallback when marketplace dates are absent stays unchanged (+2 calendar days).
  assert.deepEqual(resolveShipBy({ created_at: "2026-12-07T18:00:00Z" }, "walmart"), {
    shipBy: "2026-12-09",
    estimated: true,
  });

  // Channel identity recognizes any TikTok channel consistently.
  assert.equal(salesChannelKey({ id: 999999, type_code: "tiktok_shop", name: "Shop" }), "tiktok");
  assert.equal(salesChannelKey({ id: 999999, type_code: "custom_integration", name: "TikTok Shop" }), "tiktok");
});
