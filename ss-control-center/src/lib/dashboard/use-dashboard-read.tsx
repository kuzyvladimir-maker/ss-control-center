"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMe } from "@/lib/auth/use-me";
import { createDashboardReader, type DashboardReader } from "./reader";

const Reads = createContext<DashboardReader | null>(null);

export function DashboardReadProvider({ children }: { children: ReactNode }) {
  const { user, loading } = useMe();
  const scope = user && JSON.stringify([user.id, user.role, [...user.modules].sort()]);
  const reader = useMemo(() => scope ? createDashboardReader() : null, [scope]);
  return <Reads.Provider value={loading ? null : reader}>{children}</Reads.Provider>;
}

export const useDashboardReader = () => useContext(Reads);

interface ReadState<T> {
  lastGoodAt?: number;
  url: string;
  reader: DashboardReader;
  data?: T;
  error?: string;
}

export function useDashboardRead<T>(
  url: string | null,
  { refresh = 0, poll = 0, maxAge = 30_000 } = {},
) {
  const reader = useContext(Reads);
  const [state, setState] = useState<ReadState<T>>();
  const { loading } = useMe();
  const previousRefresh = useRef(refresh);
  useEffect(() => {
    const fresh = refresh !== previousRefresh.current;
    previousRefresh.current = refresh;
    if (!reader || !url) return;
    let active = true;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    let checkedSnapshot: string | undefined;
    const load = (force = false) => {
      reader.read<T>(url, maxAge, force).then(
        () => {
          const current = reader.peek<T>(url, maxAge);
          if (!active || current === undefined) return;
          setState({ url, reader, data: current });
          const at = (current as { snapshotAt?: string } | null)?.snapshotAt;
          if (!poll && at && at !== checkedSnapshot && Date.now() - Date.parse(at) > 60_000) {
            checkedSnapshot = at;
            clearTimeout(recheck);
            recheck = setTimeout(onVisible, maxAge + 5000);
          }
        },
        err => {
          const last = reader.retained<T>(url);
          if (active) setState({ url, reader, data: last?.data, lastGoodAt: last?.at, error: String(err) });
        },
      );
    };
    const unsubscribe = reader.subscribe(url, () => {
      if (active) setState({ url, reader, data: reader.peek<T>(url, maxAge) });
    });
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    // A background tab may finish its initial page load, but its recurring
    // polls only resume when there is an operator looking at the page.
    load(fresh);
    const id = poll ? setInterval(onVisible, poll) : undefined;
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      unsubscribe();
      clearInterval(id);
      clearTimeout(recheck);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url, reader, refresh, poll, maxAge]);

  if (url && !loading && !reader) return { data: undefined, lastGoodAt: undefined, error: "Session unavailable" };
  if (url && reader && state?.url === url && state.reader === reader) return state;
  return { data: url && reader ? reader.peek<T>(url, maxAge) : undefined, lastGoodAt: undefined, error: undefined };
}
