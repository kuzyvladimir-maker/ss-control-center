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
