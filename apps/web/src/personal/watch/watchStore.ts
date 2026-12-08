import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";

/** The server's route (apps/server/src/personal/watch.ts) owns the list and clears it on settle. */
const ROUTE = "/api/personal/watch";

interface WatchState {
  /** A mirror of the server's watched threads, by thread key. */
  watched: Record<string, true>;
  /** Each environment's watched keys, so one environment's refresh leaves the others' marks. */
  byEnvironment: Record<string, ReadonlyArray<string>>;
  /** Environments whose server answered the list without the fork's route (an upstream server). */
  unserved: Record<string, true>;
}

export const useWatchStore = create<WatchState>()(() => ({
  watched: {},
  byEnvironment: {},
  unserved: {},
}));

export function useIsWatched(threadKey: string): boolean {
  return useWatchStore((state) => threadKey in state.watched);
}

/** The thread's own server keeps its watch, so any environment running the fork server offers it. */
export function canWatch(threadRef: ScopedThreadRef): boolean {
  return !(threadRef.environmentId in useWatchStore.getState().unserved);
}

const isNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 404;

function setEnvironmentWatched(environmentId: EnvironmentId, keys: ReadonlyArray<string>) {
  useWatchStore.setState((state) => {
    const watched: Record<string, true> = { ...state.watched };
    for (const key of state.byEnvironment[environmentId] ?? []) delete watched[key];
    for (const key of keys) watched[key] = true;
    return { watched, byEnvironment: { ...state.byEnvironment, [environmentId]: keys } };
  });
}

/** Replaces the environment's part of the mirror with its server's list. */
export async function refreshWatch(environmentId: EnvironmentId): Promise<void> {
  let body: { threadIds?: ReadonlyArray<string> };
  try {
    body = (await requestEnvironmentRoute(environmentId, ROUTE)) as typeof body;
  } catch (error) {
    if (isNotFound(error)) {
      setEnvironmentWatched(environmentId, []);
      useWatchStore.setState((state) => ({
        unserved: { ...state.unserved, [environmentId]: true },
      }));
    }
    throw error;
  }
  setEnvironmentWatched(
    environmentId,
    (body.threadIds ?? []).map((threadId) =>
      scopedThreadKey({ environmentId, threadId } as ScopedThreadRef),
    ),
  );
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
 * Watches or stops watching the thread on its own environment's server and returns whether it is
 * now watched. The mirror moves at once; a failed request puts it back and calls `onError`.
 */
export function toggleWatch(
  threadRef: ScopedThreadRef,
  onError: (error: unknown) => void = () => {},
): boolean {
  const key = scopedThreadKey(threadRef);
  const watched = !(key in useWatchStore.getState().watched);
  setLocal(key, watched);
  requestEnvironmentRoute(threadRef.environmentId, ROUTE, {
    method: "POST",
    body: JSON.stringify({ threadId: threadRef.threadId, watched }),
  }).catch((error: unknown) => {
    setLocal(key, !watched);
    onError(error);
  });
  return watched;
}
