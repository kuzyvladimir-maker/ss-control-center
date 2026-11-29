import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalProductSortKey, compareOrdersByProduct } from "../product-sort";

function order(orderNumber: string, titles: string[], quantity = 1) {
  return { orderNumber, items: titles.map((productTitle) => ({ productTitle, quantity })) };
}

const magnesium = "Magnesium";
const vitaminC = "Vitamin C";
const vitaminD = "Vitamin D3 + K2";
const omega = "Omega-3";
const allProducts = [magnesium, vitaminC, vitaminD, omega];

test("the same four NAN products produce one key and sort together by order number", () => {
  const orders = [
    order("#1463", [omega, vitaminD, vitaminC, magnesium]),
    order("#1447", [magnesium]),
    order("#1459", [vitaminC, omega, magnesium, vitaminD]),
    order("#1448", [omega]),
    order("#1446", [vitaminD, magnesium, omega, vitaminC]),
  ];
  const keys = [orders[0], orders[2], orders[4]].map(({ items }) => canonicalProductSortKey(items));
  assert.equal(new Set(keys).size, 1);
  assert.deepEqual(orders.sort(compareOrdersByProduct).map(({ orderNumber }) => orderNumber), [
    "#1447", "#1446", "#1459", "#1463", "#1448",
  ]);
});

test("duplicate lines have the same key as a single line with the combined quantity", () => {
  const split = order("#1", [magnesium, magnesium]);
  const combined = order("#2", [magnesium], 2);
  assert.equal(canonicalProductSortKey(split.items), canonicalProductSortKey(combined.items));
});

test("orders with the same products group separately by quantity", () => {
  const oneEach = order("#2", allProducts);
  const twoEach = order("#1", allProducts, 2);
  assert.notEqual(canonicalProductSortKey(oneEach.items), canonicalProductSortKey(twoEach.items));

  const orders = [order("#4", allProducts, 2), oneEach, order("#3", allProducts), twoEach];
  assert.deepEqual(orders.sort(compareOrdersByProduct).map(({ orderNumber }) => orderNumber), [
    "#2", "#3", "#1", "#4",
  ]);
});

test("single-item orders sort alphabetically by title, then numerically by quantity", () => {
  const orders = [
    order("#1", [magnesium], 10),
    order("#2", [vitaminC]),
    order("#3", [magnesium], 2),
    order("#4", [omega]),
    order("#5", [magnesium]),
  ];
  assert.deepEqual(orders.sort(compareOrdersByProduct).map(({ orderNumber }) => orderNumber), [
    "#5", "#3", "#1", "#4", "#2",
  ]);
});
