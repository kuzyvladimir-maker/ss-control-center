"use client";

import { useSyncExternalStore } from "react";

export const CASE_URL_EVENT = "cs-case-url-change";

let fallbackMessageId: string | null = null;

function readMessageIdFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  if (window.location && typeof window.location.search === "string") {
    return new URLSearchParams(window.location.search).get("message");
  }
  return fallbackMessageId;
}

export function openCaseInUrl(messageId: string | null): void {
  fallbackMessageId = messageId;
  if (typeof window === "undefined") return;
  if (window.location && window.history && typeof window.history.pushState === "function") {
    const url = new URL(window.location.href);
    if (messageId) {
      url.searchParams.set("message", messageId);
      // A case lives on the Cases section: closing it returns there, not to the dashboard.
      url.searchParams.set("tab", "cases");
    } else {
      url.searchParams.delete("message");
    }
    window.history.pushState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }
  window.dispatchEvent(
    new CustomEvent(CASE_URL_EVENT, { detail: { messageId } })
  );
}

function subscribeCaseId(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("popstate", listener);
  window.addEventListener(CASE_URL_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(CASE_URL_EVENT, listener);
  };
}

export function useSelectedCaseId(): string | null {
  return useSyncExternalStore(
    subscribeCaseId,
    readMessageIdFromLocation,
    () => null
  );
}

// ── Sections of the hub (the tab in the address) ─────────────────────

export const HUB_TABS = ["dashboard", "cases", "history", "atoz", "chargebacks", "feedback"] as const;
export type HubTabKey = (typeof HUB_TABS)[number];

function readTabFromLocation(): HubTabKey {
  if (typeof window === "undefined" || !window.location || typeof window.location.search !== "string") return fallbackMessageId ? "cases" : "dashboard";
  const sp = new URLSearchParams(window.location.search);
  if (sp.get("message")) return "cases";
  const tab = sp.get("tab");
  // "messages" is what this section was called before the three-tab layout: old links keep working.
  if (tab === "messages") return "cases";
  return (HUB_TABS as readonly string[]).includes(tab ?? "") ? (tab as HubTabKey) : "dashboard";
}

/** Switch the section. Leaving Cases closes the open case; the dashboard is the address without a tab. */
export function openHubTab(tab: HubTabKey): void {
  if (typeof window === "undefined") return;
  if (tab !== "cases") fallbackMessageId = null;
  if (window.location && window.history && typeof window.history.pushState === "function") {
    const url = new URL(window.location.href);
    if (tab === "dashboard") url.searchParams.delete("tab");
    else url.searchParams.set("tab", tab);
    if (tab !== "cases") url.searchParams.delete("message");
    window.history.pushState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }
  window.dispatchEvent(new CustomEvent(CASE_URL_EVENT, { detail: { tab } }));
}

export function useHubTab(): HubTabKey {
  return useSyncExternalStore(subscribeCaseId, readTabFromLocation, () => "dashboard" as HubTabKey);
}
