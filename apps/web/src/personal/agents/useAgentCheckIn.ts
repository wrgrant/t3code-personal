import { useState } from "react";

import type { MessagesTimelineHistoryControls } from "~/components/chat/MessagesTimeline";
import type { TimelineEntry } from "~/session-logic";
import { useAgentRole } from "./agentRolesStore";
import { windowCheckIn } from "./agentShelf.logic";

interface CheckIn {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
  /** A windowed reply is often shorter than the pane; it sits above the composer, not under the divider. */
  readonly alignItemsAtEnd?: boolean;
}

/**
 * An agent thread opens as a check-in: the timeline starts at its latest assistant message, and
 * upstream's "Load earlier turns" divider brings back the rest (then upstream's own paging takes
 * over). Every other thread passes through unchanged. `ThreadTimeline` spreads the result into
 * `MessagesTimeline`.
 */
export function useAgentCheckIn(
  threadKey: string | null,
  entries: ReadonlyArray<TimelineEntry>,
  historyControls: MessagesTimelineHistoryControls | undefined,
): CheckIn {
  const role = useAgentRole(threadKey);
  // Per visit: leaving the thread and coming back starts a new check-in.
  const [visit, setVisit] = useState<{
    readonly key: string | null;
    readonly anchorId: string | null;
    readonly expanded: boolean;
  }>({ key: threadKey, anchorId: null, expanded: false });
  const current =
    visit.key === threadKey ? visit : { key: threadKey, anchorId: null, expanded: false };
  const window =
    role === null || current.expanded ? null : windowCheckIn(entries, current.anchorId);
  const anchorId = window?.anchorId ?? current.anchorId;
  if (current !== visit || anchorId !== current.anchorId) {
    setVisit({ ...current, anchorId });
  }
  if (window === null || window.hidden === 0) {
    return { timelineEntries: entries, historyControls };
  }
  return {
    timelineEntries: window.entries,
    alignItemsAtEnd: true,
    historyControls: {
      hasMoreHistory: true,
      loading: false,
      error: null,
      onLoadEarlier: () => setVisit({ ...current, anchorId, expanded: true }),
    },
  };
}
