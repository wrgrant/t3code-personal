export {
  type AgentNote,
  agentNotesRoute,
  notesByMessage,
  shortNoteId,
  shortNoteText,
  shouldRefetchNotes,
} from "@t3tools/shared/personal/agentNotes";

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
