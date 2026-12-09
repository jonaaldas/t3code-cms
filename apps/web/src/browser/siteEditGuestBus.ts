import type { SiteEditHostMessage } from "@t3tools/contracts";

type GuestListener = (message: unknown) => void;

const senders = new Map<string, (message: SiteEditHostMessage) => void>();
const listeners = new Map<string, Set<GuestListener>>();

/** Called by the webview host that owns the guest for `runtimeTabId`. */
export function attachSiteEditGuest(
  runtimeTabId: string,
  send: (message: SiteEditHostMessage) => void,
): () => void {
  senders.set(runtimeTabId, send);
  return () => {
    if (senders.get(runtimeTabId) === send) senders.delete(runtimeTabId);
  };
}

export function emitSiteEditGuestMessage(runtimeTabId: string, message: unknown): void {
  for (const listener of listeners.get(runtimeTabId) ?? []) listener(message);
}

export function sendToSiteEditGuest(runtimeTabId: string, message: SiteEditHostMessage): void {
  senders.get(runtimeTabId)?.(message);
}

export function subscribeSiteEditGuest(runtimeTabId: string, listener: GuestListener): () => void {
  const set = listeners.get(runtimeTabId) ?? new Set();
  set.add(listener);
  listeners.set(runtimeTabId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(runtimeTabId);
  };
}
