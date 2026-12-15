import { ChevronDownIcon, InboxIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useState } from "react";

import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { cn } from "~/lib/utils";
import { notesByMessage, shortNoteId, shortNoteText, shouldRefetchNotes } from "./agentNotes";
import { loadThreadNotes, threadNotesKey, useAgentNotesStore } from "./agentNotesStore";

const EMPTY: ReadonlyArray<never> = [];

/**
 * Under the message whose turn carried batched agent notes: one quiet line, "6 agent notes", that
 * opens to each note's sender thread, a short text and the note id. No notification, no sound.
 */
export function AgentNotesLine(props: { readonly row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const threadRef = ctx.threadRef;
  const id =
    threadRef === null ? null : threadNotesKey(threadRef.environmentId, threadRef.threadId);
  const entry = useAgentNotesStore((state) => (id === null ? undefined : state.threads[id]));
  const message = props.row.message;
  const grouped = notesByMessage(entry?.notes ?? EMPTY);
  const notes = grouped.get(message.id);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a turn's notes are recorded on the server as it starts, a moment after its message
  useEffect(() => {
    if (threadRef === null || message.role !== "user" || notes !== undefined) return;
    const fetchedAt = entry?.fetchedAt ?? null;
    if (!shouldRefetchNotes({ messageCreatedAt: message.createdAt, fetchedAt, now: Date.now() })) {
      return;
    }
    const timer = window.setTimeout(
      () => void loadThreadNotes(threadRef.environmentId, threadRef.threadId),
      fetchedAt === null ? 0 : 1_500,
    );
    return () => window.clearTimeout(timer);
  }, [threadRef, notes, entry?.fetchedAt, message.role, message.createdAt]);

  if (notes === undefined || notes.length === 0 || threadRef === null) return null;
  const summary =
    notes.length === 1 ? gt`1 agent note` : gt`${{ count: String(notes.length) }} agent notes`;
  return (
    <div className="flex w-full max-w-[80%] flex-col items-end pe-1 text-xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={expanded}
        data-scroll-anchor-ignore
        data-testid="agent-notes-line"
        onClick={() => setExpanded((value) => !value)}
        className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <InboxIcon className="size-3.5 shrink-0" />
        <span>{summary}</span>
        <ChevronDownIcon
          className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-180")}
        />
      </button>
      {expanded ? (
        <ul className="flex max-w-full flex-col items-end gap-0.5" data-testid="agent-notes-list">
          {notes.map((note) => (
            <li key={note.eventId} className="flex max-w-full items-baseline gap-1.5 px-1 text-end">
              {note.senderThreadId === null ? (
                <span className="shrink-0">{gt`Outside client`}</span>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    ctx.onOpenThread(
                      note.senderThreadId as Parameters<typeof ctx.onOpenThread>[0],
                      threadRef.environmentId,
                    )
                  }
                  className="max-w-48 shrink-0 truncate rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {note.senderTitle ?? note.senderThreadId}
                </button>
              )}
              <span className="min-w-0 truncate text-foreground/80">
                {shortNoteText(note.text)}
              </span>
              <span className="shrink-0 font-mono text-3xs opacity-60">
                {shortNoteId(note.eventId)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
