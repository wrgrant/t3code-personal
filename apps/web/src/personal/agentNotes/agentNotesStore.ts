import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import type { AgentNote } from "./agentNotes";

interface ThreadNotes {
  readonly notes: ReadonlyArray<AgentNote>;
  readonly fetchedAt: number | null;
}

interface AgentNotesState {
  readonly threads: Readonly<Record<string, ThreadNotes>>;
}

export const useAgentNotesStore = create<AgentNotesState>(() => ({ threads: {} }));

const inFlight = new Set<string>();

export const threadNotesKey = (environmentId: EnvironmentId, threadId: string) =>
  `${environmentId}:${threadId}`;

/** Loads a thread's notes, once at a time; a server without the route leaves the list empty. */
export async function loadThreadNotes(environmentId: EnvironmentId, threadId: string) {
  const id = threadNotesKey(environmentId, threadId);
  if (inFlight.has(id)) return;
  inFlight.add(id);
  const previous = useAgentNotesStore.getState().threads[id];
  let notes = previous?.notes ?? [];
  try {
    const body = (await requestEnvironmentRoute(
      environmentId,
      `/api/personal/work-items/notes?threadId=${encodeURIComponent(threadId)}`,
    )) as { readonly notes?: ReadonlyArray<AgentNote> };
    notes = body.notes ?? [];
  } catch {
    // Keep what was shown; the next ask may reach the server.
  } finally {
    inFlight.delete(id);
  }
  useAgentNotesStore.setState((state) => ({
    threads: {
      ...state.threads,
      [id]: { notes, fetchedAt: Date.now() },
    },
  }));
}
