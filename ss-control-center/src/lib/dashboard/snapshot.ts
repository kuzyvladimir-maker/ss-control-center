import { unstable_cache } from "next/cache";
import { after, NextRequest, NextResponse } from "next/server";
import { todayNY } from "@/lib/shipping/dates";

type Snapshot = { at: number; body: Record<string, unknown>; timing: string | null };
const FRESH_MS = 30_000;
const MAX_AGE_MS = 10 * 60_000;
export const DASHBOARD_TAG = "executive-dashboard-v2";
// All dashboard route instances observe the same sync generation. This also
// invalidates locally held store selections without persisting every combination.
const revision = unstable_cache(async () => Date.now(), [DASHBOARD_TAG, "revision"], {
  revalidate: false, tags: [DASHBOARD_TAG],
});

// Cache only authenticated, common store aggregates on the server. The
// session gate still runs on every GET. Filter variants never populate the
// persistent cache; the per-instance cache is bounded. No scheduled warming.
export function dashboardSnapshot(
  name: string,
  build: (rawStoreIds: string | null) => Promise<NextResponse>,
) {
  const recent = new Map<string, Snapshot>();
  const pending = new Map<string, { fresh: boolean; promise: Promise<Snapshot> }>();

  function load(key: string, stores: string | null, fresh = false) {
    const flight = pending.get(key);
    if (flight && (!fresh || flight.fresh)) return flight.promise;
    const at = Date.now();
    const promise: Promise<Snapshot> = build(stores).then(async response => {
      if (!response.ok) throw new Error(`Dashboard ${name} returned ${response.status}`);
      const snapshot = { at, body: await response.json(), timing: response.headers.get("Server-Timing") };
      if (pending.get(key)?.promise === promise) {
        recent.delete(key);
        if (recent.size >= 16) recent.delete(recent.keys().next().value!);
        recent.set(key, snapshot);
      }
      return snapshot;
    }).finally(() => {
      if (pending.get(key)?.promise === promise) pending.delete(key);
    });
    pending.set(key, { fresh, promise });
    return promise;
  }

  const saved = unstable_cache((key: string) => load(key, null),
    [DASHBOARD_TAG, name], { revalidate: FRESH_MS / 1000, tags: [DASHBOARD_TAG] });

  return async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams;
    const raw = params.get("storeIds");
    const stores = raw === null ? null : [...new Set(raw.split(",").map(s => s.trim()).filter(Boolean))].sort().join(",");
    const day = todayNY();
    const fresh = params.get("fresh") === "1";
    try {
      const persistent = !!process.env.VERCEL;
      const generation = persistent ? await revision() : 0;
      const key = JSON.stringify([day, stores, generation]);
      let snapshot = recent.get(key);
      if (fresh) {
        snapshot = await load(key, stores, true);
      } else if (!snapshot || Date.now() - snapshot.at >= FRESH_MS) {
        if (stores === null && persistent) {
          // Shared between function instances. Next revalidates a stale hit
          // on demand; the ET day key prevents yesterday becoming "today".
          const stored = await saved(key);
          snapshot = recent.get(key) ?? snapshot;
          if (!snapshot || stored.at > snapshot.at) snapshot = stored;
        } else if (snapshot && Date.now() - snapshot.at < MAX_AGE_MS) {
          after(() => load(key, stores).then(() => undefined, () => undefined));
        }
        if (!snapshot || Date.now() - snapshot.at >= MAX_AGE_MS) snapshot = await load(key, stores);
      }
      const age = String(Math.floor((Date.now() - snapshot.at) / 1000));
      return NextResponse.json({ ...snapshot.body, snapshotAt: new Date(snapshot.at).toISOString() }, {
        headers: {
          "Cache-Control": "private, no-store",
          "X-Dashboard-Age-S": age,
          ...(name === "summary" ? { "X-Summary-Age-S": age } : {}),
          ...(snapshot.timing ? { "Server-Timing": snapshot.timing } : {}),
        },
      });
    } catch (error) {
      console.error(`[dashboard/${name}]`, error instanceof Error ? error.message : "read failed");
      return NextResponse.json({ error: `Failed to load ${name}` }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  };
}
