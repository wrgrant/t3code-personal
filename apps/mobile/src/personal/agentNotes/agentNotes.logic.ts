import {
  type AgentNote,
  notesByMessage,
  shouldRefetchNotes,
} from "@t3tools/shared/personal/agentNotes";

/** One thread's notes as the phone last read them from the desktop's notes route. */
export interface ThreadNotes {
  readonly byMessage: ReadonlyMap<string, ReadonlyArray<AgentNote>>;
  readonly count: number;
  /** Epoch ms of the last answer; null until the first one. */
  readonly fetchedAt: number | null;
  /** William's own CLI sends (`t3 thread send --author william`), shown as his, not "Agent". */
  readonly williamMessageIds: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * A thread's notes after one answer from the route: `null` (a stock server, or offline) keeps
 * what was shown and counts as asked, so the row doesn't ask again at once.
 */
export function threadNotesFrom(
  notes: ReadonlyArray<AgentNote> | null,
  previous: ThreadNotes | undefined,
  now: number,
  williamMessageIds?: ReadonlyArray<string>,
): ThreadNotes {
  const william =
    williamMessageIds === undefined
      ? (previous?.williamMessageIds ?? NONE)
      : new Set(williamMessageIds);
  if (notes === null) {
    return {
      byMessage: previous?.byMessage ?? new Map(),
      count: previous?.count ?? 0,
      fetchedAt: now,
      williamMessageIds: william,
    };
  }
  return {
    byMessage: notesByMessage(notes),
    count: notes.length,
    fetchedAt: now,
    williamMessageIds: william,
  };
}

/**
 * When a message's row should ask for its thread's notes: at once the first time, then 1.5 s
 * after a recent turn starts while the thread is an agent's or has had notes; null for never.
 */
export function notesAskDelay(input: {
  readonly entry: ThreadNotes | undefined;
  readonly messageId: string;
  readonly createdAt: string;
  /** The thread is an agent's (the phone's agent roles). */
  readonly agent: boolean;
  readonly now: number;
}): number | null {
  const { entry } = input;
  if ((entry?.byMessage.get(input.messageId)?.length ?? 0) > 0) return null;
  const fetchedAt = entry?.fetchedAt ?? null;
  if (fetchedAt === null) return 0;
  if (!input.agent && (entry?.count ?? 0) === 0) return null;
  const anchor = Date.parse(input.createdAt);
  return shouldRefetchNotes({ anchor, fetchedAt, now: input.now }) ? 1_500 : null;
}
