import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPdfFilename } from "../../shipping-label-files";
import { estimateNanEdd, summarizeNanOrderItems } from "../nan-product-summary";

const supplements = [
  ["Magnesium", "Magnesium", "Magnesium Calm Dietary Supplement Powder 70 Servings Pouch (245g)", "70 Servings Pouch (245g)"],
  ["Vit C", "Liposomal Vitamin C", "Liposomal Vitamin C Dietary Supplement Capsules 90 Capsules Bottle", "90 Capsules Bottle"],
  ["Vit D3-K2", "Vitamin D3 + K2 Spray", "Vitamin D3 and K2 Spray 2 fl oz (60ml) Spray Bottle", "2 fl oz (60ml) Spray Bottle"],
  ["Omega-3", "Omega-3 Krill Oil", "Omega 3 Krill Oil Dietary Supplement Softgels 60 Softgels Bottle", "60 Softgels Bottle"],
];

for (const [name, productTitle, title, variantTitle] of supplements) {
  test(`Shopify and Veeqo titles with serving sizes count as one ${name}`, () => {
    const expected = { label: name, totalUnits: 1, breakdown: [{ name, count: 1 }] };
    assert.deepEqual(summarizeNanOrderItems([{ productTitle, variantTitle }]), expected);
    assert.deepEqual(summarizeNanOrderItems([{ title }]), expected);
  });
}

test("single-product pack sizes multiply the ordered quantity", () => {
  for (const quantity of [1, 2]) {
    for (const pack of [2, 3, 4]) {
      assert.deepEqual(
        summarizeNanOrderItems([{ productTitle: "Magnesium", variantTitle: `${pack}-Pack Bundle`, quantity }]),
        { label: "Magnesium", totalUnits: quantity * pack, breakdown: [{ name: "Magnesium", count: quantity * pack }] },
      );
    }
  }
  assert.equal(summarizeNanOrderItems([{ title: "Magnesium 4-Pack Bundle" }]).totalUnits, 4);
});

test("pack counts also come from descriptive titles and SKU suffixes", () => {
  for (const variantTitle of ["Pack of 3", "Set of 3", "3 Bottles", "3 ct pack", "Bundle of 3", "x3"]) {
    assert.equal(summarizeNanOrderItems([{ productTitle: "Liposomal Vitamin C", variantTitle }]).totalUnits, 3);
  }
  for (const [sku, label] of [
    ["nan_mag_3pk", "Magnesium"],
    ["NAN-VIT-C-3PACK", "Vit C"],
    ["NAN-C-90-3PK", "Vit C"],
    ["NAN-D3-K2-3PK", "Vit D3-K2"],
    ["NAN-OMEGA-3PK", "Omega-3"],
  ]) {
    assert.deepEqual(summarizeNanOrderItems([{ sku }]), {
      label,
      totalUnits: 3,
      breakdown: [{ name: label, count: 3 }],
    });
  }
});

test("NAN order #1453 aggregates six lines in canonical order", () => {
  const [magnesium, vitaminC, vitaminD, omega] = supplements.map(([, , title]) => title);
  const summary = summarizeNanOrderItems(
    [vitaminC, magnesium, omega, vitaminD, vitaminD, magnesium].map((title) => ({ title, quantity: 1 })),
  );
  assert.deepEqual(summary, {
    label: "2x Magnesium + 1x Vit C + 2x Vit D3-K2 + 1x Omega-3",
    totalUnits: 6,
    breakdown: [
      { name: "Magnesium", count: 2 },
      { name: "Vit C", count: 1 },
      { name: "Vit D3-K2", count: 2 },
      { name: "Omega-3", count: 1 },
    ],
  });
  assert.equal(buildPdfFilename({
    edd: estimateNanEdd("2026-11-30", "4 дн."),
    deliveryBy: null,
    product: summary.label,
    qty: summary.totalUnits,
  }), "(EDD Dec 04 | DL N-A) 2x Magnesium + 1x Vit C + 2x Vit D3-K2 + 1x Omega-3 -- 6.pdf");
});

test("an all-four set adds one unit of each supplement per set", () => {
  for (const title of ["All-4-in-1", "Complete Wellness Bundle", "Family Set", "Magnesium Complete Daily Bundle"]) {
    for (const quantity of [1, 2]) {
      const summary = summarizeNanOrderItems([{ title, quantity }]);
      assert.equal(summary.totalUnits, 4 * quantity);
      assert.deepEqual(summary.breakdown, supplements.map(([name]) => ({ name, count: quantity })));
    }
  }
});

test("a named combination adds just its named products once per set", () => {
  const title = "Magnesium + Vitamin D3 K2 Bundle";
  assert.deepEqual(summarizeNanOrderItems([{ title, quantity: 1 }]), {
    label: "1x Magnesium + 1x Vit D3-K2",
    totalUnits: 2,
    breakdown: [{ name: "Magnesium", count: 1 }, { name: "Vit D3-K2", count: 1 }],
  });
  assert.equal(summarizeNanOrderItems([{ title, variantTitle: "2-Pack", quantity: 2 }]).totalUnits, 4);
});

test("future products use short safe names and aggregate after known supplements", () => {
  const summary = summarizeNanOrderItems([
    { title: 'Zinc / Balance: Dietary Supplement (100g) "2-Pack Bundle"', quantity: 2 },
    { title: "zinc balance", quantity: 1 },
    { title: "An Extra Long Name for a New Supplement Product" },
    { title: "Magnesium", quantity: 0 },
  ]);
  assert.deepEqual(summary.breakdown, [
    { name: "Magnesium", count: 1 },
    { name: "Zinc Balance", count: 5 },
    { name: "An Extra Long Name for a New Sup", count: 1 },
  ]);
  assert.equal(summary.totalUnits, 7);
  assert.doesNotMatch(summary.label, /[/\\:*?"<>|]/);
  assert.deepEqual(summarizeNanOrderItems([]), { label: "", totalUnits: 1, breakdown: [] });
});

test("EDD uses calendar days and the upper bound of a range", () => {
  assert.equal(estimateNanEdd("2026-11-30", "4 дн."), "2026-12-04");
  assert.equal(estimateNanEdd("2026-12-28", "3-5 days"), "2027-01-02");
  assert.equal(estimateNanEdd("2026-03-07", "2 days"), "2026-03-09");
  assert.equal(estimateNanEdd("2026-11-30", "4 d."), "2026-12-04");
  assert.equal(estimateNanEdd("2026-11-30", "4-5d"), "2026-12-05");
});

test("EDD rejects invalid dates and out-of-range or unclear ETAs", () => {
  for (const eta of [null, undefined, "", "not available", "0 days", "31 days", "3-31 days", "5-3 days", "24 hours"]) {
    assert.equal(estimateNanEdd("2026-11-30", eta), null);
  }
  assert.equal(estimateNanEdd("2026-02-30", "2 days"), null);
});
