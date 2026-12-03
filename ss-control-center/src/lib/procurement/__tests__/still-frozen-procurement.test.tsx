import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StillFrozenOrderDetails } from "@/lib/still-frozen/order";
import {
  buildProcurementCards,
  buildProcurementCardsFromOrders,
  type VeeqoOrder,
} from "@/lib/veeqo/orders-procurement";
import { applyProcurementAction } from "@/lib/procurement/order-state-update";
import {
  allLinesBoughtInNotes,
  isOrderProcurementPlaced,
  isProcurementPlaced,
  procurementPlacedSource,
  resolveProcurementPlacedSource,
} from "@/lib/procurement/placed";
import { shouldIncludeOrderInProcurement } from "@/lib/procurement/filter-rules";
import {
  formatStillFrozenCalendarDate,
  parseStillFrozenVariantPack,
  procurementShipByBucket,
  resolveRemainingPhysicalUnits,
  resolveTotalPhysicalUnits,
} from "@/lib/procurement/still-frozen";
import {
  ProcurementList,
  type ProcurementOrderCard,
} from "@/app/procurement/components/ProcurementList";

const NOW_NOV_29_ET = new Date("2026-11-29T17:00:00.000Z"); // 12:00 EST

function makeStillFrozen1004Details(
  overrides: Partial<StillFrozenOrderDetails> = {},
): StillFrozenOrderDetails {
  return {
    gift: true,
    hidePrices: true,
    giftNote: "Enjoy!",
    from: "Alex",
    shipDate: "2026-12-09",
    arrivalDate: "2026-12-11",
    arrivalDay: "Friday, Dec 11, 2026",
    lines: [
      {
        id: "9001",
        sku: "SF-14653909-S",
        variantTitle: "Multipack of 3",
        productType: "Frozen Dessert",
        title: "Artisan Gelato Pint",
      },
      {
        id: "9002",
        sku: "SF-DLV-COOLER",
        variantTitle: "Default Title",
        productType: "SF delivery code",
        title: "Insulated Cooler & Dry Ice",
      },
    ],
    ...overrides,
  };
}

function makeStillFrozen1004VeeqoOrder(
  overrides: Record<string, unknown> = {},
): VeeqoOrder {
  return {
    id: 2300001004,
    number: "#1004",
    status: "awaiting_fulfillment",
    channel: { id: 1212612, type_code: "shopify", name: "Still Frozen" },
    customer: { full_name: "Jane Buyer" },
    dispatch_date: "2026-11-29T23:59:59.000Z",
    total_price: "64.99",
    currency_code: "USD",
    tags: [],
    employee_notes: [],
    line_items: [
      {
        id: 5001,
        remote_id: "9001",
        quantity: 1,
        sellable: {
          sku_code: "SF-14653909-S",
          product_title: "Artisan Gelato Pint",
          title: "Default Title",
          product: { id: 701, title: "Artisan Gelato Pint" },
        },
      },
      {
        id: 5002,
        remote_id: "9002",
        quantity: 1,
        sellable: {
          sku_code: "SF-DLV-COOLER",
          product_title: "Insulated Cooler & Dry Ice",
          title: "Default Title",
          product: { id: 702, title: "Insulated Cooler & Dry Ice" },
        },
      },
    ],
    ...overrides,
  } as unknown as VeeqoOrder;
}

function makeAmazonOrder(
  id = 990001,
  number = "114-0000001-0000001",
  sku = "AMZ-SKU-1",
  title = "Del Monte Peaches Sliced 8.5 oz (Pack of 6)",
  qty = 1,
): VeeqoOrder {
  return {
    id,
    number,
    status: "awaiting_fulfillment",
    channel: { id: 101, type_code: "amazon", name: "Salutem Solutions" },
    customer: { full_name: "Amazon Customer" },
    dispatch_date: "2026-11-30T06:59:59.000Z",
    tags: [],
    employee_notes: [],
    line_items: [
      {
        id: 8801,
        quantity: qty,
        sellable: {
          sku_code: sku,
          product_title: title,
          product: { id: 301, title },
        },
      },
    ],
  } as unknown as VeeqoOrder;
}

function renderListHtml(cards: ProcurementOrderCard[]): string {
  return renderToStaticMarkup(
    <ProcurementList
      cards={cards}
      onAction={async () => ({ ok: true })}
    />,
  );
}

test("Order #1004 replay before Placed: 1 procurable line SF-14653909-S, Buy 3 (not 1), virtual cooler excluded, deferred Ship date & Arrival shown", async () => {
  const veeqoOrder = makeStillFrozen1004VeeqoOrder();
  const details = makeStillFrozen1004Details();

  const { cards, warnings } = await buildProcurementCardsFromOrders(
    [veeqoOrder],
    {
      loadStillFrozenOrder: async () => details,
      now: NOW_NOV_29_ET,
    },
  );

  assert.equal(warnings.length, 0);
  assert.equal(cards.length, 1);

  const card = cards[0]!;
  assert.equal(card.sku, "SF-14653909-S");
  assert.equal(card.quantityOrdered, 1);
  assert.deepEqual(card.packSize, { size: 3, label: "Multipack of 3" });
  assert.equal(card.totalPhysical, 3);
  assert.equal(card.remaining, 3);
  assert.equal(card.shipBy, "2026-12-09");
  assert.deepEqual(card.stillFrozen, {
    shipDate: "2026-12-09",
    deferredShipDate: true,
    arrivalDate: "2026-12-11",
    arrivalDay: "Friday, Dec 11, 2026",
    variantTitle: "Multipack of 3",
  });

  const html = renderListHtml(cards);
  assert.match(html, /#1004/);
  assert.doesNotMatch(html, /##1004/);
  assert.match(html, /SF-14653909-S/);
  assert.match(html, /Buy:\s*3 pcs/);
  assert.doesNotMatch(html, /Buy:\s*1 pcs/);
  assert.match(html, /Multipack of 3/);
  assert.match(html, /Deferred ship date:\s*2026-12-09 \(Wed, Dec 9\) ET/);
  assert.match(html, /Arrival:\s*Friday, Dec 11, 2026/);
  assert.doesNotMatch(html, /SF-DLV-COOLER/);
  assert.doesNotMatch(html, /Insulated Cooler/);
  assert.doesNotMatch(html, /items in the order/);
});

test("qty > 1 multiplies N × order quantity cleanly", async () => {
  const veeqoOrder = makeStillFrozen1004VeeqoOrder({
    line_items: [
      {
        id: 5001,
        remote_id: "9001",
        quantity: 2,
        sellable: {
          sku_code: "SF-14653909-S",
          product_title: "Artisan Gelato Pint",
          product: { id: 701 },
        },
      },
      {
        id: 5002,
        remote_id: "9002",
        quantity: 1,
        sellable: {
          sku_code: "SF-DLV-COOLER",
          product_title: "Insulated Cooler & Dry Ice",
          product: { id: 702 },
        },
      },
    ],
  });

  const { cards, warnings } = await buildProcurementCardsFromOrders(
    [veeqoOrder],
    {
      loadStillFrozenOrder: async () => makeStillFrozen1004Details(),
      now: NOW_NOV_29_ET,
    },
  );

  assert.equal(warnings.length, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.quantityOrdered, 2);
  assert.equal(cards[0]!.totalPhysical, 6);
  assert.equal(cards[0]!.remaining, 6);

  const html = renderListHtml(cards);
  assert.match(html, /Buy:\s*6 pcs/);
  assert.match(html, /Multipack of 3/);
});

test("no double multiplication when productTitle also mentions pack / multipack / boxes", async () => {
  const details = makeStillFrozen1004Details({
    lines: [
      {
        id: "9001",
        sku: "SF-14653909-S",
        variantTitle: "Multipack of 3",
        productType: "Frozen Dessert",
        title: "Artisan Gelato Pint, 10 ct (Pack of 3) — Multipack of 3",
      },
      {
        id: "9002",
        sku: "SF-DLV-COOLER",
        variantTitle: "",
        productType: "SF delivery code",
        title: "Virtual Cooler",
      },
    ],
  });

  for (const [qty, expectedBuy] of [
    [1, 3],
    [2, 6],
  ] as const) {
    const veeqoOrder = makeStillFrozen1004VeeqoOrder({
      line_items: [
        {
          id: 5001,
          remote_id: "9001",
          quantity: qty,
          sellable: {
            sku_code: "SF-14653909-S",
            product_title: "Artisan Gelato (Pack of 3) - Multipack of 3",
            title: "Multipack of 3",
            product: { id: 701, title: "Artisan Gelato 3 Boxes" },
          },
        },
        {
          id: 5002,
          remote_id: "9002",
          quantity: 1,
          sellable: { sku_code: "SF-DLV-COOLER", product: { id: 702 } },
        },
      ],
    });

    const { cards } = await buildProcurementCardsFromOrders([veeqoOrder], {
      loadStillFrozenOrder: async () => details,
      now: NOW_NOV_29_ET,
    });
    assert.equal(cards.length, 1);
    const card = cards[0]!;
    assert.equal(card.totalPhysical, expectedBuy);
    assert.equal(card.remaining, expectedBuy);
    // Even if a fallback regex/AI pack of 9 were supplied, authoritative Still Frozen pack wins once.
    assert.equal(
      resolveTotalPhysicalUnits(card, { size: 9, label: "AI 9" }),
      expectedBuy,
    );
    assert.equal(
      resolveRemainingPhysicalUnits(card, { size: 9, label: "AI 9" }),
      expectedBuy,
    );

    const html = renderListHtml(cards);
    assert.match(html, new RegExp(`Buy:\\s*${expectedBuy} pcs`));
    assert.doesNotMatch(html, new RegExp(`Buy:\\s*${expectedBuy * 3} pcs`));
  }
});

test("case variants ('Case of N') and case-insensitive matching work without false positives", async () => {
  assert.deepEqual(parseStillFrozenVariantPack("multipack of 3"), {
    size: 3,
    label: "Multipack of 3",
  });
  assert.deepEqual(parseStillFrozenVariantPack("MULTI-PACK OF 6"), {
    size: 6,
    label: "Multipack of 6",
  });
  assert.deepEqual(parseStillFrozenVariantPack("Case of 8"), {
    size: 8,
    label: "Case of 8",
  });
  assert.deepEqual(parseStillFrozenVariantPack("case of 12 (6 ct boxes)"), {
    size: 12,
    label: "Case of 12",
  });
  assert.equal(parseStillFrozenVariantPack("Multipack of 1"), null);
  assert.equal(parseStillFrozenVariantPack("Default Title"), null);
  assert.equal(parseStillFrozenVariantPack("16 count, 12 oz"), null);

  const caseDetails = makeStillFrozen1004Details({
    lines: [
      {
        id: "9001",
        sku: "SF-14653909-C",
        variantTitle: "Case of 8",
        productType: "Frozen Dessert",
        title: "Artisan Gelato Pint",
      },
      {
        id: "9002",
        sku: "sf-dlv-express",
        variantTitle: "",
        productType: "SF Delivery Code",
        title: "Express Cooler",
      },
    ],
  });
  const order = makeStillFrozen1004VeeqoOrder({
    line_items: [
      {
        id: 5001,
        remote_id: "9001",
        quantity: 2,
        sellable: { sku_code: "SF-14653909-C", product: { id: 701 } },
      },
      {
        id: 5002,
        remote_id: "9002",
        quantity: 1,
        sellable: { sku_code: "sf-dlv-express", product: { id: 702 } },
      },
    ],
  });

  const { cards, warnings } = await buildProcurementCardsFromOrders([order], {
    loadStillFrozenOrder: async () => caseDetails,
    now: NOW_NOV_29_ET,
  });
  assert.equal(warnings.length, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.totalPhysical, 16);
  assert.equal(cards[0]!.remaining, 16);
});

test("ordinary free ($0) items are NOT excluded; service line excluded by productType 'SF delivery code' even without SF-DLV-* SKU", async () => {
  const details = makeStillFrozen1004Details({
    lines: [
      {
        id: "9001",
        sku: "SF-14653909-S",
        variantTitle: "Multipack of 3",
        productType: "Frozen Dessert",
        title: "Artisan Gelato Pint",
      },
      {
        id: "9002",
        sku: "COOLER-FEE",
        variantTitle: "Default Title",
        productType: "SF delivery code",
        title: "Delivery Cooler Code",
      },
      {
        id: "9003",
        sku: "SF-FREE-SPOON",
        variantTitle: "Default Title",
        productType: "Frozen Promo",
        title: "Complimentary Tasting Pint ($0 Gift)",
      },
    ],
  });

  const veeqoOrder = makeStillFrozen1004VeeqoOrder({
    line_items: [
      {
        id: 5001,
        remote_id: "9001",
        quantity: 1,
        price: "49.99",
        sellable: { sku_code: "SF-14653909-S", product: { id: 701 } },
      },
      {
        id: 5002,
        remote_id: "9002",
        quantity: 1,
        price: "0.00",
        sellable: { sku_code: "COOLER-FEE", product: { id: 702 } },
      },
      {
        id: 5003,
        remote_id: "9003",
        quantity: 1,
        price: "0.00",
        total_price: 0,
        sellable: { sku_code: "SF-FREE-SPOON", product: { id: 703 } },
      },
    ],
  });

  const { cards, warnings } = await buildProcurementCardsFromOrders(
    [veeqoOrder],
    {
      loadStillFrozenOrder: async () => details,
      now: NOW_NOV_29_ET,
    },
  );

  assert.equal(warnings.length, 0);
  assert.deepEqual(
    cards.map((c) => [c.sku, c.remaining]),
    [
      ["SF-14653909-S", 3],
      ["SF-FREE-SPOON", 1],
    ],
  );
});

test("other channels are unchanged: SF-DLV-* SKU on Amazon/Walmart/other Shopify is NOT excluded", async () => {
  const amazonWithDlv = makeAmazonOrder(
    990010,
    "114-9999999-0000001",
    "SF-DLV-999",
    "Regular Amazon Item",
    2,
  );
  const otherShopify: VeeqoOrder = {
    id: 990011,
    number: "#500",
    status: "awaiting_fulfillment",
    channel: { id: 999999, type_code: "shopify", name: "Other Brand Store" },
    tags: [],
    employee_notes: [],
    line_items: [
      {
        id: 6101,
        quantity: 1,
        sellable: {
          sku_code: "SF-DLV-OTHER",
          product_title: "Other Store Item",
          product: { id: 801 },
        },
      },
    ],
  } as unknown as VeeqoOrder;

  let sfCalls = 0;
  const { cards, warnings } = await buildProcurementCardsFromOrders(
    [amazonWithDlv, otherShopify],
    {
      loadStillFrozenOrder: async () => {
        sfCalls++;
        return null; // getStillFrozenOrder contract: null = another channel
      },
      now: NOW_NOV_29_ET,
    },
  );

  assert.equal(sfCalls, 2);
  assert.equal(warnings.length, 0);
  assert.deepEqual(
    cards.map((c) => [c.sku, c.remaining, c.stillFrozen ?? null]),
    [
      ["SF-DLV-999", 2, null],
      ["SF-DLV-OTHER", 1, null],
    ],
  );
  assert.equal(cards[0]!.packSize, undefined);
  assert.equal(cards[1]!.packSize, undefined);

  // Notes-only Placed on non-SF channels still requires ALL lines bought, including SF-DLV-999.
  const twoLineAmazon = {
    channel: { id: 101, type_code: "amazon", name: "Salutem Solutions" },
    tags: [],
    line_items: [
      { id: 1, sellable: { sku_code: "REAL-1" } },
      { id: 2, sellable: { sku_code: "SF-DLV-999" } },
    ],
    employee_notes: "[PROCUREMENT]\n1 | Real | bought\n[/PROCUREMENT]",
  };
  assert.equal(isProcurementPlaced(twoLineAmazon), false);
});

test("live #1004 state (Placed tag + both lines bought) stays hidden, and notes-only Placed does NOT require virtual cooler bought", async () => {
  // 1. Live #1004 state: Placed tag + both lines bought, no physical count in notes
  const live1004 = makeStillFrozen1004VeeqoOrder({
    tags: [{ name: "Placed" }],
    employee_notes: [
      {
        text: "[PROCUREMENT]\n5001 | Artisan Gelato Pint | bought\n5002 | Insulated Cooler & Dry Ice | bought\n[/PROCUREMENT]",
      },
    ],
  });
  assert.equal(shouldIncludeOrderInProcurement(live1004), false);
  assert.equal(procurementPlacedSource(live1004), "tag");
  assert.equal(isProcurementPlaced(live1004), true);

  let loaderCalled = false;
  const liveRes = await buildProcurementCardsFromOrders([live1004], {
    loadStillFrozenOrder: async () => {
      loaderCalled = true;
      throw new Error("should not be called for Placed order");
    },
  });
  assert.equal(loaderCalled, false);
  assert.equal(liveRes.cards.length, 0);
  assert.equal(liveRes.warnings.length, 0);

  // 2. Notes-only Placed: Placed tag missing, ONLY real line 5001 is bought, virtual cooler 5002 untouched!
  const notesOnlyPlaced = makeStillFrozen1004VeeqoOrder({
    tags: [],
    employee_notes: [
      { text: "[PROCUREMENT]\n5001 | Artisan Gelato Pint | bought\n[/PROCUREMENT]" },
    ],
  });
  assert.equal(allLinesBoughtInNotes(notesOnlyPlaced), true);
  assert.equal(procurementPlacedSource(notesOnlyPlaced), "notes");
  assert.equal(isProcurementPlaced(notesOnlyPlaced), true);
  assert.equal(shouldIncludeOrderInProcurement(notesOnlyPlaced), false);

  const notesRes = await buildProcurementCardsFromOrders([notesOnlyPlaced], {
    loadStillFrozenOrder: async () => {
      throw new Error("even if SF is down, notes-only Placed stays hidden");
    },
  });
  assert.equal(notesRes.cards.length, 0);
  assert.equal(notesRes.warnings.length, 0);

  // 3. Notes-only Placed where virtual cooler is identified ONLY by Shopify productType 'SF delivery code'
  const productTypeCoolerDetails = makeStillFrozen1004Details({
    lines: [
      {
        id: "9001",
        sku: "SF-14653909-S",
        variantTitle: "Multipack of 3",
        productType: "Frozen Dessert",
        title: "Artisan Gelato Pint",
      },
      {
        id: "9002",
        sku: "COOLER-NO-PREFIX",
        variantTitle: "",
        productType: "SF delivery code",
        title: "Cooler",
      },
    ],
  });
  const productTypeCoolerOrder = makeStillFrozen1004VeeqoOrder({
    tags: [],
    line_items: [
      {
        id: 5001,
        remote_id: "9001",
        quantity: 1,
        sellable: { sku_code: "SF-14653909-S", product: { id: 701 } },
      },
      {
        id: 5002,
        remote_id: "9002",
        quantity: 1,
        sellable: { sku_code: "COOLER-NO-PREFIX", product: { id: 702 } },
      },
    ],
    employee_notes: "[PROCUREMENT]\n5001 | Artisan Gelato Pint | bought\n[/PROCUREMENT]",
  });
  assert.equal(
    isProcurementPlaced(productTypeCoolerOrder, productTypeCoolerDetails),
    true,
  );
  assert.equal(
    await resolveProcurementPlacedSource(
      productTypeCoolerOrder,
      async () => productTypeCoolerDetails,
    ),
    "notes",
  );
  assert.equal(
    await isOrderProcurementPlaced(
      productTypeCoolerOrder,
      async () => productTypeCoolerDetails,
    ),
    true,
  );
  const ptRes = await buildProcurementCardsFromOrders(
    [productTypeCoolerOrder],
    { loadStillFrozenOrder: async () => productTypeCoolerDetails },
  );
  assert.equal(ptRes.cards.length, 0);
  assert.equal(ptRes.warnings.length, 0);
});

test("end-to-end partial → bought → undo lifecycle on #1004 updates tags/notes without touching virtual cooler", async () => {
  const details = makeStillFrozen1004Details();
  const tagById = new Map<number, string>([
    [10, "Placed"],
    [11, "Need More"],
  ]);
  const idByTag = new Map<string, number>([
    ["Placed", 10],
    ["Need More", 11],
  ]);

  const notesLog: Array<{ text: string }> = [];
  const activeTagNames = new Set<string>();

  const currentVeeqoOrder = () =>
    makeStillFrozen1004VeeqoOrder({
      tags: [...activeTagNames].map((name) => ({ id: idByTag.get(name), name })),
      employee_notes: [...notesLog],
    });

  const deps = {
    fetchVeeqo: async (path: string, init?: RequestInit) => {
      assert.equal(path, "/orders/2300001004");
      if (init?.method === "PUT" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as {
          order?: { employee_notes_attributes?: Array<{ text: string }> };
        };
        for (const n of parsed.order?.employee_notes_attributes ?? []) {
          notesLog.push({ text: n.text });
        }
      }
      return currentVeeqoOrder();
    },
    loadStillFrozenOrder: async () => details,
    resolveTagId: async (name: string) => idByTag.get(name) ?? null,
    addOrderTags: async (_orderIds: string[], tagIds: number[]) => {
      for (const id of tagIds) {
        const name = tagById.get(id);
        if (name) activeTagNames.add(name);
      }
    },
    removeOrderTags: async (_orderIds: string[], tagIds: number[]) => {
      for (const id of tagIds) {
        const name = tagById.get(id);
        if (name) activeTagNames.delete(name);
      }
    },
    verifyRetryDelayMs: 0,
  };

  // Rejects marking the virtual cooler line bought or partial
  await assert.rejects(
    () =>
      applyProcurementAction("2300001004", "5002", { kind: "bought" }, deps),
    /delivery code/,
  );
  assert.equal(notesLog.length, 0);
  assert.equal(activeTagNames.size, 0);

  // 1. Partial: bought 1 of 3 pcs → remain:2, Need More tag
  const partialRes = await applyProcurementAction(
    "2300001004",
    "5001",
    { kind: "partial", remaining: 2 },
    deps,
  );
  assert.deepEqual(partialRes.newStatus, { kind: "remain", remaining: 2 });
  assert.deepEqual(partialRes.managedTags, ["Need More"]);
  assert.equal(partialRes.tagsVerified, true);
  assert.equal(isProcurementPlaced(currentVeeqoOrder(), details), false);

  const afterPartial = await buildProcurementCardsFromOrders(
    [currentVeeqoOrder()],
    { loadStillFrozenOrder: async () => details, now: NOW_NOV_29_ET },
  );
  assert.equal(afterPartial.cards.length, 1);
  assert.equal(afterPartial.cards[0]!.remaining, 2);
  assert.equal(afterPartial.cards[0]!.totalPhysical, 3);
  const partialHtml = renderListHtml(afterPartial.cards);
  assert.match(partialHtml, /Left to buy:\s*2 pcs/);
  assert.match(partialHtml, /of 3 pcs in total/);
  assert.doesNotMatch(partialHtml, /Left to buy:\s*6 pcs/);

  // 2. Bought everything on 5001 → Placed tag (replaces Need More), virtual cooler 5002 untouched
  const boughtRes = await applyProcurementAction(
    "2300001004",
    "5001",
    { kind: "bought" },
    deps,
  );
  assert.deepEqual(boughtRes.newStatus, { kind: "bought" });
  assert.deepEqual(boughtRes.managedTags, ["Placed"]);
  assert.deepEqual([...activeTagNames], ["Placed"]);
  assert.doesNotMatch(notesLog.at(-1)!.text, /5002/);
  assert.equal(isProcurementPlaced(currentVeeqoOrder(), details), true);

  const afterBought = await buildProcurementCardsFromOrders(
    [currentVeeqoOrder()],
    { loadStillFrozenOrder: async () => details, now: NOW_NOV_29_ET },
  );
  assert.equal(afterBought.cards.length, 0);
  assert.equal(afterBought.warnings.length, 0);

  // 3. Undo on 5001 → strips Placed, order reappears with Buy: 3 pcs
  const undoRes = await applyProcurementAction(
    "2300001004",
    "5001",
    { kind: "undo" },
    deps,
  );
  assert.equal(undoRes.newStatus, null);
  assert.deepEqual(undoRes.managedTags, []);
  assert.equal(activeTagNames.size, 0);
  assert.equal(isProcurementPlaced(currentVeeqoOrder(), details), false);

  const afterUndo = await buildProcurementCardsFromOrders(
    [currentVeeqoOrder()],
    { loadStillFrozenOrder: async () => details, now: NOW_NOV_29_ET },
  );
  assert.equal(afterUndo.cards.length, 1);
  assert.equal(afterUndo.cards[0]!.remaining, 3);
});

test("safe fail-closed behavior when Still Frozen source is unavailable (including partially bought orders)", async () => {
  const amazon = makeAmazonOrder();
  const sfFresh = makeStillFrozen1004VeeqoOrder();
  const sfPartial = makeStillFrozen1004VeeqoOrder({
    id: 2300001005,
    number: "#1005",
    tags: [{ name: "Need More" }],
    employee_notes: "[PROCUREMENT]\n5001 | Artisan Gelato Pint | remain:2\n[/PROCUREMENT]",
  });

  // 1. Read path when getStillFrozenOrder throws: Amazon still loads, SF orders emit 0 cards + warnings
  const { cards, warnings } = await buildProcurementCardsFromOrders(
    [amazon, sfFresh, sfPartial],
    {
      loadStillFrozenOrder: async (o) => {
        const rec = o as { channel?: { id?: number } };
        if (rec.channel?.id === 1212612) {
          throw new Error("Still Frozen order lookup unavailable (503).");
        }
        return null;
      },
      now: NOW_NOV_29_ET,
    },
  );

  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.orderNumber, "114-0000001-0000001");
  assert.equal(warnings.length, 2);
  assert.deepEqual(
    warnings.map((w) => w.orderNumber),
    ["#1004", "#1005"],
  );
  assert.match(warnings[0]!.message, /Still Frozen order details unavailable/);

  // Synchronous buildProcurementCards without preloaded SF resolution is also fail-closed
  const syncBuilt = buildProcurementCards([sfFresh]);
  assert.equal(syncBuilt.cards.length, 0);
  assert.equal(syncBuilt.warnings.length, 1);

  // 2. Write path when getStillFrozenOrder throws on partially bought order: zero writes to Veeqo
  let puts = 0;
  let tagWrites = 0;
  await assert.rejects(
    () =>
      applyProcurementAction(
        "2300001005",
        "5001",
        { kind: "bought" },
        {
          fetchVeeqo: async (_path, init) => {
            if (init?.method === "PUT") puts++;
            return sfPartial;
          },
          loadStillFrozenOrder: async () => {
            throw new Error("Still Frozen order lookup unavailable (503).");
          },
          addOrderTags: async () => {
            tagWrites++;
          },
          removeOrderTags: async () => {
            tagWrites++;
          },
        },
      ),
    /Still Frozen order lookup unavailable/,
  );
  assert.equal(puts, 0);
  assert.equal(tagWrites, 0);

  // 3. Async Placed check fails closed to null when SF throws and Placed tag is absent
  assert.equal(
    await resolveProcurementPlacedSource(sfPartial, async () => {
      throw new Error("SF down");
    }),
    null,
  );
});

test("deferred vs same-day shipDate bucketing & ET calendar formatting avoid UTC-midnight day shift", async () => {
  // 2026-11-29 23:30 EST = 2026-11-30T04:30:00Z (still Nov 29 in ET!)
  const lateEveningET = new Date("2026-11-30T04:30:00.000Z");

  assert.equal(formatStillFrozenCalendarDate("2026-12-09"), "Wed, Dec 9");
  assert.equal(procurementShipByBucket("2026-12-09", lateEveningET), "later");
  assert.equal(procurementShipByBucket("2026-11-29", lateEveningET), "today");
  assert.equal(procurementShipByBucket("2026-11-30", lateEveningET), "tomorrow");

  // Same-day Still Frozen order is NOT marked deferred
  const sameDayDetails = makeStillFrozen1004Details({
    shipDate: "2026-11-29",
    arrivalDate: "2026-12-01",
    arrivalDay: "Tuesday",
  });
  const { cards } = await buildProcurementCardsFromOrders(
    [makeStillFrozen1004VeeqoOrder()],
    {
      loadStillFrozenOrder: async () => sameDayDetails,
      now: lateEveningET,
    },
  );
  assert.equal(cards[0]!.stillFrozen?.deferredShipDate, false);
  const html = renderListHtml(cards);
  assert.match(html, /Ship date:\s*2026-11-29 \(Sun, Nov 29\) ET/);
  assert.doesNotMatch(html, /Deferred/);
  assert.match(html, /Arrival:\s*Tuesday \(2026-12-01\)/);
});

test("Still Frozen order cancelled in Shopify disappears immediately from Procurement with zero cards and zero warnings", async () => {
  const cancelledDetails = makeStillFrozen1004Details({
    cancelled: true,
    cancelledAt: "2026-12-03T02:39:17Z",
  });
  const { cards, warnings } = await buildProcurementCardsFromOrders(
    [makeStillFrozen1004VeeqoOrder()],
    {
      loadStillFrozenOrder: async () => cancelledDetails,
      now: NOW_NOV_29_ET,
    },
  );
  assert.equal(cards.length, 0);
  assert.equal(warnings.length, 0);
});
