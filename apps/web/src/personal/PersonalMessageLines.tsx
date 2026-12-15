import type { TimelineRow } from "~/components/chat/timelineRowContext";
import { AgentNotesLine } from "./agentNotes/AgentNotesLine";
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
