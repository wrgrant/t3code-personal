import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineWorkEntry,
} from "~/components/chat/timelineRowContext";
import { render } from "../../../test/render";
import { PersonalWorkEntryLines } from "../PersonalMessageLines";
import type { AgentNote } from "./agentNotes";
import { threadNotesKey, useAgentNotesStore } from "./agentNotesStore";

const environmentId = EnvironmentId.make("env-wake-notes");
const threadId = ThreadId.make("thread-david");
const wakeMessageId = "personal-work-item-batch-message:b1";

const workEntry = (messageId: string): TimelineWorkEntry =>
  ({
    id: `turn-item:message:${encodeURIComponent(messageId)}`,
    createdAt: "2026-12-15T08:00:00Z",
    runId: RunId.make("run-wake"),
    label: "Assigned W1 Check the export · 3 agent notes",
    tone: "info",
    itemType: "notification",
  }) as TimelineWorkEntry;

const note = (n: number): AgentNote => ({
  eventId: `message:n${n}`,
  class: "routine",
  senderThreadId: "thread-worker",
  senderTitle: "Worker",
  text: `note ${n}`,
  createdAt: Date.parse("2026-12-15T07:59:00Z") + n,
  deliveredMessageId: wakeMessageId,
});

const row = (entry: TimelineWorkEntry) => (
  <TimelineRowCtx.Provider
    value={
      {
        threadRef: { environmentId, threadId },
        routeThreadKey: `${environmentId}:${threadId}`,
        onOpenThread: () => undefined,
      } as never
    }
  >
    <TimelineRowActivityCtx.Provider value={{ latestRunId: null } as never}>
      <PersonalWorkEntryLines workEntry={entry}>
        <span>wake row</span>
      </PersonalWorkEntryLines>
    </TimelineRowActivityCtx.Provider>
  </TimelineRowCtx.Provider>
);

function seed(): Disposable {
  useAgentNotesStore.setState({
    threads: {
      [threadNotesKey(environmentId, threadId)]: {
        notes: [note(1), note(2), note(3)],
        fetchedAt: Date.parse("2026-12-15T08:00:01Z"),
        truncated: false,
        answerWakeIds: new Set(),
        williamMessageIds: undefined,
        askedMessageIds: new Set(),
      },
    },
  });
  return { [Symbol.dispose]: () => useAgentNotesStore.setState({ threads: {} }) };
}

describe("review 2 M2: notes that rode a work-item wake", () => {
  it("show their line under the wake's notification row, and open to each note", async () => {
    using _seeded = seed();
    await using screen = await render(row(workEntry(wakeMessageId)), { router: false });
    await expect.element(screen.getByText("wake row")).toBeVisible();
    const line = screen.getByTestId("agent-notes-line");
    await expect.element(line).toHaveTextContent("3 agent notes");
    await line.click();
    const list = screen.getByTestId("agent-notes-list");
    await expect.element(list.getByText("note 1")).toBeVisible();
    await expect.element(list.getByText("note 3")).toBeVisible();
  });

  it("leave any other notification row as it is", async () => {
    using _seeded = seed();
    await using screen = await render(row(workEntry("personal-restart-notice:q1")), {
      router: false,
    });
    await expect.element(screen.getByText("wake row")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="agent-notes-line"]')).toBeNull();
  });
});
