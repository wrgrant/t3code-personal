import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";

/** The server's route (apps/server/src/personal/settleWhenDone.ts) owns the arming and the watch. */
const ROUTE = "/api/personal/settle-when-done";

interface SettleWhenDoneState {
  /** A mirror of the server's armed threads, by thread key, for the menu check and the row mark. */
  armed: Record<string, true>;
  /** Each environment's armed keys, so one environment's refresh leaves the others' marks. */
  byEnvironment: Record<string, ReadonlyArray<string>>;
  /** Environments whose server answered the list without the fork's route (an upstream server). */
  unserved: Record<string, true>;
}

export const useSettleWhenDoneStore = create<SettleWhenDoneState>()(() => ({
  armed: {},
  byEnvironment: {},
  unserved: {},
}));

/** The thread's own server watches it, so any environment running the fork server can arm it. */
export function canSettleWhenDone(threadRef: ScopedThreadRef): boolean {
  return !(threadRef.environmentId in useSettleWhenDoneStore.getState().unserved);
}

const isNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 404;

function setEnvironmentArmed(environmentId: EnvironmentId, keys: ReadonlyArray<string>) {
  useSettleWhenDoneStore.setState((state) => {
    const armed: Record<string, true> = { ...state.armed };
    for (const key of state.byEnvironment[environmentId] ?? []) delete armed[key];
    for (const key of keys) armed[key] = true;
    return { armed, byEnvironment: { ...state.byEnvironment, [environmentId]: keys } };
  });
}

/** Replaces the environment's part of the mirror with its server's list. */
export async function refreshSettleWhenDone(environmentId: EnvironmentId): Promise<void> {
  let body: { threadIds?: ReadonlyArray<string> };
  try {
    body = (await requestEnvironmentRoute(environmentId, ROUTE)) as typeof body;
  } catch (error) {
    if (isNotFound(error)) {
      setEnvironmentArmed(environmentId, []);
      useSettleWhenDoneStore.setState((state) => ({
        unserved: { ...state.unserved, [environmentId]: true },
      }));
    }
    throw error;
  }
  setEnvironmentArmed(
    environmentId,
    (body.threadIds ?? []).map((threadId) =>
      scopedThreadKey({ environmentId, threadId } as ScopedThreadRef),
    ),
  );
}

function setLocal(key: string, armed: boolean) {
  useSettleWhenDoneStore.setState((state) => {
    if (armed === key in state.armed) return state;
    if (armed) return { armed: { ...state.armed, [key]: true } };
    const { [key]: _removed, ...rest } = state.armed;
    return { armed: rest };
  });
}

/**
 * Arms or disarms the thread on the server and returns whether it is now armed. The mirror moves
 * at once; a failed request puts it back and calls `onError`.
 */
export function toggleSettleWhenDone(
  threadRef: ScopedThreadRef,
  onError: (error: unknown) => void = () => {},
): boolean {
  const key = scopedThreadKey(threadRef);
  const armed = !(key in useSettleWhenDoneStore.getState().armed);
  setLocal(key, armed);
  requestEnvironmentRoute(threadRef.environmentId, ROUTE, {
    method: "POST",
    body: JSON.stringify({ threadId: threadRef.threadId, armed }),
  }).catch((error: unknown) => {
    setLocal(key, !armed);
    onError(error);
  });
  return armed;
}
