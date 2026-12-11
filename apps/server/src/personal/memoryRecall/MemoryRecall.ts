// oxlint-disable effecttsgo/node-builtin-import -- the store's path, beside T3's state.
import * as NodePath from "node:path";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import * as WorkItems from "../workItems/WorkItems.ts";
import {
  EMPTY_RECALL,
  formatRecallBlock,
  isEmptyRecall,
  MATCHES_PER_QUERY,
  MEMORY_FOLDER,
  MAX_ITEMS,
  type Recall,
  type RecalledItem,
  recallQueries,
  selectNotes,
  selectThreads,
  THREAD_DAYS,
} from "./recall.ts";
import { describedTitle } from "./noteTitles.ts";
import { type RecallSettings, RecallStore } from "./RecallStore.ts";
import { makeVaultSearchClient, type VaultSearchClient } from "./vaultSearchClient.ts";

/**
 * First-message recall: when a thread's first message starts its turn, the vault notes and T3
 * threads that stand out for it ride after the user's words, the way the vault's startup search
 * would have found them. Later turns add nothing. Composed into the turn text by
 * `WorkItems.withTurnContext`'s hook (`orchestratorHooks.ts`), so every provider gets it.
 */

/** Recall never holds up a turn by more than this; a slower answer is dropped. */
export const RECALL_BUDGET = "500 millis";
const THREAD_MATCHES_PER_QUERY = 20;
const STORE_FILE = NodePath.join("personal", "memory-recall.sqlite");

export interface RecallRuntime {
  readonly store: RecallStore;
  readonly client: VaultSearchClient;
  /** Whether `messageId` is the thread's first user message. */
  readonly isFirstUserMessage: (threadId: string, messageId: string) => Effect.Effect<boolean>;
  /** Other threads' open work items the message is about. */
  readonly itemsAbout: (
    threadId: string,
    text: string,
  ) => Effect.Effect<ReadonlyArray<RecalledItem>>;
}

let current: RecallRuntime | undefined;

/** The vault-search client the `vault_search` tool uses, once the server layer is up. */
export const currentClient = (): VaultSearchClient | undefined => current?.client;

/** For tests: install a runtime the way the layer does, and get back the uninstall. */
export const install = (runtime: RecallRuntime) => {
  current = runtime;
  return () => {
    if (current === runtime) current = undefined;
  };
};

/** The vault-search lookups for one message, judged by the thresholds. Fails when the daemon does. */
export const searchFor = Effect.fn("MemoryRecall.searchFor")(function* (
  client: VaultSearchClient,
  input: { readonly threadId: string; readonly text: string; readonly settings: RecallSettings },
) {
  const queries = recallQueries(input.text);
  if (queries.length === 0) return EMPTY_RECALL;
  const [vaultRoot, memoryResults, vaultResults, threadResults] = yield* Effect.all(
    [
      client.vaultRoot,
      Effect.forEach(
        queries,
        (query) => client.notes({ query, path: MEMORY_FOLDER, k: MATCHES_PER_QUERY }),
        { concurrency: "unbounded" },
      ),
      Effect.forEach(queries, (query) => client.notes({ query, k: MATCHES_PER_QUERY }), {
        concurrency: "unbounded",
      }),
      Effect.forEach(
        queries,
        (query) => client.threads({ query, k: THREAD_MATCHES_PER_QUERY, days: THREAD_DAYS }),
        { concurrency: "unbounded" },
      ),
    ],
    { concurrency: "unbounded" },
  );
  return {
    notes: selectNotes({
      vaultRoot,
      memoryResults,
      vaultResults,
      threshold: input.settings.threshold,
    }).map((note) => ({ ...note, title: describedTitle(note.path, note.title) })),
    threads: selectThreads({
      resultsPerQuery: threadResults,
      threshold: input.settings.threadThreshold,
      currentThreadId: input.threadId,
    }),
    items: [],
  } satisfies Recall;
});

const recallForTurn = Effect.fn("MemoryRecall.recallForTurn")(function* (
  runtime: RecallRuntime,
  threadId: string,
  message: { readonly id: string; readonly text: string },
) {
  const settings = runtime.store.settings();
  if (!settings.enabled) return EMPTY_RECALL;
  // A retried start of the same turn gets the same recall.
  const earlier = runtime.store.forMessage(threadId, message.id);
  if (earlier !== undefined) return earlier;
  if (!(yield* runtime.isFirstUserMessage(threadId, message.id))) return EMPTY_RECALL;
  const [searched, items] = yield* Effect.all(
    [
      searchFor(runtime.client, { threadId, text: message.text, settings }).pipe(
        Effect.timeout(RECALL_BUDGET),
        Effect.tapError((cause) => Effect.logDebug("memory recall skipped", { cause })),
        Effect.orElseSucceed(() => EMPTY_RECALL),
      ),
      // Local, so it doesn't wait on vault-search; the same budget still caps it.
      runtime.itemsAbout(threadId, message.text).pipe(
        Effect.timeout(RECALL_BUDGET),
        Effect.orElseSucceed((): ReadonlyArray<RecalledItem> => []),
      ),
    ],
    { concurrency: "unbounded" },
  );
  const recall: Recall = { ...searched, items };
  if (!isEmptyRecall(recall)) {
    runtime.store.record(threadId, message.id, recall, yield* Clock.currentTimeMillis);
  }
  return recall;
});

/**
 * `text` with the recall block after it, for a thread's first message; otherwise `text`. Never
 * fails and never waits past the budget on vault-search.
 */
export const withRecall = (
  threadId: string,
  skip: boolean,
  message: { readonly id: string; readonly text: string } | undefined,
  text: string,
): Effect.Effect<string> => {
  const runtime = current;
  if (skip || message === undefined || text === "" || runtime === undefined) {
    return Effect.succeed(text);
  }
  return recallForTurn(runtime, threadId, message).pipe(
    Effect.map((recall) => {
      const block = formatRecallBlock(recall);
      return block === undefined ? text : `${text}\n\n${block}`;
    }),
    Effect.catchCause(() => Effect.succeed(text)),
  );
};

const SETTINGS_ROUTE = "/api/personal/memory-recall";
const THREAD_ROUTE = "/api/personal/memory-recall/thread";

const SettingsBody = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  threshold: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  threadThreshold: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
});

const settingsAnswer = (runtime: RecallRuntime) =>
  runtime.client.vaultRoot.pipe(
    Effect.timeout("1 second"),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.map((daemonUp) =>
      HttpServerResponse.jsonUnsafe({ ...runtime.store.settings(), daemonUp }),
    ),
  );

const routes = (runtime: RecallRuntime) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      SETTINGS_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        return yield* settingsAnswer(runtime);
      }),
    ),
    HttpRouter.add(
      "POST",
      SETTINGS_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SettingsBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        runtime.store.setSettings(
          Object.fromEntries(Object.entries(body.value).filter(([, v]) => v !== undefined)),
        );
        return yield* settingsAnswer(runtime);
      }),
    ),
    HttpRouter.add(
      "GET",
      THREAD_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const threadId = new URL(request.url, "http://local").searchParams.get("threadId");
        if (!threadId) return HttpServerResponse.text("Bad Request", { status: 400 });
        return HttpServerResponse.jsonUnsafe({ recalls: runtime.store.forThread(threadId) });
      }),
    ),
  );

/** Opens the store, installs the runtime for the turn hook, and serves the routes. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* Orchestrator.OrchestratorV2;
    const http = yield* HttpClient.HttpClient;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const runtime: RecallRuntime = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const store = new RecallStore(NodePath.join(config.stateDir, STORE_FILE));
        const built: RecallRuntime = {
          store,
          client: makeVaultSearchClient(http),
          isFirstUserMessage: (threadId, messageId) =>
            sql<{ readonly messageId: string }>`
              SELECT message_id AS "messageId" FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND role = 'user'
              ORDER BY created_at, message_id LIMIT 1
            `.pipe(
              Effect.map((rows) => rows[0]?.messageId === messageId),
              Effect.orElseSucceed(() => false),
            ),
          itemsAbout: (threadId, text) => {
            const items = WorkItems.openItemsAbout(text, threadId, MAX_ITEMS);
            if (items.length === 0) return Effect.succeed([]);
            return sql<{ readonly threadId: string; readonly title: string }>`
              SELECT thread_id AS "threadId", title FROM orchestration_v2_projection_threads
              WHERE thread_id IN ${sql.in(items.map((item) => item.ownerThreadId))}
                AND deleted_at IS NULL
            `.pipe(
              Effect.orElseSucceed(() => []),
              Effect.map((rows) => {
                const titles = new Map(rows.map((row) => [row.threadId, row.title]));
                // An item whose thread is gone has no one to point to.
                return items.flatMap((item) => {
                  const title = titles.get(item.ownerThreadId);
                  if (title === undefined) return [];
                  return [
                    {
                      ref: item.ref,
                      title: item.title,
                      status: item.status,
                      ownerThreadId: item.ownerThreadId,
                      ownerThreadTitle: title,
                      ownerThreadLink: formatThreadLink(
                        { environmentId, threadId: ThreadId.make(item.ownerThreadId) },
                        title,
                      ),
                    },
                  ];
                });
              }),
            );
          },
        };
        install(built);
        return built;
      }),
      (built) =>
        Effect.sync(() => {
          if (current === built) current = undefined;
          built.store.close();
        }),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "thread.deleted"
          ? Effect.sync(() => runtime.store.forgetThread(event.threadId))
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Memory recall event stream failed", { cause }),
        ),
      ),
    );
    return routes(runtime);
  }),
);
