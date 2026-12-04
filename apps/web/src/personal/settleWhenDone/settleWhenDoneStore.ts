import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveSidebarRowStatus } from "~/components/Sidebar.logic";
import { readThreadShell } from "~/state/entities";

type RowStatus = ReturnType<typeof resolveSidebarRowStatus>;

const RUNNING: ReadonlySet<RowStatus> = new Set(["preparing", "working", "waiting"]);
/** Statuses that say nothing about the run; the watcher keeps waiting through them. */
const UNKNOWN: ReadonlySet<RowStatus> = new Set(["connecting", "reconnecting", "offline"]);

export function isRunning(status: RowStatus): boolean {
  return RUNNING.has(status);
}

/**
 * What an armed thread does next: keep waiting, settle, or let go because it needs you. Only a run
 * that completed with nothing pending settles; a question, approval, failure or stop lets go.
 */
export function settleDecision(input: {
  status: RowStatus;
  sawRun: boolean;
  latestRunStatus: string | null;
}): "wait" | "settle" | "release" {
  if (isRunning(input.status) || UNKNOWN.has(input.status) || !input.sawRun) return "wait";
  return input.status === "ready" && input.latestRunStatus === "completed" ? "settle" : "release";
}

interface SettleWhenDoneState {
  /** Armed threads by thread key; `sawRun` turns true once the watcher sees the thread running. */
  armed: Record<string, { sawRun: boolean }>;
}

export const useSettleWhenDoneStore = create<SettleWhenDoneState>()(
  persist(() => ({ armed: {} }), {
    name: "t3-personal:settle-when-done",
    storage: createJSONStorage(() => localStorage),
  }),
);

export function isSettleWhenDoneArmed(threadKey: string): boolean {
  return threadKey in useSettleWhenDoneStore.getState().armed;
}

export function armSettleWhenDone(threadRef: ScopedThreadRef): void {
  const shell = readThreadShell(threadRef);
  const sawRun = shell !== null && isRunning(resolveSidebarRowStatus(shell));
  useSettleWhenDoneStore.setState((state) => ({
    armed: { ...state.armed, [scopedThreadKey(threadRef)]: { sawRun } },
  }));
}

export function disarmSettleWhenDone(threadKey: string): void {
  useSettleWhenDoneStore.setState((state) => {
    if (!(threadKey in state.armed)) return state;
    const { [threadKey]: _removed, ...armed } = state.armed;
    return { armed };
  });
}

export function markSettleWhenDoneRunSeen(threadKey: string): void {
  useSettleWhenDoneStore.setState((state) => {
    const entry = state.armed[threadKey];
    if (!entry || entry.sawRun) return state;
    return { armed: { ...state.armed, [threadKey]: { sawRun: true } } };
  });
}

/** Arms or disarms the thread and returns whether it is now armed. */
export function toggleSettleWhenDone(threadRef: ScopedThreadRef): boolean {
  const key = scopedThreadKey(threadRef);
  if (isSettleWhenDoneArmed(key)) {
    disarmSettleWhenDone(key);
    return false;
  }
  armSettleWhenDone(threadRef);
  return true;
}
