import {
  OrchestrationV2DispatchCommandResult,
  OrchestratorMcpFailure,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { listAgentTools } from "../../mcp/resolveAgentTools.ts";
import { dispatchFailure, newCommandId, readThread, unavailable } from "../../mcp/threadAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { addPending } from "./pendingStore.ts";
import { changedLabels, hasActiveWork, pendingReply } from "./selfService.ts";
import {
  applySwitches,
  configureThreadToolsStore,
  followsDefault,
  offInThreadClause,
  readThreadToolsProfile,
  requestedSwitches,
  resolveServerNames,
  serverLabel,
  withDefaultChanges,
  withSet,
  writeThreadToolsProfile,
} from "./threadTools.ts";

const Switch = Schema.NullOr(Schema.Boolean);

/** The description every session sees; its listing adds what is off in that thread. */
export const THREAD_TOOLS_DESCRIPTION =
  'Read or set which MCP servers a thread\'s agent gets; omit `threadId` for this thread. No arguments: the catalogue (every server, its name, on/off and source). Turn on only what the task needs. `servers`: id or name ("gmail") to true, false, or null (default). `set`: turn on a named set; `defineSet` {name, servers} saves one (servers null deletes). `tools`: `server/tool` to false to hide one, null to restore (Claude, Codex only). `defaults`: name to "off" (opt-in everywhere) or "on". A thread mid-turn: the change applies when its turn ends; your own thread then gets a follow-up turn with it, and a message queued meanwhile starts with it. For a worker: `t3_thread_launch` without a message, set its tools here, then send the task.';

const isInvalidParams = Schema.is(McpSchema.InvalidParams);
const isInternalError = Schema.is(McpSchema.InternalError);

/** The name agents see and call; the source McpHttpServer registers lists it per session. */
export const THREAD_TOOLS_NAME = "thread_tools";
/**
 * The registered tool behind it, hidden from lists. A registered name always wins over a tool
 * source's, so the listed `thread_tools` comes from the source and its calls run this one, with
 * every access check McpToolAccess declares.
 */
export const THREAD_TOOLS_CALL_NAME = "thread_tools_call";

const ThreadToolsTool = Tool.make(THREAD_TOOLS_CALL_NAME, {
  description: THREAD_TOOLS_DESCRIPTION,
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    servers: Schema.optional(Schema.Record(Schema.String, Switch)),
    set: Schema.optional(Schema.String),
    defineSet: Schema.optional(
      Schema.Struct({ name: Schema.String, servers: Schema.NullOr(Schema.Array(Schema.String)) }),
    ),
    tools: Schema.optional(Schema.Record(Schema.String, Switch)),
    defaults: Schema.optional(Schema.Record(Schema.String, Schema.Literals(["on", "off"]))),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    servers: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        label: Schema.String,
        summary: Schema.String,
        on: Schema.Boolean,
        defaultOn: Schema.Boolean,
        /** "thread": this thread's own switch; "default": the server's default. */
        source: Schema.Literals(["thread", "default"]),
      }),
    ),
    hiddenTools: Schema.Array(Schema.String),
    sets: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    /** Set when the change waits for this thread's turn to end. */
    pending: Schema.optional(Schema.String),
    sequence: Schema.optional(OrchestrationV2DispatchCommandResult.fields.sequence),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
}).annotate(Tool.Destructive, true);

export const ThreadToolsToolkit = Toolkit.make(ThreadToolsTool);

type Params = typeof ThreadToolsTool.parametersSchema.Type;
type Rows = ReturnType<typeof listAgentTools>["mcpServers"];

const describe = Effect.fn("personal.threadTools.describe")(function* (threadId?: ThreadId) {
  const context = yield* readThread(threadId, ["runs", "runtimeRequests"]);
  const { thread } = context.projection;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(unavailable),
  );
  const list = (overrides: ThreadToolOverrides | undefined) =>
    listAgentTools({ settings, projectId: thread.projectId, overrides, providers: [] });
  return { context, thread, list };
});

const report = (threadId: ThreadId, rows: Rows, overrides: ThreadToolOverrides | undefined) => {
  const profile = readThreadToolsProfile();
  return {
    threadId,
    servers: rows.map((row) => ({
      name: row.name,
      label: serverLabel(profile, row.name),
      summary: row.summary,
      on: row.enabled,
      defaultOn: row.settingsEnabled,
      source: followsDefault(overrides, row.name) ? ("default" as const) : ("thread" as const),
    })),
    hiddenTools: Object.entries(overrides?.mcpServers ?? {}).flatMap(([key, on]) =>
      key.includes("/") && !on ? [key] : [],
    ),
    sets: Object.fromEntries(
      Object.entries(profile.sets ?? {}).map(([name, ids]) => [name, [...ids]]),
    ),
  };
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * How a change to a thread's switches lands: now on an idle thread; on a working one, pending
 * until its turn ends, with a follow-up turn when the caller changed its own thread.
 */
export function writePlan(input: {
  readonly callerThreadId: string | undefined;
  readonly targetThreadId: string;
  readonly targetBusy: boolean;
}): "now" | "pending" | "pending-follow-up" {
  if (!input.targetBusy) return "now";
  return input.callerThreadId === input.targetThreadId ? "pending-follow-up" : "pending";
}

const isRead = (input: Params) =>
  input.servers === undefined &&
  input.tools === undefined &&
  input.defaults === undefined &&
  input.set === undefined &&
  input.defineSet === undefined;

export const handlers = McpToolAccess.toLayer(ThreadToolsToolkit, {
  thread_tools_call: McpToolAccess.either(
    isRead,
    McpToolAccess.reads((input: Params) =>
      Effect.gen(function* () {
        const { thread, list } = yield* describe(input.threadId);
        return report(thread.id, list(thread.toolOverrides).mcpServers, thread.toolOverrides);
      }),
    ),
    McpToolAccess.writesThreads(
      (input: Params) => [input.threadId],
      (input: Params) =>
        Effect.gen(function* () {
          let profile = readThreadToolsProfile();
          if (input.defaults !== undefined) {
            const next = withDefaultChanges(profile, input.defaults);
            if (typeof next === "string") return yield* invalid(next);
            profile = next;
          }
          if (input.defineSet !== undefined) {
            const { name, servers } = input.defineSet;
            const resolved = resolveServerNames(profile, servers ?? []);
            if (resolved.unknown.length > 0) {
              return yield* invalid(
                `Unknown server(s) for set "${name}": ${resolved.unknown.join(", ")}.`,
              );
            }
            profile = withSet(profile, name, servers === null ? null : resolved.ids);
          }
          if (input.defaults !== undefined || input.defineSet !== undefined) {
            const saved = profile;
            yield* Effect.try({ try: () => writeThreadToolsProfile(saved), catch: unavailable });
          }
          const { context, thread, list } = yield* describe(input.threadId);
          const rows = list(thread.toolOverrides).mcpServers;
          const servers = requestedSwitches(profile, rows, input);
          if (typeof servers === "string") return yield* invalid(servers);
          const next = applySwitches(thread.toolOverrides, rows, servers, input.tools ?? {});
          const changed = !threadToolOverridesEqual(next, thread.toolOverrides);
          const plan = writePlan({
            callerThreadId: context.caller?.id,
            targetThreadId: thread.id,
            targetBusy: hasActiveWork(context.projection),
          });
          if (changed && plan !== "now") {
            const followUp = plan === "pending-follow-up";
            addPending(thread.id, { servers, tools: input.tools ?? {}, followUp });
            const { on, off } = changedLabels(rows, list(next).mcpServers);
            return {
              ...report(thread.id, list(next).mcpServers, next),
              pending: pendingReply(on, off, followUp),
            };
          }
          const sequence = changed
            ? (yield* context.threads
                .dispatch({
                  type: "thread.tool-overrides.set",
                  commandId: yield* newCommandId(),
                  threadId: thread.id,
                  toolOverrides: next,
                })
                .pipe(Effect.mapError(dispatchFailure))).sequence
            : undefined;
          return {
            ...report(thread.id, list(next).mcpServers, next),
            ...(sequence === undefined ? {} : { sequence }),
          };
        }),
    ),
  ),
});

/**
 * `thread_tools` as listed to one session, for the tool source McpHttpServer registers: the
 * registered tool with a description that ends with what is off in that thread. The registered
 * copy is hidden from lists and still takes every call.
 */
export const makeListing = Effect.fnUntraced(function* (
  registered: () => ReadonlyArray<{ readonly tool: McpSchema.Tool }>,
  callRegistered: (
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpSchema.McpServerClient>,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const offClause = Effect.fnUntraced(
    function* (threadId: ThreadId) {
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null) return "";
      const settings = yield* settingsService.getSettings;
      const profile = readThreadToolsProfile();
      const rows = listAgentTools({
        settings,
        projectId: shell.projectId,
        overrides: shell.toolOverrides,
        providers: [],
      }).mcpServers;
      return offInThreadClause(
        rows.filter((row) => !row.enabled).map((row) => serverLabel(profile, row.name)),
      );
    },
    Effect.orElseSucceed(() => ""),
  );
  return {
    owns: (name: string) => name === THREAD_TOOLS_NAME,
    list: Effect.gen(function* () {
      const entry = registered().find(({ tool }) => tool.name === ThreadToolsTool.name);
      if (entry === undefined) return [];
      const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      const threadId = Option.getOrUndefined(scope)?.thread?.threadId;
      const clause = threadId === undefined ? "" : yield* offClause(threadId);
      const description =
        clause === "" ? THREAD_TOOLS_DESCRIPTION : `${THREAD_TOOLS_DESCRIPTION} ${clause}`;
      // Claude Code defers MCP tools, and this description names the servers that are off, so the
      // session's listing asks for it up front. The registered tool stays deferred.
      const _meta = { ...entry.tool._meta, "anthropic/alwaysLoad": true };
      return [new McpSchema.Tool({ ...entry.tool, name: THREAD_TOOLS_NAME, description, _meta })];
    }),
    // The calling client is in the request; reading it optionally keeps it out of the layer.
    call: (_name: string, args: Readonly<Record<string, unknown>>) =>
      Effect.serviceOption(McpSchema.McpServerClient).pipe(
        Effect.flatMap((client) =>
          Option.isNone(client)
            ? Effect.fail(new McpSchema.InternalError({ message: "No MCP client for this call." }))
            : callRegistered(args).pipe(
                Effect.provideService(McpSchema.McpServerClient, client.value),
                Effect.mapError((error) =>
                  isInvalidParams(error) || isInternalError(error)
                    ? error
                    : new McpSchema.InternalError({ message: error.message }),
                ),
              ),
        ),
      ),
  };
});

/** Points the store at this server's state folder when the MCP tools start. */
export const layer = Layer.effectDiscard(
  Effect.map(ServerConfig.ServerConfig, (config) => configureThreadToolsStore(config.stateDir)),
);
