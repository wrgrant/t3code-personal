import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { useEffect } from "react";
import { create } from "zustand";

import { useThreadShell } from "~/state/entities";
import { requestEnvironmentRoute } from "../environmentRequest";

/**
 * A thread's tools change made while it works: it waits for the turn to end, and a message sent
 * meanwhile queues behind it, so it reaches the agent with the new tools. The server keeps the
 * change (`/api/personal/thread-tools/thread`); this keeps the picker's and composer's copy.
 */

export const THREAD_TOOLS_ROUTE = "/api/personal/thread-tools/thread";

/** The route's answer: the thread's switches and what waits for its turn end. */
export interface ThreadToolsState {
  readonly threadId: string;
  readonly toolOverrides?: { readonly mcpServers?: Readonly<Record<string, boolean>> };
  /** Server id to the state it takes at the turn end, for each switch that will flip. */
  readonly pending: Readonly<Record<string, boolean>>;
}

interface PendingToolsStore {
  /** By `environmentId:threadId`. */
  readonly pending: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  /** Threads whose next send steers now instead of waiting for the tools. */
  readonly steerNow: Readonly<Record<string, true>>;
  readonly set: (key: string, pending: Readonly<Record<string, boolean>>) => void;
  readonly setSteerNow: (key: string, on: boolean) => void;
}

const NONE: Readonly<Record<string, boolean>> = {};

export const usePendingToolsStore = create<PendingToolsStore>()((set) => ({
  pending: {},
  steerNow: {},
  set: (key, pending) =>
    set((state) => {
      const { [key]: _old, ...rest } = state.pending;
      const { [key]: _steer, ...steerRest } = state.steerNow;
      const empty = Object.keys(pending).length === 0;
      return {
        pending: empty ? rest : { ...rest, [key]: pending },
        // Choosing to steer lasts while this change waits.
        steerNow: empty ? steerRest : state.steerNow,
      };
    }),
  setSteerNow: (key, on) =>
    set((state) => {
      const { [key]: _old, ...rest } = state.steerNow;
      return { steerNow: on ? { ...rest, [key]: true } : rest };
    }),
}));

export const pendingKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** A turn is running or waiting on the thread, so a tools change would wait for its end. */
export function threadIsWorking(thread: EnvironmentThreadShell | null): boolean {
  return (
    thread !== null &&
    (!threadRuntimeCanArchive(thread.runtime) ||
      thread.runtime?.status === "waiting" ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks))
  );
}

export async function loadThreadTools(ref: ScopedThreadRef): Promise<ThreadToolsState> {
  const query = `${THREAD_TOOLS_ROUTE}?threadId=${encodeURIComponent(ref.threadId)}`;
  const state = (await requestEnvironmentRoute(ref.environmentId, query)) as ThreadToolsState;
  usePendingToolsStore.getState().set(pendingKey(ref), state.pending ?? NONE);
  return state;
}

/** Turns one server on or off: now on an idle thread, at the turn end on a working one. */
export async function switchThreadTool(
  ref: ScopedThreadRef,
  server: string,
  on: boolean,
): Promise<ThreadToolsState> {
  const state = (await requestEnvironmentRoute(ref.environmentId, THREAD_TOOLS_ROUTE, {
    method: "POST",
    body: JSON.stringify({ threadId: ref.threadId, servers: { [server]: on } }),
  })) as ThreadToolsState;
  usePendingToolsStore.getState().set(pendingKey(ref), state.pending ?? NONE);
  return state;
}

/**
 * The thread's waiting change, kept current: read once, then again each time its turn state
 * changes, since the change applies when the turn ends.
 */
export function usePendingThreadTools(ref: ScopedThreadRef | null) {
  const key = ref === null ? null : pendingKey(ref);
  const pending = usePendingToolsStore((state) =>
    key === null ? NONE : (state.pending[key] ?? NONE),
  );
  const steerNow = usePendingToolsStore((state) => key !== null && state.steerNow[key] === true);
  const thread = useThreadShell(ref);
  const working = threadIsWorking(thread);
  const environmentId = ref?.environmentId ?? null;
  const threadId = ref?.threadId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads the server's pending change when the thread starts or ends a turn
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    if (!working) {
      void loadThreadTools({ environmentId, threadId }).catch(() => undefined);
      return;
    }
    void loadThreadTools({ environmentId, threadId }).catch(() => undefined);
  }, [environmentId, threadId, working]);
  return { pending, steerNow, working, hasPending: Object.keys(pending).length > 0 };
}

/**
 * The composer's send while a turn runs: queued behind a waiting tools change, so the message
 * starts the next turn with the new tools, unless William chose to steer now.
 */
export function followUpFor<Behavior extends string>(
  state: { readonly hasPending: boolean; readonly working: boolean; readonly steerNow: boolean },
  behavior: Behavior,
): Behavior | "queue" {
  return state.hasPending && state.working && !state.steerNow ? "queue" : behavior;
}

export function useFollowUpBehavior<Behavior extends string>(
  ref: ScopedThreadRef | null,
  behavior: Behavior,
): Behavior | "queue" {
  return followUpFor(usePendingThreadTools(ref), behavior);
}
