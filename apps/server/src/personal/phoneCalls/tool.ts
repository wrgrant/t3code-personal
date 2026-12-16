import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { currentPhoneCalls, PhoneCallProblem } from "./PhoneCalls.ts";

/**
 * `t3_call_william` (README: phoneIncomingCalls): an agent rings William's iPhone like a phone
 * call. Answering opens a voice call in the thread, whose first words are the reason and the
 * decision; declining or no answer wakes the caller to leave a decision card instead.
 */
const CALL_WILLIAM_NAME = "t3_call_william";

const CallWilliamTool = Tool.make(CALL_WILLIAM_NAME, {
  description:
    "Ring the user's iPhone as a phone call, for a decision that can't wait for a card: only when your interruption rules allow a call. They answer like a normal call; the call opens as a voice call in `threadId` (default: this thread), and its first words say who is calling, `reason`, and `decision`, so write both to be heard: short, plain, no links. Returns once the phone rings (`ringId`); the call itself runs in the thread. If they decline or don't answer within about 40 s, you are woken with a note to leave the decision as a t3_request_decision card instead; don't ring again for the same thing.",
  parameters: Schema.Struct({
    reason: Schema.String.annotate({
      description: 'Why you are calling, as a clause ("the venue needs an answer by noon").',
    }),
    decision: Schema.String.annotate({
      description: 'What they need to decide, as a question ("Book the 6 pm slot or the 7 pm?").',
    }),
    threadId: Schema.optionalKey(
      Schema.String.annotate({ description: "The thread the call opens in; default this one." }),
    ),
    caller: Schema.optionalKey(
      Schema.String.annotate({
        description: "Who is calling, as the lock screen shows it; default this thread's title.",
      }),
    ),
  }),
  success: Schema.Struct({ ringId: Schema.String, phones: Schema.Number, status: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PhoneCallsToolkit = Toolkit.make(CallWilliamTool);

const isProblem = Schema.is(PhoneCallProblem);

const failure = (message: string, code: "invalid_request" | "orchestration_error") =>
  new OrchestratorMcpFailure({ code, message });

export const handlers = McpToolAccess.toLayer(PhoneCallsToolkit, {
  t3_call_william: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const phoneCalls = currentPhoneCalls();
      if (phoneCalls === undefined)
        return yield* failure(
          "Phone calls aren't running in this T3 server.",
          "orchestration_error",
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "Calling William");
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const callerThreadId = thread.threadId;
      const targetId = ThreadId.make(input.threadId ?? callerThreadId);
      const [caller, target] = yield* Effect.all([
        threads.getThreadShell(callerThreadId).pipe(Effect.orElseSucceed(() => null)),
        threads.getThreadShell(targetId).pipe(Effect.orElseSucceed(() => null)),
      ]);
      if (caller === null || target === null || target.deletedAt !== null)
        return yield* failure("The thread for the call was not found.", "invalid_request");
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      // Wakes the agent that rang, as a quiet system note on its thread, once per ring.
      const notify = (text: string, ringId: string) =>
        run(
          threads
            .sendToThread({
              commandId: CommandId.make(`personal-phone-ring:${ringId}`),
              messageId: MessageId.make(`personal-phone-ring:${ringId}`),
              projectId: caller.projectId,
              threadId: callerThreadId,
              text,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "system" },
                outcome: "updated",
                summary: text.split("\n")[0] ?? text,
              } satisfies OrchestrationV2Notification,
            })
            .pipe(Effect.asVoid),
        );
      const rang = yield* Effect.tryPromise({
        try: () =>
          phoneCalls.call({
            threadId: String(targetId),
            callerThreadId: String(callerThreadId),
            caller: input.caller ?? caller.title ?? "T3",
            reason: input.reason,
            decision: input.decision,
            notify,
          }),
        catch: (error) =>
          isProblem(error)
            ? failure(error.message, "invalid_request")
            : failure(`Couldn't ring: ${String(error)}`, "orchestration_error"),
      });
      return { ringId: rang.ringId, phones: rang.phones, status: "ringing" };
    }),
  ),
});
