import type { EnvironmentId } from "@t3tools/contracts";
import { type AgentNote, agentNotesRoute } from "@t3tools/shared/personal/agentNotes";
import { useSyncExternalStore } from "react";

import { requestEnvironmentRoute } from "../environmentRoute";
import { type ThreadNotes, threadNotesFrom } from "./agentNotes.logic";

let threads: Readonly<Record<string, ThreadNotes>> = {};
const listeners = new Set<() => void>();
const inFlight = new Set<string>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const threadNotesKey = (environmentId: EnvironmentId, threadId: string) =>
  `${environmentId}:${threadId}`;

export function useThreadNotes(key: string): ThreadNotes | undefined {
  return useSyncExternalStore(
    subscribe,
    () => threads[key],
    () => threads[key],
  );
}

/**
 * Reads a thread's notes, one request at a time. A stock server (no route) or a failed request
 * keeps what was shown, and counts as asked so the row doesn't ask again at once.
 */
export async function loadThreadNotes(environmentId: EnvironmentId, threadId: string) {
  const key = threadNotesKey(environmentId, threadId);
  if (inFlight.has(key)) return;
  inFlight.add(key);
  const notes = await requestEnvironmentRoute(environmentId, agentNotesRoute(threadId)).then(
    (body) => {
      const answer = body as { readonly notes?: ReadonlyArray<AgentNote> } | null;
      return Array.isArray(answer?.notes) ? answer.notes : [];
    },
    () => null,
  );
  inFlight.delete(key);
  threads = { ...threads, [key]: threadNotesFrom(notes, threads[key], Date.now()) };
  for (const listener of listeners) listener();
}

export type { ThreadNotes };
