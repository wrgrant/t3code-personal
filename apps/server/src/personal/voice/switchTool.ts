import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type { ThreadSwitch } from "./callSession.ts";
import { isBackRequest, resolveSwitchTarget, type SwitchCandidate } from "./threadMatch.ts";

/**
 * `voice_call_switch_thread` (W124): lets an agent move William's live voice call to another
 * thread when he asks ("take me over to David", "go back to Software Factory", "let's talk to
 * Walt"), resolving fuzzy names across thread titles, agent soul slugs, and project names.
 */
export const VOICE_SWITCH_TOOL_NAME = "voice_call_switch_thread";

export interface ActiveVoiceCallInfo {
  readonly callId: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly switches: ReadonlyArray<ThreadSwitch>;
}

export interface SwitchThreadOutcome {
  readonly threadId: string;
  readonly title: string;
  readonly previousThreadId: string;
  readonly previousTitle: string;
  readonly switched: boolean;
}

export interface VoiceSwitchRuntime {
  readonly activeCall: () => ActiveVoiceCallInfo | null;
  readonly listCandidates: () => Effect.Effect<ReadonlyArray<SwitchCandidate>>;
  readonly switchThread: (
    callId: string,
    toThreadId: string,
    by: "sidebar" | "tool",
  ) => Effect.Effect<SwitchThreadOutcome, { readonly reason: string; readonly message?: string }>;
}

let currentRuntime: VoiceSwitchRuntime | undefined;

export function setVoiceSwitchRuntime(runtime: VoiceSwitchRuntime | undefined): void {
  currentRuntime = runtime;
}

export function currentVoiceSwitchRuntime(): VoiceSwitchRuntime | undefined {
  return currentRuntime;
}

const VoiceSwitchCandidateResult = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  projectTitle: Schema.optionalKey(Schema.String),
});

const VoiceSwitchResult = Schema.Struct({
  status: Schema.Literals([
    "switched",
    "already_there",
    "ambiguous",
    "archived",
    "not_found",
    "no_history",
  ]),
  threadId: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  previousThreadId: Schema.optionalKey(Schema.String),
  previousTitle: Schema.optionalKey(Schema.String),
  matches: Schema.optionalKey(Schema.Array(VoiceSwitchCandidateResult)),
  message: Schema.String,
});

const VoiceSwitchTool = Tool.make(VOICE_SWITCH_TOOL_NAME, {
  description:
    'Move William\'s live voice call to another thread and open that thread in the UI. Call this when William asks to talk to another agent, project, or thread (e.g. "take me over to David", "go back to Software Factory", "let\'s talk to Walt", or "back" to return to the previous thread). Matches by thread ID, agent name, thread title, or project name. If the result is "ambiguous", ask William which match he meant rather than guessing.',
  parameters: Schema.Struct({
    target: Schema.String.annotate({
      description:
        'The thread name, agent name, project name, thread ID, or "back" to return to the previous thread.',
    }),
  }),
  success: VoiceSwitchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const VoiceSwitchToolkit = Toolkit.make(VoiceSwitchTool);

const failure = (message: string, code: "invalid_request" | "orchestration_error") =>
  new OrchestratorMcpFailure({ code, message });

export const executeVoiceSwitch = Effect.fn("VoiceSwitch.execute")(function* (
  runtime: VoiceSwitchRuntime,
  target: string,
) {
  const active = runtime.activeCall();
  if (active === null) {
    return yield* failure("No live voice call is running right now.", "invalid_request");
  }

  if (isBackRequest(target)) {
    const previous = active.switches.at(-1);
    if (previous === undefined) {
      return {
        status: "no_history" as const,
        message: "There is no previous thread in this call to switch back to.",
      };
    }
    const outcome = yield* runtime
      .switchThread(active.callId, previous.fromThreadId, "tool")
      .pipe(
        Effect.mapError((error) =>
          failure(
            error.reason === "archived"
              ? `"${previous.fromTitle}" is archived and can't be switched into.`
              : (error.message ?? `Could not switch back to "${previous.fromTitle}".`),
            "invalid_request",
          ),
        ),
      );
    return {
      status: outcome.switched ? ("switched" as const) : ("already_there" as const),
      threadId: outcome.threadId,
      title: outcome.title,
      previousThreadId: outcome.previousThreadId,
      previousTitle: outcome.previousTitle,
      message: outcome.switched
        ? `Switched the voice call back to ${outcome.title}.`
        : `The voice call is already in ${outcome.title}.`,
    };
  }

  const candidates = yield* runtime.listCandidates();
  const resolved = resolveSwitchTarget(target, candidates);
  switch (resolved.kind) {
    case "none":
      return {
        status: "not_found" as const,
        message: `No active thread matched "${target}". Ask William to clarify which thread he wants.`,
      };
    case "archived":
      return {
        status: "archived" as const,
        threadId: resolved.candidate.threadId,
        title: resolved.candidate.title,
        message: `"${resolved.candidate.title}" is archived. Tell William it is archived and needs to be unarchived first.`,
      };
    case "ambiguous":
      return {
        status: "ambiguous" as const,
        matches: resolved.candidates.map((candidate) => ({
          threadId: candidate.threadId,
          title: candidate.title,
          ...(candidate.projectTitle === undefined ? {} : { projectTitle: candidate.projectTitle }),
        })),
        message: `Multiple threads matched "${target}": ${resolved.candidates.map((c) => c.title).join(", ")}. Ask William which one he meant.`,
      };
    case "match": {
      const outcome = yield* runtime
        .switchThread(active.callId, resolved.candidate.threadId, "tool")
        .pipe(
          Effect.mapError((error) =>
            failure(
              error.reason === "archived"
                ? `"${resolved.candidate.title}" is archived.`
                : (error.message ?? `Could not switch to "${resolved.candidate.title}".`),
              "invalid_request",
            ),
          ),
        );
      return {
        status: outcome.switched ? ("switched" as const) : ("already_there" as const),
        threadId: outcome.threadId,
        title: outcome.title,
        previousThreadId: outcome.previousThreadId,
        previousTitle: outcome.previousTitle,
        message: outcome.switched
          ? `Switched the voice call to ${outcome.title}.`
          : `The voice call is already in ${outcome.title}.`,
      };
    }
  }
});

export const handlers = McpToolAccess.toLayer(VoiceSwitchToolkit, {
  voice_call_switch_thread: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* McpInvocationContext.requireThreadScope(scope, "Switching the voice call thread");
      const runtime = currentVoiceSwitchRuntime();
      if (runtime === undefined) {
        return yield* failure(
          "Voice calls aren't running in this T3 server.",
          "orchestration_error",
        );
      }
      return yield* executeVoiceSwitch(runtime, input.target);
    }),
  ),
});
