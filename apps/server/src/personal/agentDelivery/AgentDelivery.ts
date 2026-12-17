/**
 * The fork's hook into `t3_thread_send` (one line in OrchestratorMcpService). It classifies the
 * send (`classify.ts`); a routine note joins the recipient's work-item wake queue and rides its
 * next turn as one digest, an FYI note is filed outside every thread's history, and everything
 * else returns undefined so upstream delivers it as before.
 */
import {
  type MessageId,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  latestActiveRun,
  type ThreadManagementServiceShape,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { type McpInvocationScope, threadLinkFor } from "../../mcp/McpInvocationContext.ts";
import { soulSlugOf } from "../agentRoles.ts";
import { cliAuthorOf } from "./cliAuthor.ts";
import * as WorkItems from "../workItems/WorkItems.ts";
import { isWakeMessageId } from "../workItems/schemas.ts";
import {
  classifySend,
  initiatorOfRun,
  ROUTINE_DEFAULT_SOULS,
  type RunMessage,
} from "./classify.ts";

// Providers read a leading slash command or `$skill` mention as a prompt (upstream's rule).
const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

export interface HoldInput {
  readonly threadManagement: ThreadManagementServiceShape;
  readonly scope: McpInvocationScope;
  /** The calling agent's thread with its runs; undefined for a client outside a thread. */
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
  readonly target: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly input: OrchestratorMcpThreadSendInput;
  /** Stable across retries that reuse `clientRequestId`: the note's event id. */
  readonly messageId: MessageId;
}

type Caller = NonNullable<HoldInput["parent"]>;
type Message = OrchestrationV2ThreadProjection["messages"][number];

const toRunMessage = (message: Message): RunMessage => ({
  createdBy: message.createdBy,
  creationSource: message.creationSource,
  workItemWake: isWakeMessageId(message.id),
  answeredCard: WorkItems.wakeCarriesAnswer(message.id),
  williamAuthored: WorkItems.messageAuthor(message.id) === WorkItems.WILLIAM_AUTHOR,
});

/** What the sender's run and thread say about who it works for. */
const loadOrigin = Effect.fn("AgentDelivery.loadOrigin")(function* (
  threadManagement: ThreadManagementServiceShape,
  caller: Caller,
  targetThreadId: string,
) {
  const activeRun = latestActiveRun(caller);
  if (activeRun === undefined) return { initiator: "unknown" as const, requesterIsTarget: false };
  const runMessages = (yield* threadManagement.getThreadRecords(caller.thread.id, ["messages"], {
    messageRunIds: [activeRun.id],
    messageRoles: ["user"],
  })).messages;
  const initiating =
    runMessages.find((message) => message.id === activeRun.userMessageId) ??
    (yield* threadManagement.getThreadRecords(caller.thread.id, ["messages"], {
      messageIds: [activeRun.userMessageId],
    })).messages[0];
  // The thread's first message names who launched it (`t3_thread_launch` sets the sender).
  const { runs } = yield* threadManagement.getThreadRecords(caller.thread.id, ["runs"]);
  const firstRun = runs.toSorted((left, right) => left.ordinal - right.ordinal)[0];
  const first =
    firstRun === undefined
      ? undefined
      : (yield* threadManagement.getThreadRecords(caller.thread.id, ["messages"], {
          messageIds: [firstRun.userMessageId],
        })).messages[0];
  const requesterIsTarget = [
    ...runMessages,
    ...(initiating ? [initiating] : []),
    ...(first ? [first] : []),
  ].some((message) => message.senderThreadId === targetThreadId);
  return {
    initiator: initiatorOfRun(
      initiating === undefined ? undefined : toRunMessage(initiating),
      runMessages.map(toRunMessage),
    ),
    requesterIsTarget,
  };
});

const heldResult = (hold: HoldInput, delivery: "routine" | "fyi") =>
  ({
    threadId: hold.target.thread.id,
    link: threadLinkFor(hold.scope, hold.target.thread.id, hold.target.thread.title),
    messageId: hold.messageId,
    // A held note has no run: nothing answers it, so there is nothing to wait on.
    delivery: delivery === "routine" ? "batched" : "filed",
  }) satisfies OrchestratorMcpThreadSendResult;

const holdSendUnsafe = Effect.fn("AgentDelivery.holdSend")(function* (hold: HoldInput) {
  const { parent: caller, input: send, target, threadManagement, scope } = hold;
  // A CLI send names its author on its session; record it whatever the send's delivery.
  const author = caller === undefined ? cliAuthorOf(scope) : undefined;
  if (author !== undefined) {
    yield* WorkItems.recordMessageAuthor({
      messageId: hold.messageId,
      threadId: target.thread.id,
      author,
    });
  }
  // A retry of a note already held gets the same answer, however it would classify now.
  const filed = WorkItems.filedNote(hold.messageId);
  if (filed !== undefined && filed.threadId === target.thread.id)
    return heldResult(hold, filed.class);
  const targetSoul = soulSlugOf(target.thread.id);
  // Only an explicit delivery or a recipient that batches by default needs the reads below.
  if (
    send.delivery === undefined &&
    (targetSoul === undefined || !ROUTINE_DEFAULT_SOULS.has(targetSoul))
  ) {
    return undefined;
  }
  const linked = scope.client?.linked === true;
  const sender = linked || caller === undefined ? undefined : caller;
  const origin =
    sender === undefined || send.delivery !== undefined
      ? { initiator: "unknown" as const, requesterIsTarget: false }
      : yield* loadOrigin(threadManagement, sender, target.thread.id);
  const delivery = classifySend({
    requested: send.delivery,
    explicitMode: send.mode !== undefined,
    needsTurn: send.freshContext === true || send.outputSchema !== undefined,
    command: LEADING_COMMAND.test(send.message),
    senderThreadId: sender?.thread.id,
    senderParentThreadId: caller?.thread.lineage.parentThreadId ?? null,
    targetThreadId: target.thread.id,
    targetParentThreadId: target.thread.lineage.parentThreadId,
    initiator: origin.initiator,
    requesterIsTarget: origin.requesterIsTarget,
    targetSoul,
  });
  if (delivery === "now") return undefined;
  const stored = yield* WorkItems.fileNote({
    eventId: hold.messageId,
    threadId: target.thread.id,
    senderThreadId: caller?.thread.id ?? null,
    class: delivery,
    text: send.message,
    ...(author === undefined ? {} : { senderLabel: author }),
  });
  return stored ? heldResult(hold, delivery) : undefined;
});

/** The held send's result, or undefined to deliver it as upstream does. A failure delivers. */
export const holdSend = (hold: HoldInput) =>
  holdSendUnsafe(hold).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Agent delivery fell back to a normal send", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
