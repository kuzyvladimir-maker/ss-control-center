import { dashboardSnapshot } from "@/lib/dashboard/snapshot";
import { ACTIVE_CS_STORES } from "@/lib/customer-hub/config";
import { openThreads } from "@/lib/customer-hub/inbox-watch";
import { dashboardCustomerQueue } from "@/lib/dashboard/customer-queue";
import { SCREEN_KEY } from "@/lib/customer-hub/screen-inbox";
import { NextResponse } from "next/server";
// Its own DB clients: these ~29 reads (several full scans) took 25–65 s on a
// cold Turso cache and must not hold the clients /shipping runs on.
import { prismaReports as prisma } from "@/lib/prisma";
import {
  isVeeqoAuthError,
  VEEQO_KEY_REJECTED_MESSAGE,
} from "@/lib/veeqo/client";
import { fetchProcurementCards } from "@/lib/veeqo/orders-procurement";
import { todayNY } from "@/lib/shipping/dates";
import { BOARD_STORE_IDS } from "@/lib/adjustments/dispute-board";
import {
  activeClaimsWhere,
} from "@/lib/customer-hub/live-counts";

// The same active-store directory drives the selector, channel queries and health.
async function resolveStoreFilter(raw: string | null) {
  const stores = await prisma.store.findMany({
    where: { active: true },
    select: { id: true, name: true, channel: true, storeIndex: true },
    orderBy: { storeIndex: "asc" },
  });
  const ids = raw === null ? null : new Set(raw.split(",").map(id => id.trim()).filter(Boolean));
  const chosen = ids ? stores.filter(store => ids.has(store.id)) : stores;
  const amazonStores = stores.filter(store => store.channel === "Amazon" && store.storeIndex != null);
  const walmartStores = chosen.filter(store => store.channel === "Walmart");
  return {
    amazonStores,
    amazonStoreIndexes: chosen.flatMap(s => s.channel === "Amazon" && s.storeIndex != null ? [s.storeIndex] : []),
    walmartStoreIndexes: walmartStores.flatMap(s => s.storeIndex != null ? [s.storeIndex] : []),
    walmartSelected: walmartStores.length > 0,
    noneSelected: chosen.length === 0,
  };
}

// Midnight in America/New_York as a UTC instant. `setHours(0)` on Vercel is
// UTC midnight = 8pm ET the day before, so "shipped today" mixed two days.
function startOfTodayET(now: Date): Date {
  const ny = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const offset = now.getTime() - ny.getTime();
  const midnight = new Date(ny);
  midnight.setHours(0, 0, 0, 0);
  return new Date(midnight.getTime() + offset);
}

// A source older than this is reported as stale on the Dashboard instead of
// silently rendering 0 (2026-10-18 inspection: Health had no snapshot since
// 2026-06-30, Customer Hub no message since 2026-05-30 — both read "0").
const STALE_MS = 2 * 86400000;

// The Amazon orders feed is on a 2-hourly cron (plus an on-page-load quick
// sync, see /api/sync/quick) — anything older than this means both the cron
// AND the last page view failed to refresh it. Same threshold the
// sync-watchdog cron pages on (2026-10-21: orders-amazon failed silently for
// 32h with `invalid_client` — an expired Amazon LWA client secret for
// store1 — before anyone noticed because this tile had no stale state).
const ORDERS_STALE_MS = 2 * 3600000;

// Last successful Seller Central screen read, straight from the stored
// snapshot (metrics/threads are kept when a later check fails).
function lastKnownScreen(raw: string | undefined | null) {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    const failure =
      s.lastFailure && (!s.observedAt || Date.parse(s.lastFailure.observedAt) >= Date.parse(s.observedAt))
        ? { observedAt: String(s.lastFailure.observedAt), reason: String(s.lastFailure.reason ?? "unknown") }
        : null;
    if (!s.observedAt || !s.metrics) return { observedAt: null, responseNeeded: null, overSla: null, threads: [], failure };
    return {
      observedAt: String(s.observedAt),
      responseNeeded: typeof s.metrics.responseNeeded === "number" ? s.metrics.responseNeeded : null,
      overSla: typeof s.metrics.overSla === "number" ? s.metrics.overSla : null,
      threads: Array.isArray(s.threads)
        ? s.threads.slice(0, 10).map((t: { order?: string; buyer?: string; overSla?: boolean | null }) => ({
            order: String(t.order ?? ""),
            // Screen text carries Seller Central link chrome after the name.
            buyer: String(t.buyer ?? "").replace(/\s*©.*$/, "").trim(),
            overSla: t.overSla ?? null,
          }))
        : [],
      failure,
    };
  } catch {
    return null;
  }
}

function fmtDay(d: Date): string {
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "America/New_York",
  });
}

// ── Stale-while-revalidate (2026-10-26) ───────────────────────────────────
// The sidebar of every open tab polls this every 60 s, and a cold rebuild runs
// 25–65 s while Turso is degraded. Serve the last good answer at once (up to
// 10 min old) and rebuild in the background, one rebuild per query string at
// a time; only the very first call on a fresh instance waits for a build.
export const GET = dashboardSnapshot("summary", buildSummary);

async function buildSummary(rawStoreIds: string | null) {
  try {
    // Stage timings (2026-10-26): this is polled every 60 s by the sidebar of
    // every open tab, so a slow stage here is felt everywhere. Returned in
    // Server-Timing and logged.
    const t0 = Date.now();
    const timing: Record<string, number> = {};
    const mark = (k: string, since: number) => (timing[k] = Date.now() - since);
    const filter = await resolveStoreFilter(rawStoreIds);
    const now = new Date();
    const todayStart = startOfTodayET(now);
    const todayYmd = todayNY();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 86400000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);

    if (filter.noneSelected) return NextResponse.json(emptyResponse());

    const queueInScope = filter.amazonStoreIndexes.some(index => ACTIVE_CS_STORES.includes(index));
    const amazonStoreFilter = { storeIndex: { in: filter.amazonStoreIndexes } };
    const { walmartSelected, amazonStores } = filter;
    const walmartStoreFilter = filter.walmartStoreIndexes.length
      ? { storeIndex: { in: filter.walmartStoreIndexes } } : {};

    const [
      awaitingShipment,
      shippedToday,
      mailSource,
      activeClaims,
      healthSnapshots,
      adjustments,
      frozenIncidents30d,
      // Walmart
      walmartOrdersTotal30d,
      walmartOrdersToday,
      walmartReturnsRecent,
      walmartRefundsSum7d,
      walmartPerfLatest,
    ] = await Promise.all([
      prisma.amazonOrder.count({
        where: { status: "Unshipped", ...amazonStoreFilter },
      }),
      prisma.amazonOrder.count({
        where: {
          status: "Shipped",
          lastUpdateDate: { gte: todayStart },
          ...amazonStoreFilter,
        },
      }),
      // Same authority as Customer Hub / Cases. The Seller Central screen
      // is an independent cross-check; a failed OCR read is not a mail outage.
      queueInScope
        ? openThreads(now).then(dashboardCustomerQueue).catch(() => dashboardCustomerQueue(null))
        : { ...dashboardCustomerQueue(null), state: "out_of_scope" },
      // Active A-to-Z — same definition as the hub's "Active A-to-Z" card.
      prisma.atozzClaim.count({
        where: activeClaimsWhere("A_TO_Z", amazonStoreFilter),
      }),
      Promise.all(filter.amazonStoreIndexes.map(index =>
        prisma.accountHealthSnapshot.findFirst({
          where: { storeId: `store${index}` },
          orderBy: { createdAt: "desc" },
          select: { storeId: true, createdAt: true, accountHealthRating: true, accountState: true },
        })
      )).then(rows => rows.filter(row => row !== null)),
      // Both figures cover the same rolling window. Read those rows once.
      prisma.$queryRaw<Array<{ amount: number | null; unreviewed: bigint | number }>>`
        SELECT SUM("adjustmentAmount") AS amount,
               COUNT(CASE WHEN "reviewed" = 0 AND "disputeCaseId" IS NULL THEN 1 END) AS unreviewed
        FROM "ShippingAdjustment"
        WHERE "createdAt" >= ${thirtyDaysAgo.toISOString().replace("Z", "+00:00")}`
        .then(rows => rows[0]),
      // Frozen incidents in the last 30 days (complaint log). Kept for the
      // sidebar/API contract; the Dashboard tile now leads with the nightly
      // risk forecast below because nothing auto-populates this table. Excludes `outcome: ok` because those are non-incidents (we
      // log them for the regression model but the operator doesn't need
      // an alert for an order that arrived frozen as intended).
      prisma.frozenIncident.count({
        where: {
          createdAt: { gte: thirtyDaysAgo },
          outcome: { not: "ok" },
        },
      }),
      walmartSelected
        ? prisma.walmartOrder.count({
            where: {
              orderDate: { gte: thirtyDaysAgo },
              ...walmartStoreFilter,
            },
          })
        : 0,
      walmartSelected
        ? prisma.walmartOrder.count({
            where: {
              orderDate: { gte: todayStart },
              ...walmartStoreFilter,
            },
          })
        : 0,
      walmartSelected
        ? prisma.buyerMessage.count({
            where: {
              channel: "Walmart",
              walmartReturnId: { not: null },
              status: { in: ["NEW", "ANALYZED"] },
            },
          })
        : 0,
      walmartSelected
        ? prisma.walmartReconTransaction.aggregate({
            _sum: { amount: true },
            where: {
              transactionType: "Refunds",
              transactionPostedTimestamp: { gte: sevenDaysAgo },
              ...walmartStoreFilter,
            },
          })
        : { _sum: { amount: 0 } },
      walmartSelected
        ? prisma.walmartPerformanceSnapshot.findMany({
            orderBy: { capturedAt: "desc" },
            take: 50,
            where: walmartStoreFilter,
          })
        : [],
    ]);

    // ── Extra signals for the Dashboard (2026-10-18) ──────────────────────
    mark("db_batch1", t0);
    const tBatch2 = Date.now();
    const [
      ordersByStoreRaw,
      frozenRiskAlerts,
      latestSnapshot,
      recentReportJobs,
      lastAmazonMessage,
      labelsBoughtToday,
      adjustmentsCharged30d,
      lastOrdersSync,
      latestOrdersAttempt,
      mail24h,
    ] = await Promise.all([
      prisma.amazonOrder.groupBy({
        by: ["storeIndex"],
        where: { purchaseDate: { gte: thirtyDaysAgo }, ...amazonStoreFilter },
        _count: { _all: true },
        _max: { purchaseDate: true },
      }),
      // Nightly weather-risk forecast for frozen orders shipping today or
      // later, still awaiting the operator's decision.
      prisma.frozenRiskAlert.groupBy({
        by: ["riskLevel"],
        where: { shipDate: { gte: todayYmd }, status: "pending" },
        _count: { _all: true },
      }),
      prisma.accountHealthSnapshot.findFirst({
        where: { syncStatus: "done" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
      prisma.reportSyncJob.findMany({
        where: { createdAt: { gte: new Date(now.getTime() - 3 * 86400000) } },
        orderBy: { createdAt: "desc" },
        select: { storeId: true, status: true, error: true },
        take: 40,
      }),
      prisma.buyerMessage.findFirst({
        where: { channel: "Amazon" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
      // Labels actually bought today (ET) through the Shipping Labels page —
      // /api/shipping/buy flips the plan item to "bought". There is no
      // dedicated purchasedAt column, so updatedAt is the purchase moment.
      // The Dashboard "Shipping progress" panel used the Amazon
      // status=Shipped count instead, which isn't labels at all.
      //
      // Every bought row carries its tracking number (0 bought rows without
      // one, 2026-10-26) and that column is indexed. Filtering on status +
      // updatedAt alone scanned all ~150k plan rows (20 s; 70–87 s during
      // Turso's us-east-1 incident) and every 60 s sidebar poll held a pool
      // client that long — /shipping hit 504. Seeking the index and then
      // checking ~2.5k fat rows still took 29 s+ on a cold cache, so: take the
      // 300 newest tracked rowids from the index alone (covering, no row
      // reads; `+rowid` keeps the planner off a full rowid-order scan), then
      // read just those rows. 300 tracked rows ≈ 2.5 weeks of purchases.
      // Never fails the summary: null on error.
      prisma.$queryRaw<Array<{ n: number | bigint }>>`
        SELECT COUNT(*) AS n FROM "ShippingPlanItem"
        WHERE rowid IN (
          SELECT rowid FROM "ShippingPlanItem"
          WHERE "trackingNumber" > '' ORDER BY +rowid DESC LIMIT 300
        )
        AND "status" = 'bought'
        AND "updatedAt" >= ${todayStart.toISOString().replace("Z", "+00:00")}`
        .then((r) => Number(r[0]?.n ?? 0))
        .catch((e) => {
          console.warn("[dashboard/summary] labels bought today failed:", e);
          return null;
        }),
      // "Charged" on the /adjustments dispute board for its "30 days" preset
      // (today-29 … today ET, by the charge's own adjustmentDate, Amazon
      // board accounts, charges only). The old tile summed every row by
      // ingest time (createdAt) and netted credits — a number the page
      // never showed.
      prisma.shippingAdjustment.aggregate({
        _sum: { adjustmentAmount: true },
        _count: { _all: true },
        where: {
          channel: "Amazon",
          storeId: { in: BOARD_STORE_IDS },
          adjustmentAmount: { lt: 0 },
          adjustmentDate: {
            gte: new Date(new Date(`${todayYmd}T12:00:00Z`).getTime() - 29 * 86400000)
              .toISOString()
              .slice(0, 10),
          },
        },
      }),
      // Freshness of the Amazon ORDERS feed specifically (cron writes
      // jobName "orders-amazon" since 2026-10-18).
      prisma.syncLog.findFirst({
        where: { jobName: { in: ["orders-amazon", "all"] }, status: "done" },
        orderBy: { completedAt: "desc" },
        select: { completedAt: true },
      }),
      prisma.syncLog.findFirst({
        where: { jobName: "orders-amazon" },
        orderBy: { startedAt: "desc" },
        select: { status: true, error: true, startedAt: true },
      }),
      // Buyer mail that arrived in the last 24h (store1) — history, shown as
      // a secondary hint next to the last verified screen count.
      prisma.buyerMessage.count({
        where: {
          channel: "Amazon",
          storeIndex: 1,
          direction: "incoming",
          createdAt: { gte: new Date(now.getTime() - 86400000) },
        },
      }),
    ]);

    // Last known-good run — used to report how long the feed has ACTUALLY
    // been down when the latest attempt errored (latestOrdersAttempt.startedAt
    // is misleadingly recent since the cron keeps retrying on schedule).
    const lastOrdersSuccess =
      latestOrdersAttempt?.status === "error"
        ? await prisma.syncLog.findFirst({
            where: { jobName: "orders-amazon", status: "done" },
            orderBy: { startedAt: "desc" },
            select: { startedAt: true },
          })
        : null;

    const ordersByStore = ordersByStoreRaw
      .filter((r) => r.storeIndex != null)
      .map((r) => ({
        storeIndex: r.storeIndex as number,
        count: r._count._all,
        lastOrderAt: r._max.purchaseDate?.toISOString() ?? null,
      }))
      .sort((a, b) => a.storeIndex - b.storeIndex);

    const riskCount = (levels: string[]) =>
      frozenRiskAlerts
        .filter((r) => levels.includes(r.riskLevel))
        .reduce((n, r) => n + r._count._all, 0);
    const frozenRiskElevated = riskCount(["medium", "high", "critical"]);
    const frozenRiskLow = riskCount(["low"]);

    // Plain-English list of broken data feeds, rendered as one banner on the
    // Dashboard so a dead source is visible instead of reading as "0".
    const dataIssues: string[] = [];
    const latestJobByStore = new Map<string, (typeof recentReportJobs)[number]>();
    for (const j of recentReportJobs) {
      if (!latestJobByStore.has(j.storeId)) latestJobByStore.set(j.storeId, j);
    }
    const activeIdx = new Set(amazonStores.map((st) => `store${st.storeIndex}`));
    const denied = [...latestJobByStore.values()]
      .filter((j) => activeIdx.has(j.storeId))
      .filter((j) => j.status === "error" && /\b403\b/.test(j.error ?? ""))
      .map((j) => j.storeId.replace("store", "S"))
      .sort();
    if (denied.length > 0) {
      const lwaExpired = [...latestJobByStore.values()]
        .filter((j) => activeIdx.has(j.storeId))
        .filter((j) => /LWA/i.test(j.error ?? "") && /expired/i.test(j.error ?? ""))
        .map((j) => j.storeId.replace("store", "S"))
        .sort();
      dataIssues.push(
        `Amazon SP-API access denied (403) for ${denied.join(", ")} — orders, sales and health for ${denied.length === 1 ? "this store" : "these stores"} are not updating.` +
          (lwaExpired.length
            ? ` ${lwaExpired.join(", ")}: LWA client secret expired — renew it in Developer Central.`
            : "")
      );
    }
    for (const r of ordersByStore) {
      const label = amazonStores.find((s) => s.storeIndex === r.storeIndex)?.name ?? `S${r.storeIndex}`;
      if (r.lastOrderAt && now.getTime() - new Date(r.lastOrderAt).getTime() > 3 * 86400000) {
        dataIssues.push(`${label}: no new orders since ${fmtDay(new Date(r.lastOrderAt))}.`);
      }
    }
    // Orders feed itself — catches auth failures (LWA invalid_client,
    // refresh token revoked) that never produce an HTTP 403 and so were
    // invisible to the check above. Keyed off the latest attempt of ANY
    // outcome so a string of `error` rows (every cron tick failing the
    // same way) is reported even though the last *success* may be recent.
    const ordersSyncAgeMs = latestOrdersAttempt
      ? now.getTime() - latestOrdersAttempt.startedAt.getTime()
      : Infinity;
    // Age alone isn't enough: the cron retries every 2h on schedule, so a
    // persistent failure (e.g. invalid_client for 30h straight, 2026-10-21)
    // always has a FRESH "latest attempt" timestamp even though every single
    // attempt errored — age-only never crossed the threshold and the banner
    // never fired. An error status is itself stale regardless of how recent.
    const ordersStale = ordersSyncAgeMs > ORDERS_STALE_MS || latestOrdersAttempt?.status === "error";
    if (ordersStale) {
      dataIssues.push(
        latestOrdersAttempt?.status === "error"
          ? `Amazon orders sync failing since ${fmtDay(lastOrdersSuccess?.startedAt ?? latestOrdersAttempt.startedAt)}: ${latestOrdersAttempt.error ?? "unknown error"}.`
          : `Amazon orders sync: no run${latestOrdersAttempt ? ` since ${fmtDay(latestOrdersAttempt.startedAt)}` : ""} — Sales/Awaiting ship may be stale.`
      );
    }
    const healthStale =
      !latestSnapshot || now.getTime() - latestSnapshot.createdAt.getTime() > STALE_MS;
    if (healthStale) {
      dataIssues.push(
        `Account Health: no fresh report${latestSnapshot ? ` since ${fmtDay(latestSnapshot.createdAt)}` : ""}.`
      );
    }
    const csLastKnown = queueInScope && mailSource.stale ? lastKnownScreen(
      (await prisma.setting.findUnique({ where: { key: SCREEN_KEY }, select: { value: true } }).catch(() => null))?.value
    ) : null;
    if (queueInScope && mailSource.stale) {
      dataIssues.push("Customer Hub: the current reply queue could not be verified from Amazon mail or Hub intake. Check Cases before acting.");
    }

    // Procurement (Veeqo) is unfiltered — the API doesn't expose a per-store
    // dimension that maps to our Store table cleanly. Surface it as-is.
    mark("db_batch2", tBatch2);
    let procurementOrdersToBuy = 0;
    let procurementError: string | null = null;
    const tProcurement = Date.now();
    try {
      const cards = await fetchProcurementCards();
      const distinctOrders = new Set<string>();
      for (const c of cards) distinctOrders.add(c.orderId);
      procurementOrdersToBuy = distinctOrders.size;
    } catch (err) {
      console.error("[dashboard/summary] procurement count failed:", err);
      if (isVeeqoAuthError(err)) procurementError = VEEQO_KEY_REJECTED_MESSAGE;
    }
    mark("veeqo_procurement", tProcurement);

    // Match the Account Health hero "At Risk" card: AHR < 200 only.
    const healthIssues = healthSnapshots.filter(
      (s) =>
        typeof s.accountHealthRating === "number" &&
        s.accountHealthRating < 200
    ).length;
    const healthDeactivated = healthSnapshots.filter(
      (s) => s.accountState === "DEACTIVATED"
    ).length;

    const latestPerf = new Map<string, (typeof walmartPerfLatest)[number]>();
    for (const s of walmartPerfLatest) {
      const key = `${s.windowDays}|${s.metric}`;
      if (!latestPerf.has(key)) latestPerf.set(key, s);
    }
    // Same alignment for Walmart: only count metrics Walmart itself
    // labels URGENT (status field comes from persist-performance.ts which
    // honours performanceRiskLevel). `!isHealthy` includes "Monitor"
    // rows that Walmart doesn't escalate yet — those don't belong in the
    // top-line badge either.
    const walmartHealthIssues = Array.from(latestPerf.values()).filter(
      (s) => s.status === "URGENT"
    ).length;

    const walmartPayload = walmartSelected
      ? {
          ordersTotal30d: walmartOrdersTotal30d as number,
          ordersToday: walmartOrdersToday as number,
          returnsPending: walmartReturnsRecent as number,
          refundsLast7d: Math.abs(
            (walmartRefundsSum7d as { _sum: { amount: number | null } })._sum
              .amount || 0
          ),
          healthIssues: walmartHealthIssues,
          healthStatus:
            walmartPerfLatest.length === 0
              ? ("no-data" as const)
              : walmartHealthIssues === 0
                ? ("healthy" as const)
                : walmartHealthIssues < 3
                  ? ("warning" as const)
                  : ("critical" as const),
        }
      : null;

    // syncedAt should reflect when the DB last received fresh data from
    // marketplaces — not when the operator's browser last hit this
    // endpoint. We grab the most recent successful SyncLog entry; the
    // header chip then shows e.g. "Synced 18m ago" so stale dashboards
    // are obvious instead of always reading "Synced just now".
    // "Synced Xh ago" = when the Amazon orders feed last ran successfully.
    // Was the newest SyncLog of ANY job — a Walmart poll or a registry
    // heartbeat kept it green while store3 orders 403'd for 11 days.
    const syncedAt =
      lastOrdersSync?.completedAt?.toISOString() ?? new Date(0).toISOString();
    console.log(
      `[timing] /api/dashboard/summary ${JSON.stringify({ ...timing, total: Date.now() - t0 })}`,
    );

    return NextResponse.json({
      orders: {
        total30d: ordersByStore.reduce((sum, row) => sum + row.count, 0),
        awaitingShipment,
        shippedToday,
        // From the per-store groupBy: the old storeIndex:1/2 counts spread
        // the store filter AFTER the index, so with a filter set "store2"
        // silently returned store1's number (515 vs 0).
        store1: ordersByStore.find((r) => r.storeIndex === 1)?.count ?? 0,
        store2: ordersByStore.find((r) => r.storeIndex === 2)?.count ?? 0,
      },
      customerService: {
        ...mailSource,
        lastKnown: csLastKnown,
        mail24h,
      },
      claims: { active: activeClaims },
      ordersByStore,
      labelsBoughtToday,
      customerHub: {
        // Response needed only; independent metrics must never be summed.
        attention: mailSource.openCases,
        mailCountUnknown: mailSource.stale,
        lastSuccessfulCheckAt: mailSource.lastSuccessfulCheckAt,
        lastAmazonMessageAt: lastAmazonMessage?.createdAt.toISOString() ?? null,
        stale: mailSource.stale,
      },
      health: {
        issues: healthIssues,
        deactivated: healthDeactivated,
        lastSnapshotAt: latestSnapshot?.createdAt.toISOString() ?? null,
        stale: healthStale,
      },
      procurement: { ordersToBuy: procurementOrdersToBuy, error: procurementError },
      frozen: {
        incidents30d: frozenIncidents30d,
        riskElevated: frozenRiskElevated,
        riskLow: frozenRiskLow,
      },
      dataIssues,
      adjustments: {
        charged30d: {
          amount: Math.abs(adjustmentsCharged30d._sum.adjustmentAmount ?? 0),
          count: adjustmentsCharged30d._count._all,
        },
        monthlyTotal: Number(adjustments?.amount ?? 0),
        unreviewed: Number(adjustments?.unreviewed ?? 0),
      },
      walmart: walmartPayload,
      syncedAt,
      sync: {
        ordersStale,
        ordersLastAttemptAt: latestOrdersAttempt?.startedAt.toISOString() ?? null,
        ordersLastError: latestOrdersAttempt?.status === "error" ? latestOrdersAttempt.error : null,
      },
    }, {
      headers: {
        "Server-Timing": Object.entries({ ...timing, total: mark("total", t0) })
          .map(([k, v]) => `${k};dur=${v}`)
          .join(", "),
      },
    });
  } catch (error) {
    console.error("[dashboard/summary] GET failed:", error);
    return NextResponse.json(
      { error: "Failed to load dashboard summary" },
      { status: 500 }
    );
  }
}

function emptyResponse() {
  return {
    orders: {
      total30d: 0,
      awaitingShipment: 0,
      shippedToday: 0,
      store1: 0,
      store2: 0,
    },
    customerService: { ...dashboardCustomerQueue(null), state: "out_of_scope" },
    claims: { active: 0 },
    ordersByStore: [],
    labelsBoughtToday: 0,
    customerHub: { attention:null, lastAmazonMessageAt: null, stale: true },
    health: { issues: 0, lastSnapshotAt: null, stale: false },
    procurement: { ordersToBuy: 0 },
    frozen: { incidents30d: 0, riskElevated: 0, riskLow: 0 },
    dataIssues: [],
    adjustments: { monthlyTotal: 0, unreviewed: 0 },
    walmart: null,
    syncedAt: new Date().toISOString(),
    sync: { ordersStale: false, ordersLastAttemptAt: null, ordersLastError: null },
  };
}
