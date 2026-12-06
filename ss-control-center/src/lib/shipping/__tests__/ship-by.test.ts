import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveShipBy } from "../ship-by";
import { bucketForYmd } from "../own-deadline";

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
