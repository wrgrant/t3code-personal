import type { ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

/**
 * The call in progress, for screens outside the call's thread (README: phoneCallPill): the thread
 * list's call pill and its row's call mark. `voiceCallStore` writes it; it carries no native code,
 * so the thread list can read it without loading the call's audio stack.
 */
export interface ActiveCall {
  readonly threadRef: ScopedThreadRef;
  /** The name CallKit shows: the thread's title when the call started. */
  readonly title: string;
  /** Epoch ms the call went live; null while it connects. */
  readonly startedAt: number | null;
}

let current: ActiveCall | null = null;
const listeners = new Set<() => void>();

export function setActiveCall(next: ActiveCall | null): void {
  if (
    next === current ||
    (next !== null &&
      current !== null &&
      next.threadRef.environmentId === current.threadRef.environmentId &&
      next.threadRef.threadId === current.threadRef.threadId &&
      next.title === current.title &&
      next.startedAt === current.startedAt)
  ) {
    return;
  }
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => current;

export function useActiveCall(): ActiveCall | null {
  return useSyncExternalStore(subscribe, read, read);
}

export const isCallThread = (
  call: ActiveCall | null,
  environmentId: string,
  threadId: string,
): boolean =>
  call !== null &&
  call.threadRef.environmentId === environmentId &&
  call.threadRef.threadId === threadId;

/** True while a call runs in this thread. */
export function useIsCallThread(environmentId: string, threadId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isCallThread(current, environmentId, threadId),
    () => isCallThread(current, environmentId, threadId),
  );
}
