/**
 * The fork's hook into `t3_thread_send` (one line in OrchestratorMcpService). It classifies the
 * send (`classify.ts`); a routine note joins the recipient's work-item wake queue for one digest
 * per window, an FYI note is filed outside every thread's history, and everything else returns
 * undefined so upstream delivers it as before.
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
import * as WorkItems from "../workItems/WorkItems.ts";
import { classifySend, initiatorOf } from "./classify.ts";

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

const holdSendUnsafe = Effect.fn("AgentDelivery.holdSend")(function* (hold: HoldInput) {
  const { parent: caller, input: send, target, threadManagement, scope } = hold;
  const linked = scope.client?.linked === true;
  const activeRun = caller === undefined ? undefined : latestActiveRun(caller);
  const initiating =
    caller === undefined || activeRun === undefined
      ? undefined
      : (yield* threadManagement.getThreadRecords(caller.thread.id, ["messages"], {
          messageIds: [activeRun.userMessageId],
        })).messages[0];
  const delivery = classifySend({
    requested: send.delivery,
    explicitMode: send.mode !== undefined,
    needsTurn: send.freshContext === true || send.outputSchema !== undefined,
    command: LEADING_COMMAND.test(send.message),
    senderThreadId: linked || caller === undefined ? undefined : caller.thread.id,
    senderParentThreadId: caller?.thread.lineage.parentThreadId ?? null,
    targetThreadId: target.thread.id,
    targetParentThreadId: target.thread.lineage.parentThreadId,
    initiator: initiatorOf(initiating),
    targetSoul: soulSlugOf(target.thread.id),
  });
  if (delivery === "now") return undefined;
  // The reply names the recipient's latest run, so a caller that waits on it returns at once.
  const shell = yield* threadManagement.getThreadShell(target.thread.id);
  if (shell === null || shell.latestRunId === null) return undefined;
  const run = (yield* threadManagement.getThreadRecords(target.thread.id, ["runs"], {
    runIds: [shell.latestRunId],
  })).runs[0];
  if (run === undefined) return undefined;
  const filed = yield* WorkItems.fileNote({
    eventId: hold.messageId,
    threadId: target.thread.id,
    senderThreadId: caller?.thread.id ?? null,
    class: delivery,
    text: send.message,
  });
  if (!filed) return undefined;
  return {
    threadId: target.thread.id,
    link: threadLinkFor(scope, target.thread.id, target.thread.title),
    messageId: hold.messageId,
    runId: run.id,
    status: run.status,
    delivery: delivery === "routine" ? "batched" : "filed",
  } satisfies OrchestratorMcpThreadSendResult;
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
