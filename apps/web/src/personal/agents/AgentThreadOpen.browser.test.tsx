import { type LegendListRef } from "@legendapp/list/react";
import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { createRef, type ComponentProps } from "react";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { MessagesTimeline } from "~/components/chat/MessagesTimeline";
import { ThreadTimeline } from "~/components/chat/ThreadTimeline";
import { render } from "../../../test/render";
import { useAgentRolesStore } from "./agentRolesStore";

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

/** The timeline as ChatView mounts it, so an agent thread takes the same path as any other. */
function AgentThreadTimeline({ entries }: { entries: ReadonlyArray<Entry> }) {
  return (
    <ThreadTimeline
      threadDetailRef={null}
      entriesInput={{ optimisticMessages: [] }}
      draftEntries={entries}
      activeThreadKey={THREAD_KEY}
      syncing={false}
      detailLoading={false}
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
    />
  );
}

it("opens an agent thread at its latest turn with the pane full, no blank band above it", async () => {
  useAgentRolesStore.setState({ roles: { [THREAD_KEY]: "inner" } });
  // A long thread whose latest turn is still running: its newest reply is one short line.
  const entries = Array.from({ length: 30 }, (_, index) =>
    message(
      `m${index}`,
      index % 2 === 0 ? "user" : "assistant",
      index === 29 ? "Short latest reply." : `Earlier turn ${index}. `.repeat(20),
    ),
  );
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  await using screen = await render(<AgentThreadTimeline entries={entries} />, { container });

  const reply = screen.getByText("Short latest reply.");
  await expect.element(reply).toBeVisible();
  const paneTop = container.getBoundingClientRect().top;
  const composerTop = container.getBoundingClientRect().bottom - COMPOSER_INSET;
  await expect
    .poll(() => composerTop - reply.element().getBoundingClientRect().bottom)
    .toBeLessThan(80);
  // Earlier turns fill the pane above the reply: one reaches the pane's top, and the nearest
  // one ends right above the reply, so no empty band sits anywhere above it.
  const earlierRects = () =>
    screen
      .getByText(/^Earlier turn \d+\./)
      .elements()
      .map((element) => element.getBoundingClientRect());
  await expect
    .poll(() => Math.min(...earlierRects().map((rect) => rect.top)))
    .toBeLessThanOrEqual(paneTop + 80);
  const replyTop = reply.element().getBoundingClientRect().top;
  const nearestAbove = Math.max(
    ...earlierRects()
      .filter((rect) => rect.bottom <= replyTop)
      .map((rect) => rect.bottom),
  );
  expect(replyTop - nearestAbove).toBeLessThan(120);
  // Agent threads page history the way every other thread does.
  expect(screen.getByRole("button", { name: "Load earlier turns" }).query()).toBeNull();
});
