import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPackagingAction,
  emptyPackagingStore,
  PACKAGING_SUPPLY_CATALOG,
  parsePackagingStore,
  parseWholeQtyInput,
  serializePackagingStore,
  validatePackagingAction,
} from "../packaging-needs";

test("catalog defines all 5 packaging supplies in order (XS bag + S/M/L/XL coolers)", () => {
  assert.deepEqual(
    PACKAGING_SUPPLY_CATALOG.map((c) => c.code),
    ["XS", "S", "M", "L", "XL"],
  );
  assert.equal(PACKAGING_SUPPLY_CATALOG[0].kind, "bag");
  assert.equal(PACKAGING_SUPPLY_CATALOG[0].storeLabel, "Publix");
  for (const c of PACKAGING_SUPPLY_CATALOG.slice(1)) {
    assert.equal(c.kind, "cooler");
  }
});

test("set → bought_some → bought_all → restore increments revisions and preserves requested/remaining", () => {
  let store = emptyPackagingStore();
  const t1 = "2026-12-08T17:00:00.000Z";

  const setRes = applyPackagingAction(
    store,
    { code: "XS", action: "set", qty: 12, expectedItemRevision: 0 },
    t1,
  );
  assert.equal(setRes.ok, true);
  if (!setRes.ok) return;
  store = setRes.store;
  assert.equal(store.revision, 1);
  assert.deepEqual(store.items.XS, {
    requested: 12,
    remaining: 12,
    revision: 1,
    updatedAt: t1,
  });

  // Bought some (4 left)
  const partialRes = applyPackagingAction(
    store,
    { code: "XS", action: "bought_some", remaining: 4, expectedItemRevision: 1 },
    t1,
  );
  assert.equal(partialRes.ok, true);
  if (!partialRes.ok) return;
  store = partialRes.store;
  assert.equal(store.revision, 2);
  assert.deepEqual(store.items.XS, {
    requested: 12,
    remaining: 4,
    revision: 2,
    updatedAt: t1,
  });

  // Bought everything
  const boughtRes = applyPackagingAction(
    store,
    { code: "XS", action: "bought_all", expectedItemRevision: 2 },
    t1,
  );
  assert.equal(boughtRes.ok, true);
  if (!boughtRes.ok) return;
  store = boughtRes.store;
  assert.equal(store.revision, 3);
  assert.deepEqual(store.items.XS, {
    requested: 0,
    remaining: 0,
    revision: 3,
    updatedAt: t1,
  });

  // Undo restores previous state
  const undoRes = applyPackagingAction(
    store,
    { code: "XS", action: "restore", requested: 12, remaining: 4, expectedItemRevision: 3 },
    t1,
  );
  assert.equal(undoRes.ok, true);
  if (!undoRes.ok) return;
  assert.deepEqual(undoRes.item, {
    requested: 12,
    remaining: 4,
    revision: 4,
    updatedAt: t1,
  });
});

test("stale device expectedItemRevision triggers conflict instead of overwriting newer quantity", () => {
  const t1 = "2026-12-08T17:00:00.000Z";
  // Device A sets M = 3 (rev 1)
  const r1 = applyPackagingAction(emptyPackagingStore(), { code: "M", action: "set", qty: 3 }, t1);
  assert.equal(r1.ok, true);
  if (!r1.ok) return;
  // Device B updates M = 9 (rev 2)
  const r2 = applyPackagingAction(r1.store, { code: "M", action: "set", qty: 9, expectedItemRevision: 1 }, t1);
  assert.equal(r2.ok, true);
  if (!r2.ok) return;

  // Device A tries Bought everything using stale rev 1 -> MUST conflict!
  const stale = applyPackagingAction(
    r2.store,
    { code: "M", action: "bought_all", expectedItemRevision: 1 },
    t1,
  );
  assert.equal(stale.ok, false);
  if (stale.ok) return;
  assert.equal(stale.conflict, true);
  assert.equal(stale.store.items.M.remaining, 9);
});

test("bought_some rejects invalid remaining >= total or when no need active", () => {
  const empty = emptyPackagingStore();
  assert.equal(
    applyPackagingAction(empty, { code: "M", action: "bought_some", remaining: 2 }).ok,
    false,
  );
  const seeded = applyPackagingAction(empty, { code: "M", action: "set", qty: 5 });
  assert.equal(seeded.ok, true);
  if (!seeded.ok) return;
  assert.equal(
    applyPackagingAction(seeded.store, { code: "M", action: "bought_some", remaining: 5 }).ok,
    false,
  );
});

test("parsePackagingStore handles round-trip and malformed JSON safely", () => {
  const seeded = applyPackagingAction(
    emptyPackagingStore(),
    { code: "XL", action: "set", qty: 8 },
    "2026-12-08T17:10:00.000Z",
  );
  assert.equal(seeded.ok, true);
  if (!seeded.ok) return;
  const serialized = serializePackagingStore(seeded.store);
  const parsed = parsePackagingStore(serialized);
  assert.equal(parsed.revision, 1);
  assert.deepEqual(parsed.items.XL, {
    requested: 8,
    remaining: 8,
    revision: 1,
    updatedAt: "2026-12-08T17:10:00.000Z",
  });
  assert.deepEqual(parsePackagingStore("{bad json"), emptyPackagingStore());
  assert.deepEqual(parsePackagingStore(null), emptyPackagingStore());
});

test("parseWholeQtyInput rejects scientific notation (1e2), decimals, and non-digits", () => {
  assert.equal(parseWholeQtyInput("0"), 0);
  assert.equal(parseWholeQtyInput("25"), 25);
  assert.equal(parseWholeQtyInput(" 100 "), 100);
  assert.equal(parseWholeQtyInput("1e2"), null);
  assert.equal(parseWholeQtyInput("12.5"), null);
  assert.equal(parseWholeQtyInput("-3"), null);
  assert.equal(parseWholeQtyInput("12abc"), null);
  assert.equal(parseWholeQtyInput(""), null);
  assert.equal(parseWholeQtyInput("10000"), null);
});

test("validatePackagingAction rejects bad codes, decimals, negatives, and bad revisions", () => {
  assert.equal(validatePackagingAction({ code: "XXL", action: "set", qty: 5 }).ok, false);
  assert.equal(validatePackagingAction({ code: "S", action: "set", qty: -1 }).ok, false);
  assert.equal(validatePackagingAction({ code: "S", action: "set", qty: 2.5 }).ok, false);
  assert.equal(validatePackagingAction({ code: "S", action: "set", qty: 100000 }).ok, false);
  assert.equal(validatePackagingAction({ code: "S", action: "bought_some", remaining: 0 }).ok, false);
  assert.equal(
    validatePackagingAction({ code: "S", action: "bought_all", expectedItemRevision: -1 }).ok,
    false,
  );
  assert.equal(
    validatePackagingAction({ code: "XS", action: "set", qty: 0, expectedItemRevision: 0 }).ok,
    true,
  );
});
