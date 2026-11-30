"use client";

import { createContext, useContext, useState } from "react";

interface MobileNavContextValue {
  collapsed: ReadonlySet<string>;
  toggleDiv: (num: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
}

const MobileNavContext = createContext<MobileNavContextValue | null>(null);

export function MobileNavProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => new Set(["1", "2", "3", "5"]));
  const toggleDiv = (num: string) => setCollapsed(previous => {
    const next = new Set(previous);
    if (next.has(num)) next.delete(num);
    else next.add(num);
    return next;
  });
  return (
    <MobileNavContext.Provider value={{ open, setOpen, collapsed, toggleDiv }}>
      {children}
    </MobileNavContext.Provider>
  );
}

export function useMobileNav(): MobileNavContextValue {
  const ctx = useContext(MobileNavContext);
  if (!ctx) {
    throw new Error("useMobileNav must be used inside <MobileNavProvider>");
  }
  return ctx;
}
