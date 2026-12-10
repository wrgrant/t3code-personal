import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { BrainIcon, ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useState } from "react";

import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { recallCounts, shouldRefetch, vaultRelative } from "./recallLine";
import { loadThreadRecalls, threadRecallsKey, useRecallStore } from "./recallStore";

const ROW =
  "block max-w-full truncate rounded-md px-1 py-0.5 text-end hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring";

/**
 * Under a thread's first message: one quiet line saying what T3 gave the agent with it, which
 * opens to the notes, threads and open items, each one click from the thing itself.
 */
export function RecalledContextLine(props: {
  readonly row: Extract<TimelineRow, { kind: "message" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const threadRef = ctx.threadRef;
  const id =
    threadRef === null ? null : threadRecallsKey(threadRef.environmentId, threadRef.threadId);
  const entry = useRecallStore((state) => (id === null ? undefined : state.threads[id]));
  const message = props.row.message;
  const recall = entry?.recalls[message.id];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the recall lands on the server a moment after the message
  useEffect(() => {
    if (threadRef === null || recall !== undefined) return;
    const fetchedAt = entry?.fetchedAt ?? null;
    const attempts = entry?.attempts ?? 0;
    if (
      fetchedAt !== null &&
      !shouldRefetch({ messageCreatedAt: message.createdAt, fetchedAt, attempts, now: Date.now() })
    ) {
      return;
    }
    const timer = window.setTimeout(
      () => void loadThreadRecalls(threadRef.environmentId, threadRef.threadId),
      fetchedAt === null ? 0 : 1_500,
    );
    return () => window.clearTimeout(timer);
  }, [threadRef, recall, entry?.fetchedAt, entry?.attempts, message.createdAt]);

  if (recall === undefined || threadRef === null) return null;
  const counts = recallCounts(recall);
  if (counts === null) return null;
  const parts = [
    counts.notes === 0
      ? null
      : counts.notes === 1
        ? gt`1 note`
        : gt`${{ count: String(counts.notes) }} notes`,
    counts.threads === 0
      ? null
      : counts.threads === 1
        ? gt`1 thread`
        : gt`${{ count: String(counts.threads) }} threads`,
    counts.items === 0
      ? null
      : counts.items === 1
        ? gt`1 open item`
        : gt`${{ count: String(counts.items) }} open items`,
  ].filter((part): part is string => part !== null);
  const summary = gt`Recalled ${{ parts: parts.join(", ") }}`;
  const openThread = (threadId: string, link: string | null) => {
    const parsed = link === null ? null : parseThreadLinkHref(link);
    ctx.onOpenThread(
      (parsed?.threadId ?? threadId) as Parameters<typeof ctx.onOpenThread>[0],
      parsed?.environmentId ?? threadRef.environmentId,
    );
  };
  return (
    <div className="flex w-full max-w-[80%] flex-col items-end pe-1 text-xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={expanded}
        data-scroll-anchor-ignore
        data-testid="recalled-context-line"
        onClick={() => setExpanded((value) => !value)}
        className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <BrainIcon className="size-3.5 shrink-0" />
        <span>{summary}</span>
        <ChevronDownIcon
          className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-180")}
        />
      </button>
      {expanded ? (
        <ul className="flex max-w-full flex-col items-end">
          {recall.notes.map((note) => (
            <li key={note.path} className="max-w-full">
              <SharedTooltipTrigger
                label={vaultRelative(note.path)}
                render={
                  <button
                    type="button"
                    onClick={() => useRightPanelStore.getState().openFile(threadRef, note.path)}
                    className={ROW}
                  />
                }
              >
                {note.title}
              </SharedTooltipTrigger>
            </li>
          ))}
          {recall.threads.map((thread) => (
            <li key={thread.threadId} className="max-w-full">
              <button
                type="button"
                onClick={() => openThread(thread.threadId, thread.link)}
                className={ROW}
              >
                {thread.title}
                <span className="opacity-60">{gt` · thread`}</span>
              </button>
            </li>
          ))}
          {(recall.items ?? []).map((item) => (
            <li key={`${item.ownerThreadId}:${item.ref}`} className="max-w-full">
              <button
                type="button"
                onClick={() => openThread(item.ownerThreadId, null)}
                className={ROW}
              >
                {item.ref} {item.title}
                <span className="opacity-60">
                  {" "}
                  · {item.status}
                  {item.ownerThreadTitle === null ? "" : ` · ${item.ownerThreadTitle}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
