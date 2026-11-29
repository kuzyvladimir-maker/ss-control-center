import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSavedBoxSize } from "../nan-saved-package";

test("read dimensions from saved box presets", () => {
  assert.deepEqual(parseSavedBoxSize("M"), { l: 13, w: 13, h: 15 });
  assert.deepEqual(parseSavedBoxSize("  xs  "), { l: 11, w: 6, h: 8 });
  assert.deepEqual(parseSavedBoxSize("12x12x6"), { l: 12, w: 12, h: 6 });
});

test("read custom dimensions using x or ×, including decimals", () => {
  assert.deepEqual(parseSavedBoxSize("11x6x8"), { l: 11, w: 6, h: 8 });
  assert.deepEqual(parseSavedBoxSize("11×6×8"), { l: 11, w: 6, h: 8 });
  assert.deepEqual(parseSavedBoxSize(" 11.5X6.25X8.75 "), { l: 11.5, w: 6.25, h: 8.75 });
});

test("reject absent, malformed, nonpositive and nonfinite box sizes", () => {
  for (const value of [
    undefined, null, "", "unknown", "11x6", "-11x6x8", "11x0x8", "11x6x0", "0x6x8",
    "11xInfinityx8", `${"9".repeat(309)}x6x8`,
  ]) {
    assert.equal(parseSavedBoxSize(value), null);
  }
});
