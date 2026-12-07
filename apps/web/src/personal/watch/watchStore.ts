import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { canSettleWhenDone } from "../settleWhenDone/settleWhenDoneStore";
import { requestPrimaryServer } from "../primaryServerRequest";

/** The server's route (apps/server/src/personal/watch.ts) owns the list and clears it on settle. */
const ROUTE = "/api/personal/watch";

interface WatchState {
  /** A mirror of the server's watched threads, by thread key. */
  watched: Record<string, true>;
}

export const useWatchStore = create<WatchState>()(() => ({ watched: {} }));

export function useIsWatched(threadKey: string): boolean {
  return useWatchStore((state) => threadKey in state.watched);
}

/** Only this machine's server keeps the list; a linked environment's threads can't be watched. */
export const canWatch = (threadRef: ScopedThreadRef): boolean => canSettleWhenDone(threadRef);

const request = (init?: { method: "POST"; body: string }) => requestPrimaryServer(ROUTE, init);

/** Replaces the mirror with the server's list. */
export async function refreshWatch(environmentId: EnvironmentId): Promise<void> {
  const body = (await request()) as { threadIds?: ReadonlyArray<string> };
  const watched: Record<string, true> = {};
  for (const threadId of body.threadIds ?? []) {
    watched[scopedThreadKey({ environmentId, threadId } as ScopedThreadRef)] = true;
  }
  useWatchStore.setState({ watched });
}

function setLocal(key: string, on: boolean) {
  useWatchStore.setState((state) => {
    if (on === key in state.watched) return state;
    if (on) return { watched: { ...state.watched, [key]: true } };
    const { [key]: _removed, ...rest } = state.watched;
    return { watched: rest };
  });
}

/**
 * Watches or stops watching the thread on the server and returns whether it is now watched. The
 * mirror moves at once; a failed request puts it back and calls `onError`.
 */
export function toggleWatch(
  threadRef: ScopedThreadRef,
  onError: (error: unknown) => void = () => {},
): boolean {
  const key = scopedThreadKey(threadRef);
  const watched = !(key in useWatchStore.getState().watched);
  setLocal(key, watched);
  request({
    method: "POST",
    body: JSON.stringify({ threadId: threadRef.threadId, watched }),
  }).catch((error: unknown) => {
    setLocal(key, !watched);
    onError(error);
  });
  return watched;
}
