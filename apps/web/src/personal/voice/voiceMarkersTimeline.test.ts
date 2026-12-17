import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "~/session-logic";

// Fast answers (README: voiceCall › Fast answers): the desktop's timeline never shows a marker.
const now = DateTime.makeUnsafe("2026-12-17T00:00:00.000Z");
const reply = (id: string, ordinal: number, text: string): OrchestrationV2ProjectedTurnItem => {
  const item = {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread-call"),
    runId: RunId.make("run-call"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "assistant_message",
    messageId: MessageId.make(`message-${id}`),
    text,
    streaming: false,
  } as OrchestrationV2TurnItem;
  return {
    position: ordinal,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
};

describe("Fast answers' markers on the desktop", () => {
  it("shows a handoff reply without its marker, and hides a reply that was only [[quiet]]", () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        reply("answer", 1, "I'll email Sam now.\n\n[[continue: email Sam about Saturday's game]]"),
        reply("quiet", 2, "[[quiet]]"),
      ],
      optimisticMessages: [],
    });
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    if (entry?.kind !== "message") throw new Error("expected the answer");
    // Markdown, copy, Read aloud and reply all read this text.
    expect(entry.message.text).toBe("I'll email Sam now.");
    // The "Continuing" line reads the task from the reply's own item.
    expect(entry.projectedItem?.item).toMatchObject({
      text: expect.stringContaining("[[continue: email Sam"),
    });
  });
});
