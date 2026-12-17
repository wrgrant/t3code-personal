import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  mcpServerTransportSummary,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

import { listAgentTools } from "../../mcp/resolveAgentTools.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { shellIsRunning } from "../settleWhenDone.ts";
import * as PendingStore from "./pendingStore.ts";
import * as SelfService from "./selfService.ts";
import {
  configureThreadToolsStore,
  defaultToolRows,
  followsDefault,
  type ManagedServer,
  readThreadToolsProfile,
  type RecentToolUse,
  recordProviderConfigServers,
  requestedSwitches,
  serverLabel,
  serversUsedBy,
  withDefaultChanges,
  withKeptOn,
  writeThreadToolsProfile,
} from "./threadTools.ts";

/** The "Default tools…" screen reads and sets per-server defaults here. */
const DEFAULTS_ROUTE = "/api/personal/thread-tools/defaults";
/** How far back "recent turns" reach: the newest turn items of each open thread. */
const RECENT_ITEMS = 400;

const NO_STORE = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

/**
 * Sets one thread's servers: the composer's tools picker, `bin/t3-tools set-tools` and outside
 * jobs call it. A working thread's change waits for its turn end; GET reads what waits.
 */
const THREAD_ROUTE = "/api/personal/thread-tools/thread";

const ThreadBody = Schema.Struct({
  threadId: Schema.String,
  on: Schema.optional(Schema.Array(Schema.String)),
  off: Schema.optional(Schema.Array(Schema.String)),
  set: Schema.optional(Schema.String),
  /** Server ids to on, off, or null for the default: the picker's switches. */
  servers: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Schema.Boolean))),
});

const SaveBody = Schema.Struct({
  defaults: Schema.Record(Schema.String, Schema.Literals(["on", "off"])),
  /** Threads that keep each server switched off here, as their own "on" switch. */
  keepOn: Schema.optional(Schema.Array(Schema.String)),
});

const routes = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    configureThreadToolsStore(config.stateDir);
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settingsService = yield* ServerSettings.ServerSettingsService;

    /** The servers T3's own settings define, which the defaults screen lists as T3's. */
    const managedServers = settingsService.getSettings.pipe(
      Effect.map((settings) =>
        Object.entries(settings.mcpServers).map(([name, server]): ManagedServer => ({
          name,
          summary: mcpServerTransportSummary(server.transport),
          enabled: server.enabled,
        })),
      ),
      Effect.orElseSucceed((): ReadonlyArray<ManagedServer> => []),
    );

    const readShell = (threadId: string) =>
      projections.getThreadShell(ThreadId.make(threadId)).pipe(Effect.orElseSucceed(() => null));

    /** Open, unsettled threads and the tool names their newest turn items called. */
    const recentToolUses = Effect.gen(function* () {
      const threads = (yield* projections.listActiveThreads()).filter(
        (thread) => thread.settledOverride !== "settled",
      );
      return yield* Effect.forEach(threads, (thread) =>
        sql<{ readonly tool: string | null }>`
          SELECT DISTINCT json_extract(payload_json, '$.toolName') AS tool
          FROM (
            SELECT type, payload_json FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${thread.id}
            ORDER BY ordinal DESC
            LIMIT ${RECENT_ITEMS}
          )
          WHERE type = 'dynamic_tool'
        `.pipe(
          Effect.map((rows): RecentToolUse => ({
            threadId: thread.id,
            title: thread.title,
            toolNames: rows.flatMap((row) => (row.tool === null ? [] : [row.tool])),
          })),
        ),
      );
    });

    /** The defaults screen: every server, and per server the open threads it would leave. */
    const describe = Effect.gen(function* () {
      recordProviderConfigServers();
      const profile = readThreadToolsProfile();
      const used = serversUsedBy(profile, yield* recentToolUses);
      const shells = new Map<string, OrchestrationV2ThreadShell | null>();
      const servers = [];
      for (const row of defaultToolRows(profile, yield* managedServers)) {
        const usedBy = [];
        for (const use of used.get(row.id) ?? []) {
          if (!shells.has(use.threadId)) shells.set(use.threadId, yield* readShell(use.threadId));
          const shell = shells.get(use.threadId);
          if (!shell || !followsDefault(shell.toolOverrides, row.id)) continue;
          usedBy.push({ threadId: use.threadId, title: use.title, running: shellIsRunning(shell) });
        }
        servers.push({ ...row, usedBy });
      }
      return { servers };
    });

    /** Gives each listed thread its own "on" switch for the server, unless it is at work. */
    const keepOn = Effect.fnUntraced(function* (
      serverIds: ReadonlyArray<string>,
      threadIds: ReadonlyArray<string>,
    ) {
      const kept: Array<string> = [];
      const skipped: Array<{ threadId: string; reason: string }> = [];
      for (const threadId of threadIds) {
        const shell = yield* readShell(threadId);
        if (shell === null) {
          skipped.push({ threadId, reason: "missing" });
          continue;
        }
        // Changing a working thread's switches would end its turn.
        if (shellIsRunning(shell)) {
          skipped.push({ threadId, reason: "running" });
          continue;
        }
        const missing = serverIds.filter((id) => followsDefault(shell.toolOverrides, id));
        if (missing.length === 0) continue;
        const toolOverrides = missing.reduce(withKeptOn, shell.toolOverrides ?? {});
        const now = yield* Clock.currentTimeMillis;
        const result = yield* engine
          .dispatch({
            type: "thread.tool-overrides.set",
            commandId: CommandId.make(`server:thread-tools-keep-on:${threadId}:${now}`),
            threadId: ThreadId.make(threadId),
            toolOverrides,
          })
          .pipe(Effect.result);
        if (result._tag === "Success") kept.push(threadId);
        else skipped.push({ threadId, reason: "refused" });
      }
      return { kept, skipped };
    });

    const getRoute = HttpRouter.add(
      "GET",
      DEFAULTS_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        return json(yield* describe);
      }),
    );

    const saveRoute = HttpRouter.add(
      "POST",
      DEFAULTS_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        // Only a JSON request passes CORS preflight, so another site cannot post with the cookie.
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!request.headers["content-type"]?.startsWith("application/json")) {
          return json({ error: "json_required" }, 415);
        }
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SaveBody)),
          Effect.option,
        );
        if (body._tag === "None") return json({ error: "bad_request" }, 400);
        const { defaults, keepOn: keepOnThreads = [] } = body.value;
        const profile = withDefaultChanges(readThreadToolsProfile(), defaults);
        if (typeof profile === "string") return json({ error: profile }, 400);
        // Switches first: a thread kept on never reads the new default.
        const offIds = Object.entries(defaults).flatMap(([id, value]) =>
          value === "off" ? [id] : [],
        );
        const outcome = yield* keepOn(offIds, keepOnThreads);
        const saved = yield* Effect.try({
          try: () => writeThreadToolsProfile(profile),
          catch: (cause) => String(cause),
        }).pipe(Effect.option);
        if (saved._tag === "None") return json({ error: "could_not_save", ...outcome }, 500);
        return json({ ...outcome, ...(yield* describe) });
      }),
    );

    const applyDeps = yield* SelfService.makeApplyDeps;

    /** The thread's switches now and what waits for its turn end, for the picker. */
    const threadState = Effect.fnUntraced(function* (threadId: string) {
      const shell = yield* readShell(threadId);
      if (shell === null || shell.deletedAt !== null) return undefined;
      const settings = yield* settingsService.getSettings;
      const list = (overrides: typeof shell.toolOverrides) =>
        listAgentTools({ settings, projectId: shell.projectId, overrides, providers: [] })
          .mcpServers;
      const profile = readThreadToolsProfile();
      return {
        threadId,
        on: list(shell.toolOverrides)
          .filter((row) => row.enabled)
          .map((row) => serverLabel(profile, row.name)),
        toolOverrides: shell.toolOverrides,
        pending: SelfService.pendingServerStates(threadId, shell.toolOverrides, list),
      };
    });

    /**
     * Turns servers on or off by id, name or set: now on an idle thread, at its turn end on a
     * working one, where a message sent meanwhile waits for it.
     */
    const setThreadTools = Effect.fnUntraced(function* (body: typeof ThreadBody.Type) {
      const shell = yield* readShell(body.threadId);
      if (shell === null || shell.deletedAt !== null)
        return json({ error: "thread_not_found" }, 404);
      const settings = yield* settingsService.getSettings;
      const rows = listAgentTools({
        settings,
        projectId: shell.projectId,
        overrides: shell.toolOverrides,
        providers: [],
      }).mcpServers;
      const servers = requestedSwitches(readThreadToolsProfile(), rows, {
        set: body.set,
        servers: Object.fromEntries([
          ...(body.on ?? []).map((name) => [name, true] as const),
          ...(body.off ?? []).map((name) => [name, false] as const),
          ...Object.entries(body.servers ?? {}),
        ]),
      });
      if (typeof servers === "string") return json({ error: servers }, 400);
      PendingStore.addPending(body.threadId, { servers, tools: {} });
      const outcome = yield* SelfService.applyPending(body.threadId, applyDeps);
      // A switch flipped back before the turn ended leaves nothing to wait for.
      const state = yield* threadState(body.threadId);
      const left = PendingStore.getPending(body.threadId);
      if (
        state !== undefined &&
        left !== undefined &&
        Object.keys(left.tools).length === 0 &&
        Object.keys(state.pending).length === 0
      ) {
        PendingStore.clearPending(body.threadId);
      }
      if (outcome === "refused") return json({ error: "refused", ...state }, 409);
      return json(state ?? { error: "thread_not_found" }, state === undefined ? 404 : 200);
    });

    const threadReadRoute = HttpRouter.add(
      "GET",
      THREAD_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const threadId = new URL(request.url, "http://local").searchParams.get("threadId");
        if (threadId === null) return json({ error: "bad_request" }, 400);
        const state = yield* threadState(threadId).pipe(Effect.orElseSucceed(() => undefined));
        return state === undefined ? json({ error: "thread_not_found" }, 404) : json(state);
      }),
    );

    const threadRoute = HttpRouter.add(
      "POST",
      THREAD_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!request.headers["content-type"]?.startsWith("application/json")) {
          return json({ error: "json_required" }, 415);
        }
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ThreadBody)),
          Effect.option,
        );
        if (body._tag === "None") return json({ error: "bad_request" }, 400);
        return yield* setThreadTools(body.value).pipe(
          Effect.catchCause(() => Effect.succeed(json({ error: "unavailable" }, 500))),
        );
      }),
    );

    return Layer.mergeAll(getRoute, saveRoute, threadRoute, threadReadRoute);
  }),
);

/** The defaults screen's and outside jobs' routes, and the self-service follower. */
export const layer = Layer.merge(routes, SelfService.layer).pipe(
  Layer.provide(ProjectionStore.layer),
);
