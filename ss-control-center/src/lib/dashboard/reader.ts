// A reader lives only inside one signed-in application shell.
const etDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
type Entry = { at: number; received: number; epoch: number; data: unknown };
const analytics = (url: string) => url.startsWith("/api/dashboard/");

export function createDashboardReader(fetcher: typeof fetch = fetch) {
  const values = new Map<string, Entry>();
  const pending = new Map<string, { epoch: number; fresh: boolean; promise: Promise<unknown> }>();
  const subscribers = new Map<string, Set<() => void>>();
  let epoch = 0;

  function subscribe(url: string, notify: () => void) {
    const group = subscribers.get(url) ?? new Set<() => void>();
    group.add(notify);
    subscribers.set(url, group);
    return () => {
      group.delete(notify);
      if (!group.size) subscribers.delete(url);
    };
  }

  function retained<T>(url: string) {
    const hit = values.get(url);
    const now = Date.now();
    if (!hit || now - hit.at >= 600_000 || etDay.format(hit.at) !== etDay.format(now)) return undefined;
    return { data: hit.data as T, at: hit.at };
  }

  function peek<T>(url: string, maxAge: number): T | undefined {
    const hit = values.get(url);
    if (hit && hit.epoch === (analytics(url) ? epoch : 0) && Date.now() - hit.received < maxAge)
      return hit.data as T;
  }

  async function read<T>(url: string, maxAge: number, fresh = false): Promise<T> {
    const generation = analytics(url) ? epoch : 0;
    const previous = values.get(url);
    const flight = pending.get(url);
    const force = fresh || !!(previous && previous.epoch !== generation);
    if (flight?.epoch === generation && (!force || flight.fresh)) return flight.promise as Promise<T>;
    if (!force) {
      const hit = peek<T>(url, maxAge);
      if (hit !== undefined) return hit;
    }
    const target = force && analytics(url) ? url + (url.includes("?") ? "&" : "?") + "fresh=1" : url;
    const promise: Promise<T> = fetcher(target).then(async res => {
      if (!res.ok) {
        if ((res.status === 401 || res.status === 403) && pending.get(url)?.promise === promise) {
          values.delete(url);
          subscribers.get(url)?.forEach(notify => notify());
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const body: T = await res.json();
      if (pending.get(url)?.promise === promise && generation === (analytics(url) ? epoch : 0)) {
        values.delete(url);
        if (values.size >= 32) values.delete(values.keys().next().value!);
        const received = Date.now();
        const asOf = Date.parse((body as { snapshotAt?: string } | null)?.snapshotAt ?? "");
        values.set(url, { received, at: Number.isFinite(asOf) ? Math.min(asOf, received) : received, epoch: generation, data: body });
        subscribers.get(url)?.forEach(notify => notify());
      }
      return body;
    }).finally(() => {
      if (pending.get(url)?.promise === promise) pending.delete(url);
    });
    pending.set(url, { epoch: generation, fresh: force, promise });
    return promise;
  }

  return { peek, retained, read, subscribe, invalidateAnalytics: () => { epoch++; } };
}

export type DashboardReader = ReturnType<typeof createDashboardReader>;
