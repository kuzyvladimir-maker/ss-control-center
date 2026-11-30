import type { openThreads } from "@/lib/customer-hub/inbox-watch";

type Queue = Awaited<ReturnType<typeof openThreads>>;

export function dashboardCustomerQueue(queue: Queue | null) {
  const stale = !queue || queue.stale;
  const rows = stale ? [] : [
    ...queue.threads.filter(t => !t.aged).map(t => ({
      messageId: t.messageId, order: t.order, receivedAt: t.receivedAt, overSla: t.overSla,
    })),
    ...queue.notIngested.map(t => ({
      messageId: null, order: t.order, receivedAt: t.lastMessageAt, overSla: t.overSla,
    })),
  ].sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt)).slice(0, 4);
  return {
    state: queue?.state ?? "unknown",
    source: queue?.source ?? null,
    stale,
    openCases: stale ? null : queue.metrics.responseNeeded,
    lastSuccessfulCheckAt: queue?.lastSuccessfulCheckAt ?? null,
    rows,
    screen: queue ? { state: queue.screen.state, lastScanAt: queue.screen.lastScanAt } : null,
  };
}
