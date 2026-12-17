import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

import { requestEnvironmentRoute } from "../environmentRequest";
import { type AgentNote, agentNotesRoute } from "./agentNotes";

interface ThreadNotes {
  readonly notes: ReadonlyArray<AgentNote>;
  readonly fetchedAt: number | null;
  /** The server cut the delivered and FYI notes at its page; older turns are asked by message. */
  readonly truncated: boolean;
  /** Wakes that carried William's card answer; undefined until the server has said. */
  readonly answerWakeIds: ReadonlySet<string> | undefined;
  /** Messages William sent himself from the CLI (`t3 thread send --author william`). */
  readonly williamMessageIds: ReadonlySet<string> | undefined;
  /** Messages past the page already asked about, so each is asked once. */
  readonly askedMessageIds: ReadonlySet<string>;
}

interface AgentNotesState {
  readonly threads: Readonly<Record<string, ThreadNotes>>;
}

export const useAgentNotesStore = create<AgentNotesState>(() => ({ threads: {} }));

const inFlight = new Set<string>();
const NONE: ReadonlySet<string> = new Set();

export const threadNotesKey = (environmentId: EnvironmentId, threadId: string) =>
  `${environmentId}:${threadId}`;

const route = agentNotesRoute;

interface NotesBody {
  readonly notes?: ReadonlyArray<AgentNote>;
  readonly truncated?: boolean;
  readonly answerWakeIds?: ReadonlyArray<string>;
  readonly williamMessageIds?: ReadonlyArray<string>;
}

/** `incoming` plus the notes of `kept` that it doesn't already hold. */
const merge = (incoming: ReadonlyArray<AgentNote>, kept: ReadonlyArray<AgentNote>) => {
  const ids = new Set(incoming.map((note) => note.eventId));
  return [...incoming, ...kept.filter((note) => !ids.has(note.eventId))];
};

/** Loads a thread's notes, once at a time; a server without the route leaves the list empty. */
export async function loadThreadNotes(environmentId: EnvironmentId, threadId: string) {
  const id = threadNotesKey(environmentId, threadId);
  if (inFlight.has(id)) return;
  inFlight.add(id);
  let body: NotesBody | null = null;
  try {
    body = (await requestEnvironmentRoute(environmentId, route(threadId))) as NotesBody;
  } catch {
    // Keep what was shown; the next ask may reach the server.
  } finally {
    inFlight.delete(id);
  }
  useAgentNotesStore.setState((state) => {
    const previous = state.threads[id];
    const asked = previous?.askedMessageIds ?? NONE;
    // Notes asked for by message sit past the page; keep them across reloads.
    const older = (previous?.notes ?? []).filter(
      (note) => note.deliveredMessageId !== null && asked.has(note.deliveredMessageId),
    );
    return {
      threads: {
        ...state.threads,
        [id]: {
          notes: body === null ? (previous?.notes ?? []) : merge(body.notes ?? [], older),
          fetchedAt: Date.now(),
          truncated: body === null ? (previous?.truncated ?? false) : body.truncated === true,
          answerWakeIds:
            body?.answerWakeIds === undefined
              ? previous?.answerWakeIds
              : new Set(body.answerWakeIds),
          williamMessageIds:
            body?.williamMessageIds === undefined
              ? previous?.williamMessageIds
              : new Set(body.williamMessageIds),
          askedMessageIds: asked,
        },
      },
    };
  });
}

const pendingByThread = new Map<string, Set<string>>();

/**
 * Asks once for the notes of a message older than the thread's page. Asks from one render are
 * sent together a moment later.
 */
export function loadMessageNotes(
  environmentId: EnvironmentId,
  threadId: string,
  messageId: string,
) {
  const id = threadNotesKey(environmentId, threadId);
  const entry = useAgentNotesStore.getState().threads[id];
  if (entry === undefined || entry.askedMessageIds.has(messageId)) return;
  useAgentNotesStore.setState((state) => ({
    threads: {
      ...state.threads,
      [id]: { ...entry, askedMessageIds: new Set([...entry.askedMessageIds, messageId]) },
    },
  }));
  const pending = pendingByThread.get(id);
  if (pending !== undefined) {
    pending.add(messageId);
    return;
  }
  pendingByThread.set(id, new Set([messageId]));
  window.setTimeout(() => {
    const ids = [...(pendingByThread.get(id) ?? [])];
    pendingByThread.delete(id);
    void requestEnvironmentRoute(environmentId, route(threadId, ids))
      .then((body) => {
        const notes = (body as NotesBody).notes ?? [];
        useAgentNotesStore.setState((state) => {
          const current = state.threads[id];
          if (current === undefined) return state;
          return {
            threads: { ...state.threads, [id]: { ...current, notes: merge(notes, current.notes) } },
          };
        });
      })
      .catch(() => undefined);
  }, 50);
}
