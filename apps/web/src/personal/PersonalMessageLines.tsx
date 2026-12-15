import type { ReactNode } from "react";

import type { TimelineRow, TimelineWorkEntry } from "~/components/chat/timelineRowContext";
import { AgentNotesLine, WakeNotesLine } from "./agentNotes/AgentNotesLine";
import { notificationMessageId, serverNoticeKind } from "./agentNotes/agentNotes";
import { RecalledContextLine } from "./memoryRecall/RecalledContextLine";

/** The quiet lines the fork shows under a message: its memory recall and the agent notes it carried. */
export function PersonalMessageLines(props: {
  readonly row: Extract<TimelineRow, { kind: "message" }>;
}) {
  return (
    <>
      <RecalledContextLine row={props.row} />
      <AgentNotesLine row={props.row} />
    </>
  );
}

/**
 * A timeline work row and the fork's quiet lines under it: the agent notes a work-item wake took
 * along. Any other row renders as it is.
 */
export function PersonalWorkEntryLines(props: {
  readonly workEntry: TimelineWorkEntry;
  readonly children: ReactNode;
}) {
  if (serverNoticeKind(notificationMessageId(props.workEntry.id)) !== "wake") return props.children;
  return (
    <>
      {props.children}
      <WakeNotesLine workEntry={props.workEntry} />
    </>
  );
}

/** `row` with the fork's quiet lines under it (`TimelineWorkEntryRow.tsx` hook). */
export const withPersonalWorkLines = (row: ReactNode, workEntry: TimelineWorkEntry) => (
  <PersonalWorkEntryLines workEntry={workEntry}>{row}</PersonalWorkEntryLines>
);
