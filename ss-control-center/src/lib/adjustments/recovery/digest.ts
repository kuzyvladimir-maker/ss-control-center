/**
 * Ежедневная сводка владельцу (18:00 ET, топик Telegram 19167) — текст без
 * модели, только из таблиц модуля. Отправляет серверный скрипт моста.
 */
import type { RecoveryDashboard } from "./dashboard";

const usd = (c: number | null | undefined) => (c == null ? "нет данных" : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

export function digestText(d: RecoveryDashboard): string {
  const p = Object.fromEntries(d.pipeline.map((x) => [x.key, x]));
  const today = d.generatedAt.slice(0, 10);
  const doneToday = d.jobs.last14.find((x) => x.date === today)?.done ?? 0;
  const lines = [
    `Штрафы Buy Shipping — сводка ${today}`,
    `Начислено: ${usd(d.money.accruedCents)} (${d.money.accruedCount ?? "?"} шт.). Вернули в Payments: ${usd(d.money.receivedCents)} (${d.money.recoveryPct ?? "?"}%).`,
    `Конвейер: в работе ${usd(p.IN_WORK?.cents)} · отказ→переподаём ${usd(p.DENIED?.cents)} · не подано ${usd(p.NOT_FILED?.cents)} · одобрено без денег ${usd(p.APPROVED?.cents)}.`,
    `Кредиты без привязки: ${usd(d.money.unlinkedCents)}; вероятно оплачено пакетом: ${usd(d.money.linkedProbableCents)}.`,
    `Задания исполнителю: сделано сегодня ${doneToday}, ждут ${d.jobs.counts.READY ?? 0}, неизвестный результат ${d.jobs.counts.UNKNOWN_RESULT ?? 0}, блок ${d.jobs.counts.BLOCKED ?? 0}. Режим: ${d.jobs.mode === "LIVE" ? "live" : "stop-before-submit"}.`,
    `Сроки: просрочено ${d.cases.overdue}, на сегодня ${d.cases.dueToday}. В очереди решателя: ${d.jobs.backlog.newCases} новых кейсов (${usd(d.jobs.backlog.newCasesCents)}), ${d.jobs.backlog.followUps} напоминаний.`,
  ];
  const stale = d.freshness.sources.filter((s) => s.stale || s.status === "missing" || s.status === "error");
  if (stale.length) lines.push(`⚠ Источники: ${stale.map((s) => s.id).join(", ")} устарели или недоступны.`);
  lines.push("Панель: https://salutemsolutions.info/adjustments");
  return lines.join("\n");
}
