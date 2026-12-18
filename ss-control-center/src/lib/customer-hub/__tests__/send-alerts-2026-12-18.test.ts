/**
 * Notes to the owner about an approved reply that did not go out (2026-12-18).
 * Run: node --import tsx --test src/lib/customer-hub/__tests__/send-alerts-2026-12-18.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "@/lib/prisma";
import { SEND_ALERT_PREFIX, SEND_UNCONFIRMED_ALERT_MIN, SEND_WAIT_ALERT_MIN, markSendAlertDelivered, pendingSendAlerts, sendAlertText } from "../owner-notify";

type Row = Record<string, unknown>;
const NOW = new Date("2026-12-20T15:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const task = (over: Row = {}): Row => ({
  id: "t1", kind: "SEND", status: "FAILED", storeIndex: 1, amazonOrderId: "113-0000000-0000001", buyerMessageId: "m1",
  payloadJson: JSON.stringify({ body: "Hello", sendMode: "auto" }), approvedBy: "owner via hub:owner@example.com",
  approvedAt: ago(10), updatedAt: ago(5), error: "readback_hash_mismatch",
  resultJson: JSON.stringify({ phase: "fill", fieldEmpty: true }), ...over,
});
const message = (over: Row = {}): Row => ({ id: "m1", customerName: "Fixture buyer", status: "ANALYZED", responseSentAt: null, ...over });

/** A stand-in that honours the query: status and age filters, order and page size. */
function fakeDb(tasks: Row[], messages: Row[] = [message()]) {
  const settings: Record<string, string> = {};
  const db = {
    settings,
    csTask: {
      findMany: async ({ where, orderBy, take }: { where: { status: { in: string[] }; updatedAt: { gte: Date } }; orderBy: { updatedAt: "asc" | "desc" }; take: number }) => {
        assert.equal(orderBy.updatedAt, "desc");
        return tasks
          .filter((t) => where.status.in.includes(t.status as string) && (t.updatedAt as Date) >= where.updatedAt.gte)
          .sort((x, y) => (y.updatedAt as Date).getTime() - (x.updatedAt as Date).getTime())
          .slice(0, take)
          .map((t) => ({ ...t }));
      },
    },
    buyerMessage: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => messages.filter((m) => where.id.in.includes(m.id as string)).map((m) => ({ ...m })) },
    setting: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.filter((key) => key in settings).map((key) => ({ key })),
      upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => {
        // A yield between read and write: a lost update would show up here.
        const had = where.key in settings;
        await Promise.resolve();
        if (!had) settings[where.key] = create.value;
        return {};
      },
      deleteMany: async ({ where }: { where: { key: { startsWith: string }; value: { lt: string } } }) => {
        for (const key of Object.keys(settings)) if (key.startsWith(where.key.startsWith) && settings[key] < where.value.lt) delete settings[key];
        return {};
      },
    },
  };
  return db as unknown as typeof prisma & { settings: Record<string, string> };
}
const names = async () => new Map<string, string | null>([["m1", "Fixture buyer"]]);

test("a failed automatic send is told once, in plain words, with the case link", async () => {
  const db = fakeDb([task()]);
  const [note, ...rest] = await pendingSendAlerts(NOW, db, names);
  assert.equal(rest.length, 0);
  assert.ok(note.cardId.startsWith(SEND_ALERT_PREFIX));
  assert.match(note.text, /НЕ отправлен/);
  assert.match(note.text, /Fixture buyer · 113-0000000-0000001/);
  assert.match(note.text, /покупателю ничего не ушло/);
  assert.match(note.text, /текст ответа не встал в поле/);
  assert.match(note.text, /customer-hub\?message=m1/);
  await markSendAlertDelivered(note.cardId, NOW, db);
  assert.deepEqual(await pendingSendAlerts(NOW, db, names), [], "not repeated once delivered");
});

test("a new failure of the same reply is a new note; an answered case is silent", async () => {
  const first = task();
  const db = fakeDb([first]);
  const [note] = await pendingSendAlerts(NOW, db, names);
  await markSendAlertDelivered(note.cardId, NOW, db);
  const again = fakeDb([task({ updatedAt: ago(1) })]);
  await markSendAlertDelivered(note.cardId, NOW, again);
  assert.equal((await pendingSendAlerts(NOW, again, names)).length, 1);
  for (const answered of [{ status: "SENT" }, { status: "RESOLVED" }, { responseSentAt: ago(2) }])
    assert.deepEqual(await pendingSendAlerts(NOW, fakeDb([task()], [message(answered)]), names), [], JSON.stringify(answered));
});

test("only the owner's automatic sends are reported; his own manual ones are not", async () => {
  for (const over of [{ status: "MANUAL" }, { approvedBy: "agent" }, { payloadJson: JSON.stringify({ body: "Hello", sendMode: "manual" }) }])
    assert.deepEqual(await pendingSendAlerts(NOW, fakeDb([task(over)]), names), [], JSON.stringify(over));
});

test("a failure after a Send permit is reported as unknown, never as 'nothing sent'", async () => {
  const [note] = await pendingSendAlerts(NOW, fakeDb([task({ resultJson: JSON.stringify({ phase: "fill", permitIssued: { id: "p" } }) })]), names);
  assert.match(note.text, /неизвестно/);
  assert.doesNotMatch(note.text, /ничего не ушло/);
  assert.match(note.text, /Повторно не отправляем/);
});

test("a pressed Send without Amazon's confirmation is reported after the wait, not before", async () => {
  const early = task({ status: "UNKNOWN", updatedAt: ago(SEND_UNCONFIRMED_ALERT_MIN - 1), error: "sent_text_not_read_back" });
  assert.deepEqual(await pendingSendAlerts(NOW, fakeDb([early]), names), []);
  const late = { ...early, updatedAt: ago(SEND_UNCONFIRMED_ALERT_MIN + 3) };
  const [note] = await pendingSendAlerts(NOW, fakeDb([{ ...late, resultJson: JSON.stringify({ phase: "verify", sendClickedAt: ago(31).toISOString() }) }]), names);
  assert.match(note.text, /не подтверждена/);
  assert.match(note.text, /Агент нажал Send 31 мин назад/);
  assert.match(note.text, /Повторно не отправляем/);
  // A claim that died after its permit has no click on record: the note must not invent one.
  const [blind] = await pendingSendAlerts(NOW, fakeDb([{ ...late, resultJson: JSON.stringify({ phase: "send", permitIssued: { id: "p" } }) }]), names);
  assert.doesNotMatch(blind.text, /нажал Send/);
  assert.match(blind.text, /неизвестно/);
  assert.match(blind.text, /Повторно не отправляем/);
});

test("an approved reply that waits too long for the screen is reported once per approval", async () => {
  const waiting = task({ status: "QUEUED", approvedAt: ago(SEND_WAIT_ALERT_MIN - 1), error: null, resultJson: null });
  assert.deepEqual(await pendingSendAlerts(NOW, fakeDb([waiting]), names), []);
  const db = fakeDb([{ ...waiting, approvedAt: ago(SEND_WAIT_ALERT_MIN + 5), updatedAt: ago(1) }]);
  const [note] = await pendingSendAlerts(NOW, db, names);
  assert.match(note.text, /ЕЩЁ НЕ отправлен/);
  assert.match(note.text, new RegExp(`${SEND_WAIT_ALERT_MIN + 5} мин`));
  await markSendAlertDelivered(note.cardId, NOW, db);
  assert.deepEqual(await pendingSendAlerts(new Date(NOW.getTime() + 600_000), db, names), [], "the same approval is not reported again");
  const expired = task({ status: "QUEUED", approvedAt: ago(25 * 60) });
  assert.deepEqual(await pendingSendAlerts(NOW, fakeDb([expired]), names), [], "an expired approval is the digest's business");
});

test("a waiting note never invites a second, manual answer", async () => {
  // The sender holds the reply right now and may be seconds from Send: silence.
  const held = task({ status: "CLAIMED", approvedAt: ago(60), updatedAt: ago(1), error: null, resultJson: JSON.stringify({ permitIssued: { id: "p" } }) });
  assert.deepEqual(await pendingSendAlerts(NOW, fakeDb([held]), names), []);
  const text = sendAlertText("waiting", { buyer: "B", orderId: "113-1", messageId: "m1" }, { minutes: 60 });
  assert.doesNotMatch(text, /можно отправить вручную/);
  assert.match(text, /Вручную в Seller Central не отправляйте/);
  assert.match(text, /сначала переключите кейс на ручную отправку/);
});

test("old reported failures never hide a fresh one, and nothing from before the switch-on is reported", async () => {
  const old = Array.from({ length: 260 }, (_, i) => task({ id: `old${i}`, buyerMessageId: `o${i}`, updatedAt: ago(600 + i) }));
  const fresh = task({ id: "fresh", updatedAt: ago(2) });
  const db = fakeDb([...old, fresh], [message(), ...old.map((t) => message({ id: t.buyerMessageId }))]);
  for (const t of old) await markSendAlertDelivered(`${SEND_ALERT_PREFIX}${t.id}:${(t.updatedAt as Date).getTime()}:failed`, NOW, db);
  const notes = await pendingSendAlerts(NOW, db, names);
  assert.deepEqual(notes.map((n) => n.cardId.split(":")[1]), ["fresh"]);
  const beforeSwitchOn = task({ updatedAt: new Date("2026-12-18T14:00:00Z") });
  assert.deepEqual(await pendingSendAlerts(new Date("2026-12-18T16:00:00Z"), fakeDb([beforeSwitchOn]), names), []);
});

test("two acknowledgements at once are both kept; stale records are dropped; foreign ids are refused", async () => {
  const db = fakeDb([task({ id: "a" }), task({ id: "b", buyerMessageId: "m2" })], [message(), message({ id: "m2" })]);
  const notes = await pendingSendAlerts(NOW, db, names);
  assert.equal(notes.length, 2);
  await Promise.all(notes.map((n) => markSendAlertDelivered(n.cardId, NOW, db)));
  assert.deepEqual(await pendingSendAlerts(NOW, db, names), []);
  assert.equal(Object.keys(db.settings).length, 2);
  await markSendAlertDelivered(`${SEND_ALERT_PREFIX}later:1:failed`, new Date(NOW.getTime() + 5 * 24 * 3600_000), db);
  assert.deepEqual(Object.keys(db.settings).map((k) => k.split(":")[2]), ["later"]);
  for (const bad of ["send-alert:x", "card-1", `${SEND_ALERT_PREFIX}a:1:failed\nextra`, `${SEND_ALERT_PREFIX}a:1:other`])
    await assert.rejects(markSendAlertDelivered(bad, NOW, db), /not a send alert/, bad);
});

test("the note never carries the reply text or a raw technical trace", () => {
  const text = sendAlertText("failed", { buyer: null, orderId: null, messageId: "m 1" }, { error: "hands_failed:type" });
  assert.match(text, /Покупатель · без номера заказа/);
  assert.match(text, /сбой управления экраном VPS/);
  assert.match(text, /message=m%201/);
  assert.equal(text.split("\n").length, 5);
});
