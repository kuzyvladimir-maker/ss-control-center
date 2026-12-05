/**
 * Focused offline tests for Customer Hub reply deadline scheduling (>20 tasks,
 * LOOKUP compatibility, returned scope, cooling-down NEVER-TYPED tasks) and
 * authenticated wake signaling (card approve, send_mode=auto, auto-send switch
 * re-enable with queued work, redirect:'error', bounded timeout, zero leaked
 * error/URL details, never losing or retrying an approval).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { prisma } from "@/lib/prisma";
import { SEND_TRANSPORT_KEY, SEND_TRANSPORT_MODE } from "../send-verification";
import { hasQueuedAutoSendTasks, listTasks, notAttemptedDelayedUntilMs } from "../cs-tasks";
import {
  CUSTOMER_HUB_SEND_WAKE_PATH,
  customerHubSendWakeEndpoint,
  wakeCustomerHubSender,
  wakeSenderIfQueuedAutoSend,
} from "../send-wake";

const BODY = "Hello,\n\nThank you for your message.\n\nBest regards,\nSalutem Solutions";
const HUB = "owner via hub:owner";
const ON = { [SEND_TRANSPORT_KEY]: SEND_TRANSPORT_MODE };

type Row = Record<string, unknown>;

function multiRowDb(tasks: Row[], messages: Row[], settings: Record<string, string> = { ...ON }) {
  const same = (have: unknown, want: unknown) =>
    have instanceof Date || want instanceof Date
      ? (have as Date | null)?.getTime?.() === (want as Date | null)?.getTime?.()
      : have === want;

  const matchCond = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === "OR" && Array.isArray(v)) {
        return v.some((branch) => matchCond(row, branch as Row));
      }
      const have = row[k];
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const c = v as { in?: unknown[]; not?: unknown; lt?: Date; gte?: Date };
        if (c.in) return c.in.includes(have);
        if ("not" in c) return have !== c.not;
        if (c.lt) return (have as Date) < c.lt;
        if (c.gte) return Boolean(have instanceof Date && have >= c.gte);
      }
      return same(have, v);
    });

  const db = {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        where.key in settings ? { value: settings[where.key] } : null,
    },
    csTask: {
      findMany: async ({ where }: { where: Row; orderBy?: Row; take?: number }) =>
        [...tasks]
          .filter((r) => matchCond(r, where))
          .sort((a, b) => (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime())
          .map((r) => ({ ...r })),
    },
    buyerMessage: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        messages.filter((m) => where.id.in.includes(m.id as string)).map((m) => ({ ...m })),
    },
  };
  return db as unknown as typeof prisma;
}

function makeTask(i: number, over: Row = {}): Row {
  return {
    id: `t-${String(i).padStart(2, "0")}`,
    kind: "SEND",
    status: "QUEUED",
    storeIndex: 1,
    amazonOrderId: `114-0000000-${String(i).padStart(7, "0")}`,
    buyerMessageId: `m-${String(i).padStart(2, "0")}`,
    cardId: `c-${i}`,
    payloadJson: JSON.stringify({ body: BODY, attachments: [], sendMode: "auto" }),
    approvedAt: new Date("2026-11-30T20:00:00Z"),
    approvedBy: HUB,
    createdAt: new Date(Date.parse("2026-11-30T18:00:00Z") + i * 60_000),
    updatedAt: new Date(Date.parse("2026-11-30T18:00:00Z") + i * 60_000),
    resultJson: null,
    ...over,
  };
}

test("deadline ordering ranks closest reply deadline first even when >20 FIFO tasks precede it", async () => {
  const now = Date.parse("2026-11-30T21:00:00Z");
  const tasks: Row[] = [];
  const messages: Row[] = [];

  // 25 tasks created in FIFO order t-01..t-25, plus 5 legacy/manual QUEUED tasks
  // at the very front so a naive 20-row FIFO prefix would hide t-25 twice over.
  for (let i = 1; i <= 5; i++) {
    tasks.push(
      makeTask(i, {
        id: `legacy-${i}`,
        buyerMessageId: `legacy-m-${i}`,
        createdAt: new Date(Date.parse("2026-11-30T17:00:00Z") + i * 1000),
        payloadJson: JSON.stringify({ body: BODY }), // not sendMode: "auto"
      }),
    );
  }
  for (let i = 1; i <= 25; i++) {
    tasks.push(makeTask(i));
    // Give t-25 the earliest buyer message (closest 24h deadline), t-24 second, etc.
    messages.push({
      id: `m-${String(i).padStart(2, "0")}`,
      receivedAt: new Date(Date.parse("2026-11-30T15:00:00Z") - i * 10 * 60_000),
      createdAt: new Date("2026-11-30T16:00:00Z"),
    });
  }
  // Store 2 task with an even earlier message must never leak into store 1 scope.
  tasks.push(makeTask(99, { id: "other-store", storeIndex: 2, buyerMessageId: "m-99" }));
  messages.push({ id: "m-99", receivedAt: new Date("2026-11-29T00:00:00Z"), createdAt: new Date("2026-11-29T00:00:00Z") });

  const db = multiRowDb(tasks, messages);
  const result = await listTasks(1, "SEND", db, now);

  assert.equal(result.length, 20, "keeps the 20-row returned page scope");
  assert.equal(result[0].id, "t-25", "task #25 by FIFO has closest deadline and comes first");
  assert.equal(result[1].id, "t-24");
  assert.equal(result[19].id, "t-06");
  assert.ok(result.every((r) => r.storeIndex === 1 && r.kind === "SEND"));
  assert.ok(result.every((r) => !String(r.id).startsWith("legacy-")));
});

test("ready replies take priority in mixed queues and ordinary lookups stay in submission order", async () => {
  const now = Date.parse("2026-11-30T21:00:00Z");
  const lookupNoMsg = makeTask(1, {
    id: "lookup-orphan",
    kind: "LOOKUP",
    buyerMessageId: "missing-msg",
    approvedAt: null,
    approvedBy: null,
    payloadJson: JSON.stringify({ need: ["order"] }),
    createdAt: new Date("2026-11-30T18:01:00Z"),
  });
  const lookupUrgent = makeTask(2, {
    id: "lookup-urgent",
    kind: "LOOKUP",
    buyerMessageId: "m-lookup",
    approvedAt: null,
    approvedBy: null,
    payloadJson: JSON.stringify({ need: ["tracking"] }),
    createdAt: new Date("2026-11-30T18:05:00Z"),
  });
  const sendLater = makeTask(3, {
    id: "send-later",
    buyerMessageId: "m-send",
    createdAt: new Date("2026-11-30T18:02:00Z"),
  });
  const messages = [
    { id: "m-lookup", receivedAt: new Date("2026-11-30T01:00:00Z"), createdAt: new Date("2026-11-30T01:00:00Z") },
    { id: "m-send", receivedAt: new Date("2026-11-30T10:00:00Z"), createdAt: new Date("2026-11-30T10:00:00Z") },
  ];
  const db = multiRowDb([lookupNoMsg, lookupUrgent, sendLater], messages);

  const mixed = await listTasks(1, undefined, db, now);
  assert.deepEqual(mixed.map((r) => r.id), ["send-later", "lookup-orphan", "lookup-urgent"]);

  const lookupsOnly = await listTasks(1, "LOOKUP", db, now);
  assert.deepEqual(lookupsOnly.map((r) => r.id), ["lookup-orphan", "lookup-urgent"]);
});

test("cooling-down NEVER-TYPED tasks do not crowd ready tasks out of the 20-row page", async () => {
  const now = Date.parse("2026-11-30T21:00:00Z");
  const tasks: Row[] = [];
  const messages: Row[] = [];
  for (let i = 1; i <= 20; i++) {
    tasks.push(
      makeTask(i, {
        resultJson: JSON.stringify({
          notAttempted: 2,
          lastPhase: "locate",
          at: new Date(now - 30_000).toISOString(), // 30s ago; 2nd backoff is 300s
        }),
      }),
    );
    messages.push({
      id: `m-${String(i).padStart(2, "0")}`,
      receivedAt: new Date(Date.parse("2026-11-30T02:00:00Z") + i * 60_000),
      createdAt: new Date("2026-11-30T02:00:00Z"),
    });
  }
  tasks.push(makeTask(21));
  messages.push({
    id: "m-21",
    receivedAt: new Date("2026-11-30T19:00:00Z"), // later deadline, but ready now
    createdAt: new Date("2026-11-30T19:00:00Z"),
  });

  const db = multiRowDb(tasks, messages);
  const duringCooldown = await listTasks(1, "SEND", db, now);
  assert.equal(duringCooldown[0].id, "t-21", "ready task surfaces ahead of cooling-down tasks");

  // Once the 300s delay has elapsed, t-01 regains its deadline-first spot.
  const afterCooldown = await listTasks(1, "SEND", db, now + 301_000);
  assert.equal(afterCooldown[0].id, "t-01");
  assert.equal(notAttemptedDelayedUntilMs(tasks[0].resultJson as string), now - 30_000 + 300_000);
});

test("wake client derives sibling URL, sets redirect:'error', sends no buyer data, bounds timeout, and leaks no error/URL", async () => {
  assert.equal(
    customerHubSendWakeEndpoint("https://mcp.salutem.solutions/codex-image/generate"),
    `https://mcp.salutem.solutions/codex-image${CUSTOMER_HUB_SEND_WAKE_PATH}`,
  );
  assert.equal(
    customerHubSendWakeEndpoint("https://mcp.salutem.solutions/codex-image/generate/"),
    `https://mcp.salutem.solutions/codex-image${CUSTOMER_HUB_SEND_WAKE_PATH}`,
  );
  assert.equal(customerHubSendWakeEndpoint("https://mcp.salutem.solutions/other"), null);
  assert.equal(customerHubSendWakeEndpoint(""), null);

  const calls: Array<{ url: string; init: RequestInit }> = [];
  const okRes = await wakeCustomerHubSender({
    workerUrl: "https://worker.example/codex-image/generate",
    workerToken: "secret-bearer",
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), init: init! });
      return new Response(JSON.stringify({ ok: true, woken: true }), { status: 200 });
    },
  });
  assert.deepEqual(okRes, { status: "woken" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://worker.example/codex-image/customer-hub-send-wake");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.body, "{}");
  assert.deepEqual(calls[0].init.headers, {
    authorization: "Bearer secret-bearer",
    "content-type": "application/json",
  });

  // Never retries, never throws, never prints err.message/URL/token on timeout or redirect/network error.
  const logged: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    let attempts = 0;
    const timedOut = await wakeCustomerHubSender({
      workerUrl: "https://sensitive-internal.example/codex-image/generate",
      workerToken: "super-secret-token",
      timeoutMs: 25,
      fetchImpl: async (_input, init) => {
        attempts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted https://sensitive-internal.example super-secret-token"));
          });
        });
      },
    });
    assert.deepEqual(timedOut, { status: "failed" });
    assert.equal(attempts, 1, "wake must never retry");
    assert.equal(logged.length, 0, "wake failure must not print internal URLs or error messages");
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
});

test("re-enabling auto-send wakes the sender only when approved automatic replies are already queued", async () => {
  let wakeCalls = 0;
  const countFetch: typeof fetch = async () => {
    wakeCalls += 1;
    return new Response("{}", { status: 200 });
  };

  const emptyDb = multiRowDb([], []);
  assert.equal(await hasQueuedAutoSendTasks(emptyDb), false);
  assert.deepEqual(
    await wakeSenderIfQueuedAutoSend(emptyDb, {
      workerUrl: "https://worker.example/generate",
      workerToken: "tok",
      fetchImpl: countFetch,
    }),
    { status: "skipped" },
  );
  assert.equal(wakeCalls, 0);

  const queuedDb = multiRowDb(
    [makeTask(1, { approvedAt: new Date() })],
    [{ id: "m-01", receivedAt: new Date("2026-11-30T19:00:00Z"), createdAt: new Date("2026-11-30T19:00:00Z") }],
  );
  assert.equal(await hasQueuedAutoSendTasks(queuedDb), true);
  assert.deepEqual(
    await wakeSenderIfQueuedAutoSend(queuedDb, {
      workerUrl: "https://worker.example/generate",
      workerToken: "tok",
      fetchImpl: countFetch,
    }),
    { status: "woken" },
  );
  assert.equal(wakeCalls, 1);
});

test("card action and auto-send routes wire wake on auto approvals, send_mode=auto, and switch re-enable", async () => {
  const cardRoute = await readFile(
    new URL("../../../app/api/customer-hub/cards/[id]/action/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(cardRoute, /cardSendMode\(id,\s*sendMode,\s*actor,\s*attempt\)/);
  assert.match(cardRoute, /cardAction\(/);
  const decisions = await readFile(new URL("../cs-cards.ts", import.meta.url), "utf8");
  const wake = 'if (mode === "auto") await wakeCustomerHubSender()';
  assert.equal(decisions.split(wake).length - 1, 2);
  assert.ok(decisions.indexOf(wake) > decisions.indexOf("await setSendMode("));
  assert.ok(decisions.lastIndexOf(wake) > decisions.indexOf("await enqueueSendTask("));
  assert.ok(decisions.lastIndexOf(wake) < decisions.indexOf("await learnOwnerReply("));
  assert.doesNotMatch(cardRoute, /wakeCustomerHubSender/, "one wake for one persisted decision");

  const switchRoute = await readFile(
    new URL("../../../app/api/customer-hub/auto-send/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(switchRoute, /if\s*\(body\.enabled\)\s*await\s*wakeSenderIfQueuedAutoSend\(prisma\)/);
});
