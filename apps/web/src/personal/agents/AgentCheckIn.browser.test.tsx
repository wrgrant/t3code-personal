import { type LegendListRef } from "@legendapp/list/react";
import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { createRef, type ComponentProps } from "react";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { MessagesTimeline } from "~/components/chat/MessagesTimeline";
import { render } from "../../../test/render";
import { useAgentRolesStore } from "./agentRolesStore";
import { useAgentCheckIn } from "./useAgentCheckIn";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

const CREATED_AT = "2026-03-17T19:12:28.000Z";
const THREAD_KEY = "environment-local:agent-thread";
const COMPOSER_INSET = 300;

function message(id: string, role: "user" | "assistant", text: string): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}

function CheckInTimeline({ entries }: { entries: ReadonlyArray<Entry> }) {
  const checkIn = useAgentCheckIn(THREAD_KEY, entries, undefined);
  return (
    <MessagesTimeline
      isWorking={false}
      listRef={createRef<LegendListRef | null>()}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey={THREAD_KEY}
      onOpenThread={() => {}}
      onForkFromRun={async () => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={() => {}}
      activeThreadEnvironmentId={EnvironmentId.make("environment-local")}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot={undefined}
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={COMPOSER_INSET}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
      {...checkIn}
    />
  );
}

it("sits a short check-in reply just above the composer, not under the divider", async () => {
  useAgentRolesStore.setState({ roles: { [THREAD_KEY]: "inner" } });
  const entries = Array.from({ length: 30 }, (_, index) =>
    message(
      `m${index}`,
      index % 2 === 0 ? "user" : "assistant",
      index === 29 ? "Short latest reply." : `Earlier turn ${index}. `.repeat(20),
    ),
  );
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  await using screen = await render(<CheckInTimeline entries={entries} />, { container });

  await expect.element(screen.getByRole("button", { name: "Load earlier turns" })).toBeVisible();
  const reply = screen.getByText("Short latest reply.");
  await expect.element(reply).toBeVisible();
  const composerTop = container.getBoundingClientRect().bottom - COMPOSER_INSET;
  // The windowed thread is far shorter than the pane; the reply still ends just above the
  // composer rather than leaving the pane's height empty beneath it.
  await expect
    .poll(() => composerTop - reply.element().getBoundingClientRect().bottom)
    .toBeLessThan(80);
  expect(composerTop - reply.element().getBoundingClientRect().bottom).toBeGreaterThanOrEqual(0);

  // The divider still brings back the rest of the thread.
  await screen.getByRole("button", { name: "Load earlier turns" }).click();
  await expect.element(screen.getByText(/^Earlier turn 27\./)).toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Load earlier turns" }))
    .not.toBeInTheDocument();
});
