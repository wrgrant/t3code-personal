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

/** The server's work-item wake and restart-notice message ids (`personal/workItems/schemas.ts`). */
const WAKE_MESSAGE_PREFIX = "personal-work-item-batch-message:";
const RESTART_NOTICE_PREFIX = "personal-restart-notice:";
/** T3 derives a message's timeline item id from the message id (`IdAllocator.userTurnItem`). */
const MESSAGE_ITEM_PREFIX = "turn-item:message:";

/**
 * The message a notification row was sent as. A notification row drops its message id, but its
 * item id is derived from it. Null for any other row.
 */
export function notificationMessageId(itemId: string): string | null {
  if (!itemId.startsWith(MESSAGE_ITEM_PREFIX)) return null;
  try {
    return decodeURIComponent(itemId.slice(MESSAGE_ITEM_PREFIX.length));
  } catch {
    return null;
  }
}

export type ServerNotice = "wake" | "restart";

/** Which of T3's own messages a notification row is: a work-item wake or a restart notice. */
export function serverNoticeKind(messageId: string | null): ServerNotice | null {
  if (messageId === null) return null;
  if (messageId.startsWith(WAKE_MESSAGE_PREFIX)) return "wake";
  if (messageId.startsWith(RESTART_NOTICE_PREFIX)) return "restart";
  return null;
}
