import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest, NextResponse } from "next/server";
import { dashboardSnapshot } from "../snapshot";

test("authenticated route snapshots keep store variants separate and a forced read bypasses a hit", async () => {
  let calls = 0;
  const get = dashboardSnapshot("test", async (stores) => NextResponse.json({ stores, generation: ++calls }));
  const request = (qs: string) => new NextRequest("https://example.test/api/dashboard/summary" + qs);
  const [a, b] = await Promise.all([get(request("?storeIds=a")), get(request("?storeIds=a"))]);
  assert.equal((await a.json()).generation, 1);
  assert.equal((await b.json()).generation, 1);
  assert.equal(a.headers.get("Cache-Control"), "private, no-store");
  const firstB = await (await get(request("?storeIds=b"))).json();
  assert.equal(firstB.stores, "b");
  assert.equal(firstB.generation, 2);
  const updated = await (await get(request("?storeIds=a&fresh=1"))).json();
  assert.equal(updated.generation, 3);
  assert.equal((await (await get(request("?storeIds=a"))).json()).generation, 3);
  assert.equal((await (await get(request("?storeIds=b"))).json()).generation, 2);
});

test("a failed build is not stored as a successful snapshot", async () => {
  let failing = true;
  const get = dashboardSnapshot("test", async () => failing
    ? NextResponse.json({ error: true }, { status: 500 }) : NextResponse.json({ count: 0 }));
  const req = new NextRequest("https://example.test/?storeIds=a");
  assert.equal((await get(req)).status, 503);
  failing = false;
  const result = await get(req);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).count, 0);
});

test("empty and all stores never collide, reordered equivalent filters share a read", async () => {
  const seen: Array<string | null> = [];
  const get = dashboardSnapshot("variants", async stores => {
    seen.push(stores);
    return NextResponse.json({ stores });
  });
  for (const query of ["", "?storeIds=", "?storeIds=b,a", "?storeIds=a,b,a"]) {
    await get(new NextRequest("https://example.test/" + query));
  }
  assert.deepEqual(seen, [null, "", "a,b"]);
});
