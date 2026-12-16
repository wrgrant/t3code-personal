import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  WORK_INDEX_ROUTE,
  type WorkItem,
  type WorkThread,
} from "@t3tools/shared/personal/workSearch";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { requestEnvironmentRoute } from "../environmentRoute";

/** A work item with the server that holds it, so its threads can be opened. */
export interface PhoneWorkItem extends WorkItem {
  readonly environmentId: EnvironmentId;
}

export interface WorkIndexState {
  readonly items: ReadonlyArray<PhoneWorkItem>;
  /** Thread titles by thread id, from every server. */
  readonly threads: Readonly<Record<string, WorkThread>>;
  /** False until every connected server has answered or failed once. */
  readonly loaded: boolean;
}

/** Items change mid-turn and there is no push channel, so the page polls while it shows. */
const POLL_MS = 15_000;

let state: WorkIndexState = { items: [], threads: {}, loaded: false };
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWorkIndex(): WorkIndexState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}

/**
 * Asks every connected server for `/api/personal/work-items/all`, the desktop Work page's route.
 * A server without the fork's route, or offline, is skipped.
 */
export async function refreshWorkIndex(environmentIds: ReadonlyArray<EnvironmentId>) {
  const answers = await Promise.all(
    environmentIds.map((environmentId) =>
      requestEnvironmentRoute(environmentId, WORK_INDEX_ROUTE).then(
        (body) => {
          const answer = body as {
            items?: ReadonlyArray<WorkItem>;
            threads?: Record<string, WorkThread>;
          } | null;
          if (!Array.isArray(answer?.items)) return null;
          return { environmentId, items: answer.items, threads: answer.threads ?? {} };
        },
        () => null,
      ),
    ),
  );
  const items: PhoneWorkItem[] = [];
  const threads: Record<string, WorkThread> = {};
  for (const answer of answers) {
    if (answer === null) continue;
    for (const item of answer.items) items.push({ ...item, environmentId: answer.environmentId });
    Object.assign(threads, answer.threads);
  }
  state = { items, threads, loaded: true };
  for (const listener of listeners) listener();
}

/** Keeps the index current while the caller is mounted and the app is in front. */
export function useWorkIndexPoll(active: boolean): void {
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const key = active ? [...connected].join("\n") : "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the fork-only work items route, which has no push channel, while the Work tab shows
  useEffect(() => {
    if (key === "") return;
    const ids = key.split("\n") as EnvironmentId[];
    const run = () => void refreshWorkIndex(ids);
    run();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") run();
    }, POLL_MS);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") run();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [key]);
}
