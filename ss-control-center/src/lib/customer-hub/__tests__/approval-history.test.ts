import assert from "node:assert/strict";
import test from "node:test";
import { approvalHistory, approvalRejection, beginApproval, finishApproval, rejectOrRecoverApproval } from "../approval-history";

test("an interrupted or rejected approval survives a later approval of the same version", async () => {
  const rows = new Map<string, string>();
  let loseFirstWriteResponse = true;
  const db = {
    csCard: { findUnique: async () => ({ version: 2, buyerMessageId: "buyer-message" }) },
    setting: {
      create: async ({ data }: { data: { key: string; value: string } }) => {
        rows.set(data.key, data.value);
        if (loseFirstWriteResponse) {
          loseFirstWriteResponse = false;
          throw new Error("Lost write acknowledgement");
        }
      },
      findUnique: async ({ where }: { where: { key: string } }) => ({ value: rows.get(where.key) }),
      updateMany: async ({ where, data }: { where: { key: string; value: string }; data: { value: string } }) => {
        if (rows.get(where.key) !== where.value) return { count: 0 };
        rows.set(where.key, data.value);
        return { count: 1 };
      },
      findMany: async ({ where }: { where: { key: { startsWith: string } } }) =>
        [...rows.entries()].filter(([key]) => key.startsWith(where.key.startsWith)).map(([, value]) => ({ value })),
    },
  } as unknown as NonNullable<Parameters<typeof beginApproval>[3]>;
  const first = await beginApproval("card", "approve", "auto", db);
  await finishApproval(db, first, approvalRejection(new Error("A data source did not answer")));
  await beginApproval("card", "approve", "auto", db);
  const accepted = await beginApproval("card", "approve", "auto", db);
  await finishApproval(db, accepted);
  assert.equal(await rejectOrRecoverApproval(db, accepted, new Error("A later HTTP error")), true);
  assert.equal(await rejectOrRecoverApproval(db, first, new Error("A later HTTP error")), false);
  await assert.rejects(finishApproval(db, first), /approval record changed/);
  const history = await approvalHistory("buyer-message", db);
  assert.deepEqual(history.map(a => a.outcome).sort(), ["accepted", "rejected", "submitted"]);
  assert.equal(history.find(a => a.outcome === "rejected")?.reason, "The supporting facts could not be verified.");
  assert.equal(history.find(a => a.outcome === "accepted")?.reason, undefined);
  assert.ok(history.every(a => a.cardId === "card" && a.version === 2 && a.mode === "auto"));
  assert.deepEqual(await approvalHistory("other-buyer-message", db), []);
});
