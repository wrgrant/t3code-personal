import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import type { Recall } from "./recallLine";

interface ThreadRecalls {
  readonly recalls: Readonly<Record<string, Recall>>;
  readonly fetchedAt: number | null;
  readonly attempts: number;
}

interface RecallStoreState {
  readonly threads: Readonly<Record<string, ThreadRecalls>>;
}

export const useRecallStore = create<RecallStoreState>(() => ({ threads: {} }));

const inFlight = new Set<string>();
const key = (environmentId: EnvironmentId, threadId: string) => `${environmentId}:${threadId}`;

/** Loads the thread's recalls once at a time; a server without the route leaves it empty. */
export async function loadThreadRecalls(environmentId: EnvironmentId, threadId: string) {
  const id = key(environmentId, threadId);
  if (inFlight.has(id)) return;
  inFlight.add(id);
  const previous = useRecallStore.getState().threads[id];
  try {
    const body = (await requestEnvironmentRoute(
      environmentId,
      `/api/personal/memory-recall/thread?threadId=${encodeURIComponent(threadId)}`,
    )) as { readonly recalls?: Record<string, Recall> };
    useRecallStore.setState((state) => ({
      threads: {
        ...state.threads,
        [id]: {
          recalls: body.recalls ?? {},
          fetchedAt: Date.now(),
          attempts: (previous?.attempts ?? 0) + 1,
        },
      },
    }));
  } catch {
    useRecallStore.setState((state) => ({
      threads: {
        ...state.threads,
        [id]: {
          recalls: previous?.recalls ?? {},
          fetchedAt: Date.now(),
          attempts: (previous?.attempts ?? 0) + 1,
        },
      },
    }));
  } finally {
    inFlight.delete(id);
  }
}

export const threadRecallsKey = key;
