import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import { readPrimaryEnvironmentId } from "~/state/environments";

/** The server's route (apps/server/src/personal/settleWhenDone.ts) owns the arming and the watch. */
const ROUTE = "/api/personal/settle-when-done";

interface SettleWhenDoneState {
  /** A mirror of the server's armed threads, by thread key, for the menu check and the row mark. */
  armed: Record<string, true>;
}

export const useSettleWhenDoneStore = create<SettleWhenDoneState>()(() => ({ armed: {} }));

/** Only this machine's server watches threads; a linked environment's threads can't be armed. */
export function canSettleWhenDone(threadRef: ScopedThreadRef): boolean {
  const primary = readPrimaryEnvironmentId();
  return primary === null || primary === threadRef.environmentId;
}

async function request(init?: { method: "POST"; body: string }): Promise<unknown> {
  const url = resolvePrimaryEnvironmentHttpUrl(ROUTE);
  const sameOrigin =
    window.desktopBridge === undefined && new URL(url).origin === window.location.origin;
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = sameOrigin ? null : await readDesktopPrimaryBearerToken();
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    ...init,
    headers,
    credentials: sameOrigin ? "include" : "omit",
  });
  if (!response.ok) throw new Error(`Settle when done: ${response.status}`);
  return response.json();
}

/** Replaces the mirror with the server's list. */
export async function refreshSettleWhenDone(environmentId: EnvironmentId): Promise<void> {
  const body = (await request()) as { threadIds?: ReadonlyArray<string> };
  const armed: Record<string, true> = {};
  for (const threadId of body.threadIds ?? []) {
    armed[scopedThreadKey({ environmentId, threadId } as ScopedThreadRef)] = true;
  }
  useSettleWhenDoneStore.setState({ armed });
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
  request({ method: "POST", body: JSON.stringify({ threadId: threadRef.threadId, armed }) }).catch(
    (error: unknown) => {
      setLocal(key, !armed);
      onError(error);
    },
  );
  return armed;
}
