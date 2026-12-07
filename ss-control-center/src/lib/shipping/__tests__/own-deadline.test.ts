import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addBusinessDaysYmd,
  addDaysYmd,
  bucketForYmd,
  isUsBusinessDayYmd,
  ownShipBy,
} from "../own-deadline";

test("our ship-by = placed date (Pacific) + 1 US business day", () => {
  // 2026-10-20 (Tue) 15:00 UTC = Tue Oct 20 in Pacific → ship by Wed Oct 21.
  assert.equal(ownShipBy("2026-10-20T15:00:00Z"), "2026-10-21");
  // 2026-10-21 03:00 UTC is still Tue Oct 20 evening in Pacific → Wed Oct 21.
  assert.equal(ownShipBy("2026-10-21T03:00:00Z"), "2026-10-21");
});

test("weekends and US federal holidays are skipped for 1-business-day ship-by", () => {
  // Fri Dec 4 → Mon Dec 7 (skips Sat/Sun)
  assert.equal(ownShipBy("2026-12-04T18:00:00Z"), "2026-12-07");
  // Sat Dec 5 / Sun Dec 6 → Mon Dec 7 (first business day after weekend payment)
  assert.equal(ownShipBy("2026-12-05T18:00:00Z"), "2026-12-07");
  assert.equal(ownShipBy("2026-12-06T18:00:00Z"), "2026-12-07");
  // Wed Nov 25 before Thanksgiving (Thu Nov 26) → Fri Nov 27
  assert.equal(isUsBusinessDayYmd("2026-11-26"), false);
  assert.equal(isUsBusinessDayYmd("2026-11-27"), true);
  assert.equal(addBusinessDaysYmd("2026-11-25", 1), "2026-11-27");
  // Thu Dec 24 before Christmas (Fri Dec 25) → Mon Dec 28
  assert.equal(isUsBusinessDayYmd("2026-12-25"), false);
  assert.equal(addBusinessDaysYmd("2026-12-24", 1), "2026-12-28");
});

test("month / year rollover", () => {
  assert.equal(addDaysYmd("2026-10-31", 2), "2026-11-02");
  assert.equal(addDaysYmd("2026-12-31", 2), "2027-01-02");
  // Thu Dec 31, 2026 → skips Fri Jan 1 (New Year's Day), Sat Jan 2, Sun Jan 3 → Mon Jan 4, 2027
  assert.equal(addBusinessDaysYmd("2026-12-31", 1), "2027-01-04");
});

test("missing or broken placement date → no deadline", () => {
  assert.equal(ownShipBy(null), null);
  assert.equal(ownShipBy(""), null);
  assert.equal(ownShipBy("not a date"), null);
});

test("buckets: the order surfaces on its deadline day", () => {
  const today = "2026-10-21";
  assert.equal(bucketForYmd("2026-10-20", today), "overdue");
  assert.equal(bucketForYmd("2026-10-21", today), "today");
  assert.equal(bucketForYmd("2026-10-22", today), "tomorrow");
  assert.equal(bucketForYmd("2026-10-23", today), "dayafter");
  assert.equal(bucketForYmd("2026-10-30", today), "later");
});
