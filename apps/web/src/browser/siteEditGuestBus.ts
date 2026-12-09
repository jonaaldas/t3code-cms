import type { SiteEditHostMessage } from "@t3tools/contracts";

type GuestListener = (message: unknown) => void;

export interface SiteEditGuestState {
  /** The loaded page was built with the site-edit dev transform. */
  readonly ready: boolean;
  readonly active: boolean;
}

const IDLE: SiteEditGuestState = { ready: false, active: false };

// Lives beside the webview, not the panel, so a remounted panel sees the guest as it is.
const senders = new Map<string, (message: SiteEditHostMessage) => void>();
const listeners = new Map<string, Set<GuestListener>>();
const states = new Map<string, SiteEditGuestState>();
const stateListeners = new Set<() => void>();

const setState = (runtimeTabId: string, next: SiteEditGuestState) => {
  states.set(runtimeTabId, next);
  for (const listener of stateListeners) listener();
};

/** Called by the webview host that owns the guest for `runtimeTabId`. */
export function attachSiteEditGuest(
  runtimeTabId: string,
  send: (message: SiteEditHostMessage) => void,
): () => void {
  senders.set(runtimeTabId, send);
  return () => {
    if (senders.get(runtimeTabId) !== send) return;
    senders.delete(runtimeTabId);
    states.delete(runtimeTabId);
    for (const listener of stateListeners) listener();
  };
}

/** A full navigation loads a fresh preload, which announces itself again if it can edit. */
export function resetSiteEditGuestPage(runtimeTabId: string): void {
  const state = states.get(runtimeTabId);
  if (state?.ready) setState(runtimeTabId, { ...state, ready: false });
}

export function emitSiteEditGuestMessage(runtimeTabId: string, message: unknown): void {
  const type = (message as { type?: unknown } | null)?.type;
  const state = states.get(runtimeTabId) ?? IDLE;
  if (type === "ready") {
    setState(runtimeTabId, { ...state, ready: true });
    if (state.active) senders.get(runtimeTabId)?.({ type: "mode", enabled: true });
  } else if (type === "exit") {
    setSiteEditActive(runtimeTabId, false);
  }
  for (const listener of listeners.get(runtimeTabId) ?? []) listener(message);
}

export function setSiteEditActive(runtimeTabId: string, active: boolean): void {
  setState(runtimeTabId, { ...(states.get(runtimeTabId) ?? IDLE), active });
  senders.get(runtimeTabId)?.({ type: "mode", enabled: active });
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

export function subscribeSiteEditGuestState(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

export const readSiteEditGuestState = (runtimeTabId: string | null): SiteEditGuestState =>
  (runtimeTabId ? states.get(runtimeTabId) : undefined) ?? IDLE;
