/**
 * Agent notes as the desktop and the phone show them (W67 `agentDelivery`): the notes route's
 * shape and the pure helpers both draw their "N agent notes" line from. The web re-exports these
 * from `apps/web/src/personal/agentNotes/agentNotes.ts`; the phone reads them in
 * `apps/mobile/src/personal/agentNotes/`.
 */

/** The notes route: every note of a thread, or with `messageIds`, those messages' turns'. */
export const agentNotesRoute = (threadId: string, messageIds?: ReadonlyArray<string>) =>
  `/api/personal/work-items/notes?threadId=${encodeURIComponent(threadId)}${
    messageIds === undefined ? "" : `&messageIds=${messageIds.map(encodeURIComponent).join(",")}`
  }`;

/** An agent note sent to a thread, as the work-items notes route returns it. */
export interface AgentNote {
  readonly eventId: string;
  readonly class: "routine" | "fyi";
  readonly senderThreadId: string | null;
  readonly senderTitle: string | null;
  readonly text: string;
  /** Epoch milliseconds. */
  readonly createdAt: number;
  /** The message whose turn carried it; null while it waits, and always for an FYI note. */
  readonly deliveredMessageId: string | null;
  /** A sender outside every thread, as `t3 thread send --author` named it (a script's name). */
  readonly senderLabel?: string | null;
  /** Raised to now because its work item became urgent. */
  readonly promoted?: boolean;
}

/** The notes that rode each message's turn, oldest first, by message id. */
export function notesByMessage(
  notes: ReadonlyArray<AgentNote>,
): ReadonlyMap<string, ReadonlyArray<AgentNote>> {
  const grouped = new Map<string, AgentNote[]>();
  for (const note of notes) {
    if (note.deliveredMessageId === null) continue;
    const list = grouped.get(note.deliveredMessageId) ?? [];
    list.push(note);
    grouped.set(note.deliveredMessageId, list);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.eventId.localeCompare(b.eventId));
  }
  return grouped;
}

const SHORT_TEXT = 140;

/** A note's first line, cut to fit one row; the full text is in the notes list. */
export function shortNoteText(text: string): string {
  const firstLine = text.trim().split(/\r?\n/u)[0] ?? "";
  return firstLine.length <= SHORT_TEXT ? firstLine : `${firstLine.slice(0, SHORT_TEXT - 1)}…`;
}

/**
 * The end of a note's event id, which is what tells notes apart in one row: an id is the send's
 * message id, often `mcp:<session>:thread-send:<clientRequestId>`. The notes list shows it whole.
 */
export function shortNoteId(eventId: string): string {
  return eventId.split(":").at(-1) || eventId;
}

/**
 * A turn's notes are recorded as it starts. Ask again a few times just after `anchor` (when the
 * message landed, or when its run started if that was later), never for an old one.
 */
export function shouldRefetchNotes(input: {
  readonly anchor: number;
  readonly fetchedAt: number | null;
  readonly now: number;
}): boolean {
  if (input.fetchedAt === null) return true;
  if (!Number.isFinite(input.anchor) || input.now - input.anchor > 2 * 60_000) return false;
  return input.fetchedAt < input.anchor + 5_000;
}

/**
 * A user message's attribution with William's own CLI sends (`t3 thread send --author william`)
 * restored to his: the notes route's `williamMessageIds` names them, from the session the server
 * issued, never from the text. Upstream marks every tool-created message as an agent's, so the
 * desktop and the phone both pass their presentation through here before folding it as "Agent".
 */
export function withWilliamsOwn<P extends { readonly attribution: string | null }>(
  presentation: P,
  messageId: string,
  williamMessageIds: ReadonlySet<string> | undefined,
): P {
  if (presentation.attribution !== "agent" || williamMessageIds?.has(messageId) !== true)
    return presentation;
  return { ...presentation, attribution: null };
}
