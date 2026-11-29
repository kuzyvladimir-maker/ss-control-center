import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "@/generated/prisma/client";

test("purchase claims are atomic across two orders and release only their own attempt or confirmed discard", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "shipping-claim-"));
  const prisma = new PrismaClient({ adapter: new PrismaLibSql({ url: `file:${join(directory, "claims.db")}` }) });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  for (const [key, value] of Object.entries({ prisma, prismaPool: [prisma], prismaReports: prisma, prismaBulk: prisma })) {
    const previous = globals[key];
    globals[key] = value;
    t.after(() => { globals[key] = previous; });
  }
  t.after(async () => {
    await prisma.$disconnect();
    await rm(directory, { recursive: true, force: true });
  });
  await prisma.$executeRawUnsafe('CREATE TABLE "Setting" ("id" TEXT NOT NULL PRIMARY KEY, "key" TEXT NOT NULL UNIQUE, "value" TEXT NOT NULL)');
  const {
    takeLabelAttempts, releaseDiscardedLabelAttempt, releaseLabelAttempt,
    recordLabelAttempt, isConfirmedVeeqoPurchaseRefusal, stillFrozenAttemptKey, canReleaseVeeqoRefusal,
  } = await import("../label-purchase-attempt");

  const firstKey = stillFrozenAttemptKey("11");
  const secondKey = stillFrozenAttemptKey("12");
  const [first] = (await takeLabelAttempts([firstKey]))!;
  assert.equal(await takeLabelAttempts([secondKey, firstKey]), null);
  assert.equal(await prisma.setting.count({ where: { key: secondKey } }), 0);
  await releaseLabelAttempt(first);
  const [second, sibling] = (await takeLabelAttempts([firstKey, secondKey]))!;
  assert.notEqual(second.value, first.value);
  await releaseLabelAttempt(first);
  assert.equal(await takeLabelAttempts([firstKey]), null);

  await recordLabelAttempt(second, "11", "31", "TRACK123");
  await recordLabelAttempt(sibling, "11", "31", "TRACK123");
  const discard = { tracking: "TRACK123", via: "veeqo", veeqoOrderId: "11", shipmentId: "31" };
  await prisma.setting.create({ data: { key: "label_discard:TRACK123", value: JSON.stringify({ ...discard, state: "unknown" }) } });
  await releaseDiscardedLabelAttempt(firstKey);
  assert.equal(await takeLabelAttempts([firstKey]), null);
  await prisma.setting.update({ where: { key: "label_discard:TRACK123" }, data: { value: JSON.stringify({ ...discard, state: "done", shipmentId: "32" }) } });
  await releaseDiscardedLabelAttempt(firstKey);
  assert.equal(await takeLabelAttempts([firstKey]), null);
  await prisma.setting.update({ where: { key: "label_discard:TRACK123" }, data: { value: JSON.stringify({ ...discard, state: "done" }) } });
  await releaseDiscardedLabelAttempt(firstKey);
  await releaseDiscardedLabelAttempt(secondKey);
  assert.ok(await takeLabelAttempts([firstKey, secondKey]));

  assert.equal(isConfirmedVeeqoPurchaseRefusal(new Error("Veeqo API error 422: rate refused")), true);
  assert.equal(isConfirmedVeeqoPurchaseRefusal(new Error("Veeqo API error 502: gateway error")), false);
  assert.equal(isConfirmedVeeqoPurchaseRefusal(new Error("network timeout")), false);
  const awaiting = { status: "awaiting_fulfillment", allocations: [{ id: 50 }] };
  assert.equal(await canReleaseVeeqoRefusal("11", "50", awaiting), true);
  assert.equal(await canReleaseVeeqoRefusal("11", "999", awaiting), false);
  assert.equal(await canReleaseVeeqoRefusal("11", "50", { ...awaiting, status: "shipped" }), false);
  const active = { ...awaiting, allocations: [{ id: 50, shipment: { id: 99, tracking_number: "TRACK999" } }] };
  assert.equal(await canReleaseVeeqoRefusal("11", "50", active), false);
});

test("a rejected Walmart group buy releases only after every PO confirms no label", async () => {
  const { canReleaseWalmartGroupRefusal } = await import("../label-purchase-attempt");
  const rejection = { status: 422, errorBody: "Invalid box" };
  const calls: string[] = [];
  assert.equal(await canReleaseWalmartGroupRefusal(rejection, ["A", "B"], async id => { calls.push(id); return []; }), true);
  assert.deepEqual(calls, ["A", "B"]);
  assert.equal(await canReleaseWalmartGroupRefusal(rejection, ["A", "B"], async id => id === "B" ? ["existing"] : []), false);
  assert.equal(await canReleaseWalmartGroupRefusal(rejection, ["A", "B"], async () => { throw new Error("unavailable"); }), false);
  assert.equal(await canReleaseWalmartGroupRefusal(new Error("timeout"), ["A"], async () => { throw new Error("unexpected read"); }), false);
});
