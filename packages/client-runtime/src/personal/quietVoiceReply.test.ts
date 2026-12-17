import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { turnItemIsWithdrawnReply } from "../state/turnItemPresentation.ts";

// Fast answers (README: voiceCall › Fast answers): the feeds skip a reply that was only `[[quiet]]`.
function reply(text: string, streaming = false): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-12-17T00:00:00.000Z");
  return {
    id: TurnItemId.make("item-reply"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "assistant_message",
    messageId: MessageId.make("message-1"),
    text,
    streaming,
  } as OrchestrationV2TurnItem;
}

describe("a voice call's quiet reply", () => {
  it("has nothing to show, so both feeds skip it", () => {
    expect(turnItemIsWithdrawnReply(reply("[[quiet]]"))).toBe(true);
    expect(turnItemIsWithdrawnReply(reply(" [[ quiet ]]\n"))).toBe(true);
  });

  it("leaves any reply with words in it, including one that hands work on", () => {
    expect(turnItemIsWithdrawnReply(reply("Done. [[quiet]]"))).toBe(false);
    expect(turnItemIsWithdrawnReply(reply("On it.\n\n[[continue: send the email]]"))).toBe(false);
    expect(turnItemIsWithdrawnReply(reply("Plain answer."))).toBe(false);
  });
});
