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
import { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { listAgentTools } from "../../mcp/resolveAgentTools.ts";
import { dispatchFailure, newCommandId, readThread, unavailable } from "../../mcp/threadAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  configureThreadToolsStore,
  readThreadToolsProfile,
  writeThreadToolsProfile,
} from "./threadTools.ts";

const Switch = Schema.NullOr(Schema.Boolean);

const ThreadToolsTool = Tool.make("thread_tools", {
  description:
    'Read or set which MCP servers a thread\'s agent gets; omit `threadId` for this thread. `servers`: name to true, false, or null (default). `tools`: `server/tool` to false to hide one, null to restore. `defaults`: name to "off" (opt-in everywhere) or "on". Applies on the thread\'s next turn; refused while it works. For a worker: launch it without a message, set tools, then send.',
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    servers: Schema.optional(Schema.Record(Schema.String, Switch)),
    tools: Schema.optional(Schema.Record(Schema.String, Switch)),
    defaults: Schema.optional(Schema.Record(Schema.String, Schema.Literals(["on", "off"]))),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    servers: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        summary: Schema.String,
        on: Schema.Boolean,
        defaultOn: Schema.Boolean,
      }),
    ),
    hiddenTools: Schema.Array(Schema.String),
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

/** The thread's switches with the requested changes; a switch equal to the default is dropped. */
export function applySwitches(
  overrides: ThreadToolOverrides | undefined,
  rows: ReadonlyArray<{ readonly name: string; readonly settingsEnabled: boolean }>,
  servers: Readonly<Record<string, boolean | null>>,
  tools: Readonly<Record<string, boolean | null>>,
): ThreadToolOverrides {
  const next: Record<string, boolean> = { ...overrides?.mcpServers };
  const defaults = new Map(rows.map((row) => [row.name, row.settingsEnabled]));
  for (const [name, on] of Object.entries(servers)) {
    // T3's own server is on by default and not listed.
    const fallback = defaults.get(name) ?? true;
    if (on === null || on === fallback) delete next[name];
    else next[name] = on;
  }
  for (const [key, on] of Object.entries(tools)) {
    if (on === null || on) delete next[key];
    else next[key] = false;
  }
  const { mcpServers: _servers, ...rest } = overrides ?? {};
  return Object.keys(next).length === 0 ? rest : { ...rest, mcpServers: next };
}

const describe = Effect.fn("personal.threadTools.describe")(function* (threadId?: ThreadId) {
  const context = yield* readThread(threadId);
  const { thread } = context.projection;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(unavailable),
  );
  const list = (overrides: ThreadToolOverrides | undefined) =>
    listAgentTools({ settings, projectId: thread.projectId, overrides, providers: [] });
  return { context, thread, list };
});

const report = (
  threadId: ThreadId,
  rows: ReturnType<typeof listAgentTools>["mcpServers"],
  overrides: ThreadToolOverrides | undefined,
) => ({
  threadId,
  servers: rows.map((row) => ({
    name: row.name,
    summary: row.summary,
    on: row.enabled,
    defaultOn: row.settingsEnabled,
  })),
  hiddenTools: Object.entries(overrides?.mcpServers ?? {}).flatMap(([key, on]) =>
    key.includes("/") && !on ? [key] : [],
  ),
});

const isRead = (input: Params) =>
  input.servers === undefined && input.tools === undefined && input.defaults === undefined;

export const handlers = McpToolAccess.toLayer(ThreadToolsToolkit, {
  thread_tools: McpToolAccess.either(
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
          if (input.defaults !== undefined) {
            const profile = readThreadToolsProfile();
            const defaults = { ...profile.defaults };
            for (const [name, value] of Object.entries(input.defaults)) {
              if (name === "t3-code" && value === "off") {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "T3's own tools cannot default to off; turn them off per thread.",
                });
              }
              if (value === "on") delete defaults[name];
              else defaults[name] = value;
            }
            yield* Effect.try({
              try: () => writeThreadToolsProfile({ ...profile, defaults }),
              catch: unavailable,
            });
          }
          const { context, thread, list } = yield* describe(input.threadId);
          const next = applySwitches(
            thread.toolOverrides,
            list(thread.toolOverrides).mcpServers,
            input.servers ?? {},
            input.tools ?? {},
          );
          const changed = !threadToolOverridesEqual(next, thread.toolOverrides);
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

/** Points the store at this server's state folder when the MCP tools start. */
export const layer = Layer.effectDiscard(
  Effect.map(ServerConfig.ServerConfig, (config) => configureThreadToolsStore(config.stateDir)),
);
