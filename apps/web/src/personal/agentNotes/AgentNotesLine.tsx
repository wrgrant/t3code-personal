import { ChevronDownIcon, InboxIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useState } from "react";

import type { RunId } from "@t3tools/contracts";

import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
  type TimelineWorkEntry,
} from "~/components/chat/timelineRowContext";
import { cn } from "~/lib/utils";
import { useAgentRolesStore } from "../agents/agentRolesStore";
import {
  notesByMessage,
  notificationMessageId,
  serverNoticeKind,
  shortNoteId,
  shortNoteText,
  shouldRefetchNotes,
} from "./agentNotes";
import {
  loadMessageNotes,
  loadThreadNotes,
  threadNotesKey,
  useAgentNotesStore,
} from "./agentNotesStore";
import { BACKGROUND_FOLD_SOULS } from "./backgroundFold";

const EMPTY: ReadonlyArray<never> = [];

/** Under a user message: the notes its turn carried. */
export function AgentNotesLine(props: { readonly row: Extract<TimelineRow, { kind: "message" }> }) {
  const { message } = props.row;
  if (message.role !== "user") return null;
  return (
    <NotesLine
      messageId={message.id}
      createdAt={message.createdAt}
      runId={message.runId ?? null}
      align="end"
    />
  );
}

/** Under a work-item wake's notification row: the notes that went along with it. */
export function WakeNotesLine(props: { readonly workEntry: TimelineWorkEntry }) {
  const { workEntry } = props;
  const messageId = notificationMessageId(workEntry.id);
  if (serverNoticeKind(messageId) !== "wake") return null;
  return (
    <NotesLine
      messageId={messageId!}
      createdAt={workEntry.createdAt}
      runId={workEntry.runId ?? null}
      align="start"
    />
  );
}

/**
 * One quiet line, "6 agent notes", that opens to each note's sender thread, a short text and the
 * note id. No notification, no sound.
 */
function NotesLine(props: {
  readonly messageId: string;
  readonly createdAt: string;
  readonly runId: RunId | null;
  readonly align: "start" | "end";
}) {
  const ctx = use(TimelineRowCtx);
  const { latestRunId } = use(TimelineRowActivityCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  // A queued message's row appears when its run starts, which may be long after it was sent.
  const [mountedAt] = useState(Date.now);
  const threadRef = ctx.threadRef;
  const id =
    threadRef === null ? null : threadNotesKey(threadRef.environmentId, threadRef.threadId);
  const entry = useAgentNotesStore((state) => (id === null ? undefined : state.threads[id]));
  // Only David's thread, or one that has had notes, keeps asking about new turns.
  const foldSoul = useAgentRolesStore((state) => {
    const slug = state.souls[ctx.routeThreadKey]?.slug;
    return slug !== undefined && BACKGROUND_FOLD_SOULS.has(slug);
  });
  const { messageId, createdAt, runId } = props;
  const notes = notesByMessage(entry?.notes ?? EMPTY).get(messageId);
  const polls = foldSoul || (entry?.notes.length ?? 0) > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a turn's notes are recorded on the server as it starts, a moment after its message
  useEffect(() => {
    if (threadRef === null || notes !== undefined) return;
    const fetchedAt = entry?.fetchedAt ?? null;
    if (fetchedAt !== null && entry?.truncated === true) {
      loadMessageNotes(threadRef.environmentId, threadRef.threadId, messageId);
    }
    if (fetchedAt !== null && !polls) return;
    const created = Date.parse(createdAt);
    const anchor = runId !== null && runId === latestRunId ? Math.max(created, mountedAt) : created;
    if (!shouldRefetchNotes({ anchor, fetchedAt, now: Date.now() })) return;
    const timer = window.setTimeout(
      () => void loadThreadNotes(threadRef.environmentId, threadRef.threadId),
      fetchedAt === null ? 0 : 1_500,
    );
    return () => window.clearTimeout(timer);
  }, [
    threadRef,
    notes,
    entry?.fetchedAt,
    entry?.truncated,
    polls,
    messageId,
    createdAt,
    runId,
    latestRunId,
    mountedAt,
  ]);

  if (notes === undefined || notes.length === 0 || threadRef === null) return null;
  const summary =
    notes.length === 1 ? gt`1 agent note` : gt`${{ count: String(notes.length) }} agent notes`;
  return (
    <div
      className={cn(
        "flex w-full max-w-[80%] flex-col text-xs text-muted-foreground",
        props.align === "end" ? "items-end pe-1" : "items-start ps-1",
      )}
    >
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
        <ul
          className={cn(
            "flex max-w-full flex-col gap-0.5",
            props.align === "end" ? "items-end" : "items-start",
          )}
          data-testid="agent-notes-list"
        >
          {notes.map((note) => (
            <li
              key={note.eventId}
              className={cn(
                "flex max-w-full items-baseline gap-1.5 px-1",
                props.align === "end" && "text-end",
              )}
            >
              {note.senderThreadId === null ? (
                <span className="shrink-0">{note.senderLabel ?? gt`Outside client`}</span>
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
