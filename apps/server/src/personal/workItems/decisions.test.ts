import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecoveryService from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { layerNoTaskFolders } from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { resolveAgentAwarenessRelayActiveThreadIds } from "../../relay/AgentAwarenessRelay.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { decisionAnswers } from "@t3tools/shared/personal/decisionCards";
import * as WorkItemHooks from "./orchestratorHooks.ts";
import { attachmentFallback } from "./cardAttachments.ts";
import { formatWakeLine } from "./format.ts";
import * as Rules from "./rules.ts";
import {
  decisionOpenPayload,
  fitDecisionInput,
  WorkItemDecisionInput,
  WorkItemDecisionToolInput,
} from "./schemas.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

// Cards here ask about items already waiting on William; asking on another item files it (below).
const WAITING = "waiting on William" as const;

// The smallest real orchestration runtime: one Codex instance that never opens a session.
const layerPlatformTest = Layer.mergeAll(
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-personal-work-item-decisions-",
});
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are not used by decision tests"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const makeLayerTest = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(database),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProcess.layer),
            Layer.provide(layerServerConfig),
            Layer.provide(layerPlatformTest),
          ),
        ),
      ),
    ),
    Layer.provide(layerServerConfig),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.merge(
        ModelManifest.layerTest,
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (instanceId) =>
            Effect.succeed(
              instanceId === providerInstance.instanceId ? providerInstance : undefined,
            ),
          listInstances: Effect.succeed([providerInstance]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        }),
      ),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          createWorktree: () => Effect.succeed({} as never),
        }),
        layerNoTaskFolders,
      ),
    ),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone })),
    Layer.provide(layerPlatformTest),
  );

it.effect(
  "keeps a work-item decision open through a heartbeat and closes just its item after restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      const itemsPath = path.join(directory, "personal-work-items.sqlite");
      const threadId = ThreadId.make("maple-workshop");
      const runServer = <A, E>(
        run: (
          store: WorkItemStore,
        ) => Effect.Effect<
          A,
          E,
          | Orchestrator.OrchestratorV2
          | EffectWorker.OrchestrationEffectWorkerV2
          | ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService
          | EventSink.EventSinkV2
        >,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const store = new WorkItemStore(itemsPath);
                WorkItems.setStoreForTests(store);
                return store;
              }),
              (store) =>
                Effect.sync(() => {
                  WorkItems.setStoreForTests(undefined);
                  store.close();
                }),
            );
            return yield* run(store).pipe(Effect.provide(makeLayerTest(database)));
          }),
        );
      const heartbeatMessage = (key: string) =>
        ({
          type: "message.dispatch",
          commandId: CommandId.make(`maple-heartbeat:${key}`),
          threadId,
          messageId: MessageId.make(`maple-heartbeat-message:${key}`),
          text: "Workshop heartbeat",
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
        }) as const;
      const decision = yield* runServer((store) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("maple-create"),
            createdBy: "user",
            creationSource: "web",
            threadId,
            projectId: ProjectId.make("maple-project"),
            title: "Workshop planning",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
          });
          const item = store.add(
            {
              ownerThreadId: threadId,
              requester: "william",
              status: WAITING,
              title: "Panel finish",
            },
            1,
          );
          const other = store.add(
            { ownerThreadId: threadId, requester: "william", title: "Label shelves" },
            2,
          );
          const open = {
            type: "extension.dispatch",
            commandId: CommandId.make("maple-ask"),
            threadId,
            payload: decisionOpenPayload({
              item: item.ref,
              question: "Choose a finish for the sample panels.",
              recommendation: "Matte matches the existing trim.",
              options: [
                { label: "Matte", description: "Matches the trim" },
                { label: "Satin", description: "Easier to wipe clean" },
              ],
            }),
          } as const;
          yield* orchestrator.dispatch(open);
          yield* orchestrator.dispatch({ ...open, commandId: CommandId.make("maple-ask-repeat") });
          const pending = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(pending.runtimeRequests, 1);
          const request = pending.runtimeRequests[0]!;
          assert.equal(request.id, `decision:${item.id}:${item.revision}`);
          assert.equal(request.status, "pending");
          // The inbox is silent: the shell that drives the sidebar dot, desktop notifications and
          // the phone relay's push shows no pending request, from its SQL or its projection.
          const shell = yield* orchestrator.getThreadShell(threadId);
          assert.isNotNull(shell);
          assert.isNull(shell?.pendingRuntimeRequest ?? null);
          assert.isNull(ProjectionStore.threadShellFromProjection(pending).pendingRuntimeRequest);
          assert.notEqual(
            projectThreadAwarenessV2({
              thread: shell!,
              project: { title: "Maple Workshop" },
              environmentId: EnvironmentId.make("maple"),
            })?.phase,
            "waiting_for_input",
          );
          // The phone relay publishes nothing for the thread, so no push reaches the phone.
          assert.deepEqual(
            resolveAgentAwarenessRelayActiveThreadIds({
              environmentId: EnvironmentId.make("maple"),
              startedAt: 0,
              projects: [{ id: shell!.projectId, title: "Maple Workshop" }],
              threads: [shell!],
            }),
            [],
          );

          yield* orchestrator.dispatch(heartbeatMessage("before-restart"));
          const heartbeat = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(heartbeat.runs[0]?.status, "starting");
          assert.equal(heartbeat.runtimeRequests[0]?.status, "pending");
          return { requestId: request.id, item, other };
        }),
      );
      const answer = {
        type: "runtime-request.respond",
        commandId: CommandId.make("maple-answer"),
        threadId,
        requestId: decision.requestId,
        answers: { decision: "Matte" },
      } as const;
      yield* runServer(() =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).reconcile(
            "startup",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
            "pending",
          );
          yield* orchestrator.dispatch(heartbeatMessage("after-restart"));
          const accepted = yield* orchestrator.dispatch(answer);
          assert.equal((yield* orchestrator.dispatch(answer)).sequence, accepted.sequence);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(after.runtimeRequests[0]?.status, "resolved");
          const replies = after.messages.filter(
            (message) => message.id === `async-answer:${decision.requestId}`,
          );
          assert.lengthOf(replies, 1);
          const reply = replies[0]!;
          assert.equal(after.runs.find((run) => run.id === reply.runId)?.status, "queued");
          assert.equal(reply.text, "Matte");
          // What the provider reads for this follow-up.
          assert.equal(
            WorkItemHooks.decisionAnswerText(reply.id, reply.text),
            `Work-item decision for ${decision.item.id}, revision ${decision.item.revision}.\n\nMatte`,
          );
          // Leave before running the decision receipt to exercise recovery of the close itself.
        }),
      );
      yield* runServer((store) =>
        Effect.gen(function* () {
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.reconcile("startup");
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          assert.equal(store.get(decision.item.id)?.status, "done");
          assert.equal(store.get(decision.other.id)?.status, "worker on it");
          const after = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
          assert.lengthOf(after.runtimeRequests, 1);
          assert.equal(after.runtimeRequests[0]?.status, "resolved");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** One server over a fresh database and item store, with one thread, for a single-run test. */
const withThread = <A, E>(
  threadId: ThreadId,
  run: (
    store: WorkItemStore,
    itemsPath: string,
  ) => Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | EffectWorker.OrchestrationEffectWorkerV2
    | EventSink.EventSinkV2
    | ThreadManagementService.ThreadManagementService
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const itemsPath = path.join(directory, "personal-work-items.sqlite");
    const store = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const store = new WorkItemStore(itemsPath);
        WorkItems.setStoreForTests(store);
        return store;
      }),
      (store) =>
        Effect.sync(() => {
          WorkItems.setStoreForTests(undefined);
          store.close();
        }),
    );
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    return yield* Effect.gen(function* () {
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make(`${threadId}-project`),
        title: "Decisions",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      return yield* run(store, itemsPath);
    }).pipe(Effect.provide(makeLayerTest(database)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const openCard = (
  threadId: ThreadId,
  item: string,
  key: string,
  question = "Which finish?",
  expiresAt?: string,
  ask?: {
    readonly needs: "input" | "review" | "go" | "do";
    readonly due?: string;
    readonly options?: ReadonlyArray<CardOptionInput>;
  },
) =>
  ({
    type: "extension.dispatch",
    commandId: CommandId.make(`ask-${key}`),
    threadId,
    payload: decisionOpenPayload({
      item,
      ...(ask === undefined ? {} : { needs: ask.needs }),
      ...(ask?.due === undefined ? {} : { due: ask.due }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      question,
      recommendation: "Matte matches the trim.",
      options: ask?.options ?? [
        { label: "Matte", description: "Matches the trim" },
        { label: "Satin", description: "Easier to wipe clean" },
      ],
    }),
  }) as const;

type CardOptionInput = NonNullable<WorkItemDecisionInput["options"]>[number];

/** William's answer as a card sends it: his words, and on a click the option's index. */
const answerCard = (
  threadId: ThreadId,
  requestId: string,
  key: string,
  text = "Matte",
  choice?: number,
) =>
  ({
    type: "runtime-request.respond",
    commandId: CommandId.make(`answer-${key}`),
    threadId,
    requestId: RuntimeRequestId.make(requestId),
    answers: decisionAnswers("decision", text, choice)!,
  }) as const;

const pendingCards = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    return projection.runtimeRequests.filter((request) => request.status === "pending");
  });

it.effect(
  "delivers an answer to an item that changed after its card, flagged, and leaves it open",
  () => {
    const threadId = ThreadId.make("cedar-changed");
    return withThread(threadId, (store) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const item = store.add(
          { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Panel finish" },
          1,
        );
        yield* orchestrator.dispatch(openCard(threadId, item.ref, "changed"));
        const requestId = `decision:${item.id}:${item.revision}`;
        // Another agent changes the item while the card is open.
        const changed = store.update(item.id, { status: "blocked", note: "Supplier is out" }, 2)!;
        assert.equal(changed.revision, item.revision + 1);

        yield* orchestrator.dispatch(answerCard(threadId, requestId, "changed"));
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runtimeRequests.find((r) => r.id === requestId)?.status, "resolved");
        const reply = after.messages.find((message) => message.id === `async-answer:${requestId}`);
        assert.isDefined(reply);
        // No turn is running, so the follow-up starts the next one.
        assert.equal(after.runs.find((run) => run.id === reply!.runId)?.status, "starting");
        assert.equal(
          WorkItemHooks.decisionAnswerText(reply!.id, reply!.text),
          `Work-item decision for ${item.id}, revision ${item.revision}. The item is now at revision ${changed.revision}, status "blocked": it changed after the card was raised, so it was not closed. Set its status yourself.\n\nMatte`,
        );
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const kept = store.get(item.id)!;
        assert.equal(kept.status, "blocked");
        assert.equal(kept.revision, changed.revision);
      }),
    );
  },
);

it.effect("refuses an answer whose item is gone, with a reason, and keeps the card open", () => {
  const threadId = ThreadId.make("cedar-gone");
  return withThread(threadId, (store, itemsPath) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Shelf" },
        1,
      );
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "gone"));
      const requestId = `decision:${item.id}:${item.revision}`;
      const raw = new NodeSqlite.DatabaseSync(itemsPath);
      raw.prepare("DELETE FROM work_items WHERE id = ?").run(item.id);
      raw.close();
      const failure = yield* Effect.flip(
        orchestrator.dispatch(answerCard(threadId, requestId, "gone")),
      );
      assert.include(
        String((failure as { cause?: unknown }).cause),
        `Work item ${item.id} is no longer in this thread`,
      );
      const pending = yield* pendingCards(threadId);
      assert.deepEqual(
        pending.map((request) => request.id),
        [requestId],
      );
    }),
  );
});

it.effect("keeps one open card per item: a new request replaces the old one", () => {
  const threadId = ThreadId.make("cedar-replace");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Finish" },
        1,
      );
      const first = `decision:${item.id}:${item.revision}`;
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "one"));

      // The same revision: the card's question is replaced in place.
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "two", "Which finish, really?"));
      let projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        (yield* pendingCards(threadId)).map((request) => request.id),
        [first],
      );
      const card = projection.turnItems.find(
        (turnItem) => turnItem.type === "user_input_request" && turnItem.requestId === first,
      );
      assert.include(
        card?.type === "user_input_request" ? card.questions[0]?.question : "",
        "Which finish, really?",
      );

      // A newer revision: the old card closes unanswered and the new one opens.
      const changed = store.update(item.id, { note: "New supplier" }, 2)!;
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "three"));
      const second = `decision:${item.id}:${changed.revision}`;
      projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.runtimeRequests.find((r) => r.id === first)?.status, "cancelled");
      assert.deepEqual(
        (yield* pendingCards(threadId)).map((request) => request.id),
        [second],
      );
      assert.isFalse(projection.messages.some((message) => message.id === `async-answer:${first}`));

      // A dismissed card at the item's revision opens again on request.
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("dismiss-second"),
        threadId,
        requestId: RuntimeRequestId.make(second),
      });
      assert.lengthOf(yield* pendingCards(threadId), 0);
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "four"));
      assert.deepEqual(
        (yield* pendingCards(threadId)).map((request) => request.id),
        [second],
      );
    }),
  );
});

it.effect("a card on an item files it as waiting on William, in one call", () => {
  const threadId = ThreadId.make("cedar-ask");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add({ ownerThreadId: threadId, requester: "william", title: "Gate" }, 1);
      assert.equal(item.status, "worker on it");
      const ask = { needs: "go", due: "2026-12-11" } as const;
      yield* orchestrator.dispatch(
        openCard(threadId, item.ref, "ask-one", undefined, undefined, ask),
      );
      const asked = store.get(item.id)!;
      assert.deepEqual([asked.status, asked.needs, asked.due], [WAITING, "go", "2026-12-11"]);
      // The card asks about the item as it now stands, so its answer closes that revision.
      const requestId = `decision:${item.id}:${asked.revision}`;
      assert.deepEqual(
        (yield* pendingCards(threadId)).map((request) => request.id),
        [requestId],
      );
      // Asking again leaves the waiting item alone, so the same card is amended in place.
      yield* orchestrator.dispatch(
        openCard(threadId, item.ref, "ask-two", "Which gate, really?", undefined, ask),
      );
      assert.equal(store.get(item.id)!.revision, asked.revision);
      assert.equal(store.card(requestId)?.question, "Which gate, really?");

      yield* orchestrator.dispatch(answerCard(threadId, requestId, "ask", "Approve"));
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.equal(store.get(item.id)?.status, "done");
    }),
  );
});

// 14:00 on Friday Dec 11 2026, local time, for the revisit parser, which reads local wall time.
// oxlint-disable-next-line effecttsgo/global-date -- the parser reads local wall time
const FRIDAY_2PM = new Date(2026, 11, 11, 14, 0, 0).getTime();
const localAt = (dayOffset: number, hours: number, minutes = 0) =>
  // oxlint-disable-next-line effecttsgo/global-date -- the parser reads local wall time
  new Date(2026, 11, 11 + dayOffset, hours, minutes, 0).getTime();

it("reads the revisit time an answer names, and what each answer does", () => {
  const at = (text: string) => Rules.revisitAtFrom(text, FRIDAY_2PM);
  assert.equal(at("Later, Monday 3pm"), localAt(3, 15));
  assert.equal(at("later tonight"), localAt(0, 19));
  assert.equal(at("remind me tomorrow afternoon"), localAt(1, 13));
  assert.equal(at("Later: in 2 hours"), FRIDAY_2PM + 2 * 3_600_000);
  assert.equal(at("not now, 10am"), localAt(1, 10));
  assert.equal(at("next week"), localAt(3, 9));
  assert.equal(at("this weekend"), localAt(1, 9));
  assert.equal(at("Later 2026-12-20"), localAt(9, 9));
  assert.equal(at("snooze until 2026-12-14T16:00:00Z"), Date.parse("2026-12-14T16:00:00Z"));
  assert.isUndefined(at("Later"));
  // Plain Later comes back at 9:00 the next morning.
  assert.deepEqual(Rules.answerOutcome("Later", "input", FRIDAY_2PM), {
    kind: "later",
    revisitAt: localAt(1, 9),
  });
  const kinds = (needs: "input" | "do", ...answers: string[]) =>
    answers.map((answer) => Rules.answerOutcome(answer, needs, FRIDAY_2PM).kind);
  assert.deepEqual(kinds("do", "Done", "Mark done", "did it", "Cancel", "drop it", "never mind"), [
    "settled",
    "settled",
    "settled",
    "settled",
    "settled",
    "settled",
  ]);
  assert.deepEqual(
    kinds("do", "pause", "tonight", "not done yet", "almost done", "reconnect", "Which drafts?"),
    ["unfinished", "unfinished", "unfinished", "unfinished", "unfinished", "clarify"],
  );
  assert.deepEqual(kinds("input", "pause", "Matte", "More context please", "What's the cost?"), [
    "settled",
    "settled",
    "clarify",
    "clarify",
  ]);
});

/**
 * In a fresh owner thread: raises a card that a project thread's item needs, answers it as the
 * chat card and the Work page do (`runtime-request.respond`), runs the close effect, and returns
 * the item, the owner's follow-up, and the wakes queued for the requester.
 */
const answerOnce = (
  key: string,
  needs: "input" | "review" | "go" | "do",
  words: string,
  card?: { readonly options?: ReadonlyArray<CardOptionInput>; readonly click?: number },
) => {
  const threadId = ThreadId.make(`cedar-${key}`);
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const asked = store.add(
        { ownerThreadId: threadId, requester: "kart-thread", title: `Ask ${key}` },
        1,
      );
      yield* orchestrator.dispatch(
        openCard(threadId, asked.ref, key, "Send the drafts", undefined, {
          needs,
          ...(card?.options === undefined ? {} : { options: card.options }),
        }),
      );
      const requestId = `decision:${asked.id}:${store.get(asked.id)!.revision}`;
      yield* orchestrator.dispatch(answerCard(threadId, requestId, key, words, card?.click));
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      const messages = (yield* orchestrator.getThreadProjection(threadId)).messages;
      const reply = messages.find((message) => message.id === `async-answer:${requestId}`)?.text;
      const deliveries = messages.filter((message) => message.text.includes(words)).length;
      const item = store.get(asked.id)!;
      const requesterWakes = store
        .queuedWakes()
        .filter((wake) => wake.threadId === "kart-thread")
        .map((wake) => formatWakeLine({ item, reason: JSON.parse(wake.reason) }));
      // Asking again after an answer that keeps the item waiting raises a new card.
      if (item.status === WAITING) {
        yield* orchestrator.dispatch(
          openCard(threadId, item.ref, `${key}-again`, "Sent yet?", undefined, { needs }),
        );
      }
      const reasked = store.openCards({ itemId: item.id })[0]?.revision;
      return {
        item,
        reply: reply ?? "",
        requesterWakes,
        reasked,
        card: store.card(requestId),
        deliveries,
      };
    }),
  );
};

describe("answers that keep the item waiting, and answers that settle it", () => {
  it.effect("Later keeps it waiting with the revisit the answer names, or 9:00 tomorrow", () =>
    Effect.gen(function* () {
      // The test clock starts at 0.
      const named = yield* answerOnce("later-named", "input", "Later, in 2 hours");
      assert.deepEqual(
        [named.item.status, named.item.needs, named.item.wakeAt, named.item.answer?.text],
        [WAITING, "input", 2 * 3_600_000, "Later, in 2 hours"],
      );
      assert.equal(named.card?.state, "answered");
      assert.include(named.reply, "stays open and waiting on William");
      assert.include(named.reply, "1970-01-01T02:00:00.000Z");
      assert.equal(named.reasked, named.item.revision);
      // The requester isn't woken: the item never closed.
      assert.deepEqual(named.requesterWakes, []);

      const plain = yield* answerOnce("later-plain", "do", "Later");
      assert.deepEqual([plain.item.status, plain.item.wakeAt], [WAITING, Rules.laterRevisitAt(0)]);
    }),
  );

  it.effect("on a do card, anything but Done keeps it waiting and records the answer", () =>
    Effect.gen(function* () {
      const tonight = yield* answerOnce("tonight", "do", "tonight");
      assert.deepEqual(
        [tonight.item.status, tonight.item.answer?.text, tonight.item.wakeAt],
        [WAITING, "tonight", Rules.revisitAtFrom("tonight", 0)],
      );
      assert.include(tonight.reply, "only Done");
      assert.deepEqual(tonight.requesterWakes, []);

      const pause = yield* answerOnce("pause", "do", "pause");
      assert.deepEqual([pause.item.status, pause.item.wakeAt], [WAITING, null]);
      // The same word on an input card is his decision, and settles it.
      const input = yield* answerOnce("pause-input", "input", "pause");
      assert.equal(input.item.status, "done");
    }),
  );

  it.effect("a question back never completes the item", () =>
    Effect.gen(function* () {
      for (const needs of ["input", "do"] as const) {
        const asked = yield* answerOnce(`clarify-${needs}`, needs, "Which drafts do you mean?");
        assert.deepEqual(
          [asked.item.status, asked.item.answer?.text],
          [WAITING, "Which drafts do you mean?"],
        );
        assert.include(asked.reply, "question back");
        assert.equal(asked.reasked, asked.item.revision);
      }
    }),
  );

  it.effect("Done or a cancellation settles it, with his words on the requester's first wake", () =>
    Effect.gen(function* () {
      for (const [key, words] of [
        ["done", "Done, sent all 7"],
        ["option", "Mark done"],
        ["cancel", "Cancel, the coaches already replied"],
      ] as const) {
        const settled = yield* answerOnce(key, "do", words);
        assert.equal(settled.reply, words);
        assert.deepEqual([settled.item.status, settled.item.answer?.text], ["done", words]);
        assert.lengthOf(settled.requesterWakes, 1);
        assert.include(settled.requesterWakes[0], `William answered "${words}"`);
      }
    }),
  );
});

describe("review and go cards close only on an explicit approval", () => {
  const SHIPWRIGHT =
    "Use Shipwright in place of [Product] everywhere in the draft, then show me the result";

  it.effect(
    "a clear yes or a clicked approve option closes the item, with his words on the wake",
    () =>
      Effect.gen(function* () {
        const finishes = [
          { label: "Matte", description: "Matches the trim", intent: "approve" },
          { label: "Satin", description: "Easier to wipe clean", intent: "approve" },
        ] as const;
        for (const [key, needs, words, card] of [
          ["approve-review", "review", "Approve", undefined],
          ["approve-go", "go", "LGTM 👍", undefined],
          ["approve-ship", "go", "Ship it!", undefined],
          ["approve-option", "review", "Matte", { options: finishes, click: 0 }],
        ] as const) {
          const settled = yield* answerOnce(key, needs, words, card);
          assert.equal(settled.reply, words);
          assert.deepEqual([settled.item.status, settled.item.answer?.text], ["done", words]);
          assert.equal(settled.card?.state, "answered");
          assert.lengthOf(settled.requesterWakes, 1);
        }
      }),
  );

  it.effect("feedback keeps the item waiting and reaches the owner once, word for word", () =>
    Effect.gen(function* () {
      for (const [key, needs, words] of [
        ["shipwright", "review", SHIPWRIGHT],
        ["conditional", "go", "yes but fix the headline"],
        ["lgtm-once", "review", "LGTM once the CTA links to the waitlist"],
        ["fine", "go", "fine"],
        ["ok-i-guess", "review", "ok I guess"],
      ] as const) {
        const held = yield* answerOnce(key, needs, words);
        assert.deepEqual(
          [held.item.status, held.item.needs, held.item.answer?.text, held.item.wakeAt],
          [WAITING, needs, words, null],
        );
        assert.equal(held.card?.state, "answered");
        assert.equal(
          held.reply,
          `${words}\n\n${held.item.ref} stays open and waiting on William: this is feedback, not approval. Act on it, then ask again with t3_request_decision.`,
        );
        // Not closed, so the requester isn't woken; asking again raises a new card.
        assert.deepEqual(held.requesterWakes, []);
        assert.equal(held.reasked, held.item.revision);
        // Delivered once: one message in the owner's thread carries his words.
        assert.equal(held.deliveries, 1);
      }
    }),
  );

  it.effect("declines and cancellations close the item as before; Later and questions wait", () =>
    Effect.gen(function* () {
      for (const [key, words] of [
        ["decline", "No"],
        ["reject", "Reject"],
        ["cancel", "Cancel, the coaches already replied"],
      ] as const) {
        const settled = yield* answerOnce(`go-${key}`, "go", words);
        assert.deepEqual([settled.item.status, settled.reply], ["done", words]);
      }
      const later = yield* answerOnce("review-later", "review", "Later");
      assert.deepEqual([later.item.status, later.item.wakeAt], [WAITING, Rules.laterRevisitAt(0)]);
      const question = yield* answerOnce("review-question", "review", "Which headline?");
      assert.equal(question.item.status, WAITING);
      assert.include(question.reply, "question back");
    }),
  );
});

describe("option intent: a clicked label alone never approves", () => {
  const SCOPES = [
    { label: "Ship both", description: "Look and the shortcut", intent: "approve" },
    { label: "Look alone without the shortcut", description: "Smaller", intent: "approve" },
    { label: "Keep current", description: "Change nothing", intent: "decline" },
    { label: "Tweak the copy", description: "Then ask again", intent: "changes" },
  ] as const;
  const LEGACY = [
    { label: "Tweak the copy", description: "Then ask again" },
    { label: "Keep current", description: "Change nothing" },
    { label: "OK", description: "Fine as it is" },
    { label: "Approve", description: "Ship it" },
  ] as const;
  const FEEDBACK = "stays open and waiting on William: this is feedback, not approval.";

  const expectFeedback = (held: Effect.Success<ReturnType<typeof answerOnce>>, words: string) => {
    assert.deepEqual([held.item.status, held.item.answer?.text], [WAITING, words]);
    assert.equal(
      held.reply,
      `${words}\n\n${held.item.ref} ${FEEDBACK} Act on it, then ask again with t3_request_decision.`,
    );
    assert.deepEqual(held.requesterWakes, []);
    assert.equal(held.deliveries, 1);
  };
  const expectDone = (settled: Effect.Success<ReturnType<typeof answerOnce>>, words: string) => {
    // The owner's follow-up is the option's label, so it learns which scope was chosen.
    assert.equal(settled.reply, words);
    assert.deepEqual([settled.item.status, settled.item.answer?.text], ["done", words]);
    assert.lengthOf(settled.requesterWakes, 1);
    assert.include(settled.requesterWakes[0], `William answered "${words}"`);
  };

  it.effect("a legacy card: Tweak the copy clicked is feedback, kept open, delivered once", () =>
    Effect.gen(function* () {
      expectFeedback(
        yield* answerOnce("legacy-tweak", "review", "Tweak the copy", {
          options: LEGACY,
          click: 0,
        }),
        "Tweak the copy",
      );
      expectFeedback(
        yield* answerOnce("legacy-ok", "go", "OK", { options: LEGACY, click: 2 }),
        "OK",
      );
      // A legacy label that is itself a clear yes or a no still decides.
      expectDone(
        yield* answerOnce("legacy-approve", "go", "Approve", { options: LEGACY, click: 3 }),
        "Approve",
      );
      expectDone(
        yield* answerOnce("legacy-keep", "review", "Keep current", { options: LEGACY, click: 1 }),
        "Keep current",
      );
    }),
  );

  it.effect("the same label with an approve intent approves", () =>
    Effect.gen(function* () {
      const options = [
        { label: "Tweak the copy", description: "Fine as is", intent: "approve" },
      ] as const;
      expectDone(
        yield* answerOnce("intent-tweak", "review", "Tweak the copy", { options, click: 0 }),
        "Tweak the copy",
      );
    }),
  );

  it.effect("clear scope choices with approve intent close on the chosen scope", () =>
    Effect.gen(function* () {
      expectDone(
        yield* answerOnce("scope-both", "go", "Ship both", { options: SCOPES, click: 0 }),
        "Ship both",
      );
      expectDone(
        yield* answerOnce("scope-alone", "go", "Look alone without the shortcut", {
          options: SCOPES,
          click: 1,
        }),
        "Look alone without the shortcut",
      );
    }),
  );

  it.effect("Keep current counts as a decline, and a changes intent is feedback", () =>
    Effect.gen(function* () {
      expectDone(
        yield* answerOnce("scope-keep", "review", "Keep current", { options: SCOPES, click: 2 }),
        "Keep current",
      );
      expectFeedback(
        yield* answerOnce("scope-tweak", "review", "Tweak the copy", { options: SCOPES, click: 3 }),
        "Tweak the copy",
      );
    }),
  );

  it.effect("OK, typed or clicked, is feedback", () =>
    Effect.gen(function* () {
      expectFeedback(yield* answerOnce("typed-ok", "review", "OK", { options: SCOPES }), "OK");
    }),
  );

  it.effect("typed text matching a label is read as typed words, never as the click", () =>
    Effect.gen(function* () {
      // An approving label typed: approves only because the words are a clear yes themselves.
      expectDone(
        yield* answerOnce("typed-both", "go", "Ship both", { options: SCOPES }),
        "Ship both",
      );
      // An ambiguous label typed, though its option approves when clicked: feedback.
      expectFeedback(
        yield* answerOnce("typed-alone", "go", "Look alone without the shortcut", {
          options: SCOPES,
        }),
        "Look alone without the shortcut",
      );
      const approving = [
        { label: "Tweak the copy", description: "Fine as is", intent: "approve" },
      ] as const;
      expectFeedback(
        yield* answerOnce("typed-tweak", "review", "Tweak the copy", { options: approving }),
        "Tweak the copy",
      );
    }),
  );

  it.effect("a legacy card with no intents reads every click as words", () =>
    Effect.gen(function* () {
      // openCard's default options, Matte and Satin, carry no intent.
      expectFeedback(yield* answerOnce("legacy-matte", "go", "Matte", { click: 0 }), "Matte");
      // An index whose option has another label is a stale click: read as words too.
      expectFeedback(
        yield* answerOnce("stale-click", "go", "Look alone without the shortcut", {
          options: SCOPES,
          click: 0,
        }),
        "Look alone without the shortcut",
      );
    }),
  );
});

/**
 * The outbox runs a thread's effects in order, so the second answer's close waits behind the first
 * answer's turn start. This test driver refuses every start, which then retries in backoff; a real
 * provider's start holds the close only while it runs.
 */
it.effect("two answers queued in one thread each close their item", () => {
  const threadId = ThreadId.make("cedar-two-answers");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const first = store.add({ ownerThreadId: threadId, requester: "kart-thread", title: "A" }, 1);
      const second = store.add(
        { ownerThreadId: threadId, requester: "kart-thread", title: "B" },
        1,
      );
      for (const [item, key] of [
        [first, "two-a"],
        [second, "two-b"],
      ] as const) {
        yield* orchestrator.dispatch(
          openCard(threadId, item.ref, key, "Send the drafts", undefined, { needs: "go" }),
        );
      }
      const firstRequest = `decision:${first.id}:${store.get(first.id)!.revision}`;
      const secondRequest = `decision:${second.id}:${store.get(second.id)!.revision}`;
      yield* orchestrator.dispatch(answerCard(threadId, firstRequest, "two-a", "Approve"));
      yield* orchestrator.dispatch(answerCard(threadId, secondRequest, "two-b", "Ship it"));
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      // The first close ran; the second is queued behind the first answer's turn start.
      assert.deepEqual(
        [store.get(first.id)?.status, store.get(second.id)?.status],
        ["done", WAITING],
      );
      // Backoff is 100, 200, 400 then 800 ms; once that start gives up, the second close runs.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        yield* TestClock.adjust("1 second");
        yield* worker.drain();
      }
      assert.deepEqual(
        [store.get(first.id)?.status, store.get(second.id)?.status],
        ["done", "done"],
      );
      assert.deepEqual(
        [store.card(firstRequest)?.state, store.card(secondRequest)?.state],
        ["answered", "answered"],
      );
    }),
  );
});

it.effect("an answer wakes a settled owner thread with a durable follow-up", () => {
  const threadId = ThreadId.make("cedar-settled");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add({ ownerThreadId: threadId, requester: "william", title: "Gate" }, 1);
      yield* orchestrator.dispatch(
        openCard(threadId, item.ref, "settled", "Merge it?", undefined, { needs: "go" }),
      );
      // William settles the owner thread; the card stays open on the Work page.
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-owner"),
        threadId,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
        "settled",
      );
      const requestId = `decision:${item.id}:${store.get(item.id)!.revision}`;
      yield* orchestrator.dispatch(answerCard(threadId, requestId, "settled", "Merge"));
      // The answer and its follow-up commit together, so a reconnect or restart can't lose the wake.
      const after = yield* orchestrator.getThreadProjection(threadId);
      const reply = after.messages.find((message) => message.id === `async-answer:${requestId}`);
      assert.isDefined(reply);
      assert.equal(after.runs.find((run) => run.id === reply!.runId)?.status, "starting");
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.equal(store.get(item.id)?.status, "done");
    }),
  );
});

it.effect("keeps one open card when a request races an item change", () => {
  const threadId = ThreadId.make("cedar-race");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Finish" },
        1,
      );
      yield* Effect.all(
        [
          orchestrator.dispatch(openCard(threadId, item.ref, "race-a")),
          Effect.sync(() => store.update(item.id, { note: "Changed" }, 2)).pipe(
            Effect.andThen(orchestrator.dispatch(openCard(threadId, item.ref, "race-b"))),
          ),
          orchestrator.dispatch(openCard(threadId, item.ref, "race-c")),
        ],
        { concurrency: "unbounded" },
      );
      const pending = yield* pendingCards(threadId);
      assert.deepEqual(
        pending.map((request) => request.id),
        [`decision:${item.id}:${store.get(item.id)!.revision}`],
      );
    }),
  );
});

const decodeToolInput = Schema.decodeUnknownSync(WorkItemDecisionToolInput);
const decodeCardInput = Schema.decodeUnknownSync(WorkItemDecisionInput);

it("fits long card text instead of refusing the card", () => {
  const label =
    "Ship the smaller fix today and schedule the larger rework for next week's release window";
  const input = decodeToolInput({
    item: "W3",
    needs: "input",
    question: "q".repeat(1_200),
    recommendation: "Ship it.",
    options: [
      { label, description: "d".repeat(450) },
      ...Array.from({ length: 7 }, (_, index) => ({
        label: `Option ${index + 2}`,
        description: "Fine",
      })),
    ],
  });
  const fitted = fitDecisionInput(input);
  // The fitted card passes the card's own limits.
  decodeCardInput(fitted);
  assert.lengthOf(fitted.question, 1_000);
  assert.isTrue(fitted.question.endsWith("…"));
  const first = fitted.options![0]!;
  assert.isAtMost(Array.from(first.label).length, 80);
  assert.isTrue(first.label.endsWith("…"));
  assert.isTrue(first.description.startsWith(`${label}: `));
  assert.lengthOf(first.description, 400);
  assert.lengthOf(fitted.options!, 6);
  assert.include(fitted.recommendation, "More options: Option 7; Option 8.");
  // Text within the limits is left alone.
  const short = {
    item: "W3",
    question: "Q?",
    recommendation: "R.",
    options: [{ label: "A", description: "B" }],
  };
  assert.deepEqual(fitDecisionInput(short), short);
});

it("leaves other requests and messages to upstream", () => {
  assert.equal(WorkItemHooks.decisionAnswerText("async-answer:req-1", "Yes"), "Yes");
  assert.equal(WorkItemHooks.decisionAnswerText("message-1", "Yes"), "Yes");
  assert.isFalse(WorkItemHooks.isDecisionRequestId("approval:abc"));
  assert.isTrue(WorkItemHooks.isDecisionRequestId("decision:wi_0123456789ab:4"));
});

/** The quiet rows the thread shows for cards taken down unanswered. */
const quietRows = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    return projection.turnItems.flatMap((item) =>
      item.type === "system_notice" ? [item.message] : [],
    );
  });

it.effect(
  "withdraws a card: no answer, one quiet row, nothing to the agent, item unchanged; a late answer is told why",
  () => {
    const threadId = ThreadId.make("birch-withdraw");
    return withThread(threadId, (store) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const item = store.add(
          {
            ownerThreadId: threadId,
            requester: "william",
            title: "Finish",
            status: WAITING,
          },
          1,
        );
        yield* orchestrator.dispatch(openCard(threadId, item.ref, "withdraw"));
        const requestId = `decision:${item.id}:${item.revision}`;
        assert.lengthOf(store.openCards({ threadId }), 1);

        const result = yield* WorkItems.withdrawCard(
          threadId,
          item.ref,
          "settled in chat",
          CommandId.make("withdraw-1"),
        );
        assert.deepInclude(result, { withdrawn: true });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          projection.runtimeRequests.find((r) => r.id === requestId)?.status,
          "cancelled",
        );
        assert.lengthOf(yield* pendingCards(threadId), 0);
        const shell = yield* orchestrator.getThreadShell(threadId);
        assert.isNull(shell?.pendingRuntimeRequest ?? null);
        assert.notEqual(
          projectThreadAwarenessV2({
            thread: shell!,
            project: { title: "Birch" },
            environmentId: EnvironmentId.make("birch"),
          })?.phase,
          "waiting_for_input",
        );
        assert.deepEqual(yield* quietRows(threadId), ["Withdrawn: settled in chat"]);
        // Nothing goes to the asking agent, and the item keeps its status.
        assert.lengthOf(projection.messages, 0);
        assert.lengthOf(projection.runs, 0);
        assert.equal(store.get(item.id)?.status, "waiting on William");
        const card = store.card(requestId)!;
        assert.equal(card.state, "withdrawn");
        assert.isFalse(card.pendingClose);
        assert.deepEqual(
          card.history.map((event) => event.event),
          ["raised", "withdrawn"],
        );

        // A late click, from a stale window or the phone, is told why and sends nothing.
        const late = yield* Effect.flip(
          orchestrator.dispatch(answerCard(threadId, requestId, "late")),
        );
        assert.include(
          String((late as { cause?: unknown }).cause),
          "This card was withdrawn: settled in chat",
        );
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).messages, 0);

        // Again: nothing open, which is not an error.
        const again = yield* WorkItems.withdrawCard(
          threadId,
          item.ref,
          undefined,
          CommandId.make("withdraw-2"),
        );
        assert.deepEqual(again, { withdrawn: false, message: "No open card for W1." });

        // Asking again at the same revision opens the card again.
        yield* orchestrator.dispatch(openCard(threadId, item.ref, "reask"));
        assert.deepEqual(
          (yield* pendingCards(threadId)).map((request) => request.id),
          [requestId],
        );
        assert.equal(store.card(requestId)?.state, "open");
      }),
    );
  },
);

it.effect("closing an item done or dropped withdraws its card, from any writer", () => {
  const threadId = ThreadId.make("birch-closed");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const done = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Ship" },
        1,
      );
      const dropped = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Pad" },
        2,
      );
      yield* orchestrator.dispatch(openCard(threadId, done.ref, "done"));
      yield* orchestrator.dispatch(openCard(threadId, dropped.ref, "dropped"));
      assert.lengthOf(yield* pendingCards(threadId), 2);

      // The strip and the tools go through WorkItems; the CLI writes the file through the rules.
      yield* WorkItems.updateItem(threadId, done.ref, { status: "done" });
      Rules.updateItem(store, threadId, dropped.ref, { status: "dropped" }, 3);
      assert.lengthOf(store.openCards({ threadId }), 0);
      assert.lengthOf(yield* pendingCards(threadId), 2);
      // The server's wake check takes them down.
      yield* WorkItems.runDueWakes;
      assert.lengthOf(yield* pendingCards(threadId), 0);
      assert.sameMembers(yield* quietRows(threadId), [
        "Withdrawn: item closed (done)",
        "Withdrawn: item closed (dropped)",
      ]);
      assert.lengthOf(store.cardsPendingClose(), 0);
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).messages, 0);
      // A second pass has nothing left to do.
      yield* WorkItems.runDueWakes;
      assert.lengthOf(yield* quietRows(threadId), 2);
    }),
  );
});

it.effect("an expired card withdraws itself and wakes its thread with one quiet row", () => {
  const threadId = ThreadId.make("birch-expired");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Venue" },
        1,
      );
      yield* orchestrator.dispatch(
        openCard(threadId, item.ref, "expiring", "Which venue?", "1970-01-01T00:10:00Z"),
      );
      const requestId = `decision:${item.id}:${item.revision}`;
      assert.equal(store.card(requestId)?.expiresAt, 600_000);
      yield* WorkItems.runDueWakes;
      assert.lengthOf(yield* pendingCards(threadId), 1);

      yield* TestClock.adjust("11 minutes");
      yield* WorkItems.runDueWakes;
      assert.lengthOf(yield* pendingCards(threadId), 0);
      assert.equal(store.card(requestId)?.state, "expired");
      assert.deepEqual(yield* quietRows(threadId), ["Withdrawn: expired"]);
      const wakes = (yield* orchestrator.getThreadProjection(threadId)).messages;
      assert.lengthOf(wakes, 1);
      assert.equal(wakes[0]?.notification?.summary, "Decision expired W1 Venue");
      assert.include(wakes[0]!.text, "Re-ask with t3_request_decision");
      // The item is still open, and a late answer is told the card expired.
      assert.equal(store.get(item.id)?.status, WAITING);
      const late = yield* Effect.flip(
        orchestrator.dispatch(answerCard(threadId, requestId, "expired")),
      );
      assert.include(
        String((late as { cause?: unknown }).cause),
        "This card was withdrawn: expired",
      );
    }),
  );
});

it.effect("records each card's lifecycle: amended, superseded, answered", () => {
  const threadId = ThreadId.make("birch-lifecycle");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Trim" },
        1,
      );
      const first = `decision:${item.id}:${item.revision}`;
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "life-1"));
      const raised = (yield* pendingCards(threadId))[0]!;
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "life-2", "Which trim, really?"));
      // Amended in place: the same request, untouched, so the phone isn't notified again.
      assert.deepEqual((yield* pendingCards(threadId))[0], raised);
      assert.equal(store.card(first)?.question, "Which trim, really?");

      const changed = store.update(item.id, { note: "New supplier" }, 2)!;
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "life-3"));
      const second = `decision:${item.id}:${changed.revision}`;
      assert.equal(store.card(first)?.state, "superseded");
      assert.deepEqual(yield* quietRows(threadId), ["Replaced by a newer card"]);
      const late = yield* Effect.flip(
        orchestrator.dispatch(answerCard(threadId, first, "life-late")),
      );
      assert.include(
        String((late as { cause?: unknown }).cause),
        "This card was withdrawn: a newer card replaced it",
      );

      // A normal answer closes the card and its item as before, with no quiet row.
      yield* orchestrator.dispatch(answerCard(threadId, second, "life-answer"));
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.equal(store.get(item.id)?.status, "done");
      assert.equal(store.card(second)?.state, "answered");
      assert.deepEqual(yield* quietRows(threadId), ["Replaced by a newer card"]);
      assert.deepEqual(
        store.card(first)!.history.map((event) => event.event),
        ["raised", "amended", "superseded", "late answer"],
      );
      assert.deepEqual(
        store.card(second)!.history.map((event) => event.event),
        ["raised", "answered"],
      );
      const reply = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
        (message) => message.id === `async-answer:${second}`,
      );
      assert.equal(reply?.text, "Matte");
    }),
  );
});

// W80: EPSA W25 went from "look only" to "look plus a shortcut button" while its card was up.
it.effect("refreshes a card quietly, and a material change needs a new answer", () => {
  const threadId = ThreadId.make("epsa-w25-refresh");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Coach rankings" },
        1,
      );
      const lookOnly = [
        { label: "Look only", description: "Read-only rankings page", intent: "approve" as const },
        { label: "Keep current", description: "No change", intent: "decline" as const },
      ];
      const ask = (key: string, extra: Partial<WorkItemDecisionInput>, options = lookOnly) =>
        ({
          type: "extension.dispatch",
          commandId: CommandId.make(`w25-${key}`),
          threadId,
          payload: decisionOpenPayload({
            item: item.ref,
            needs: "go",
            question: "Ship the coach rankings page?",
            recommendation: "Ship it.",
            options,
            ...extra,
          }),
        }) as const;
      yield* orchestrator.dispatch(ask("1", {}));
      // Asking filed its kind of ask on the item, a new revision.
      const asked = store.get(item.id)!;
      const first = `decision:${item.id}:${asked.revision}`;
      const raised = (yield* pendingCards(threadId))[0]!;

      // A quiet refresh, same options: amended in place, the same request, nothing notifies.
      yield* orchestrator.dispatch(
        ask("2", {
          question: "Ship the coach rankings page today?",
          expectedRevision: asked.revision,
        }),
      );
      assert.deepEqual((yield* pendingCards(threadId))[0], raised);

      // New options with no `changed` are refused: a click must never approve what it didn't show.
      const withShortcut = [
        lookOnly[0]!,
        { label: "Look + shortcut", description: "Page and button", intent: "approve" as const },
        lookOnly[1]!,
      ];
      const silent = yield* Effect.flip(orchestrator.dispatch(ask("3", {}, withShortcut)));
      assert.include(String((silent as { cause?: unknown }).cause), "Pass `changed`");
      // A refresh of an item someone changed since it was read is refused.
      const stale = yield* Effect.flip(
        orchestrator.dispatch(
          ask(
            "4",
            { changed: "adds the shortcut", expectedRevision: asked.revision + 1 },
            withShortcut,
          ),
        ),
      );
      assert.include(String((stale as { cause?: unknown }).cause), "changed since you read it");
      assert.equal(store.get(item.id)?.revision, asked.revision);

      yield* orchestrator.dispatch(
        ask(
          "5",
          { changed: "adds the shortcut button", expectedRevision: asked.revision },
          withShortcut,
        ),
      );
      const revised = store.get(item.id)!;
      const second = `decision:${item.id}:${revised.revision}`;
      // Exactly one current card, its question saying what changed, history kept on the old one.
      assert.deepEqual(
        store.openCards({ itemId: item.id }).map((card) => card.requestId),
        [second],
      );
      assert.match(store.card(second)!.question, /^What changed: adds the shortcut button/u);
      assert.equal(store.card(first)?.state, "superseded");
      assert.equal(store.card(first)?.reason, "replaced: adds the shortcut button");
      const pending = yield* pendingCards(threadId);
      assert.deepEqual(
        pending.map((request) => request.id),
        [second],
      );
      // Still no push: cards stay out of the shell that drives notifications.
      assert.isNull((yield* orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest ?? null);

      // William clicks "Look only" on the old card from a stale window: it reaches the agent once,
      // for that ask only, and approves nothing.
      const late = yield* Effect.flip(
        orchestrator.dispatch(answerCard(threadId, first, "w25-late", "Look only", 0)),
      );
      assert.include(
        String((late as { cause?: unknown }).cause),
        "approves nothing on the new card",
      );
      const again = yield* Effect.flip(
        orchestrator.dispatch(answerCard(threadId, first, "w25-late-2", "Look only", 0)),
      );
      assert.include(String((again as { cause?: unknown }).cause), "already sent");
      const lateWakes = store
        .queuedWakes()
        .filter((wake) => JSON.parse(wake.reason).kind === "late_answer");
      assert.lengthOf(lateWakes, 1);
      assert.equal(store.get(item.id)?.status, WAITING);
      assert.equal(store.card(second)?.state, "open");
      yield* WorkItems.runDueWakes;
      const told = (yield* orchestrator.getThreadProjection(threadId)).messages;
      const lateRow = told.find((message) => message.text.includes("Late answer W1"));
      assert.isDefined(lateRow);
      assert.include(lateRow!.text, `revision ${asked.revision}`);
      assert.include(lateRow!.text, '"Look only"');
      assert.include(lateRow!.text, "approves nothing on the current card");
      // Only an answer to the new card settles it: it goes back as his approval of the new
      // scope, unflagged, and the card closes as answered (the close runs once the wake's run ends).
      yield* orchestrator.dispatch(
        answerCard(threadId, second, "w25-answer", "Look + shortcut", 1),
      );
      assert.equal(store.card(second)?.state, "answered");
      const answered = (yield* orchestrator.getThreadProjection(threadId)).messages.map(
        (message) => message.text,
      );
      assert.include(answered, "Look + shortcut");
    }),
  );
});

it.effect("carries a card's attachment in its record and, as markdown, in its question", () => {
  const threadId = ThreadId.make("larch-attachment");
  return withThread(threadId, (store) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const item = store.add(
        { ownerThreadId: threadId, requester: "william", status: WAITING, title: "Post" },
        1,
      );
      const requestId = `decision:${item.id}:${item.revision}`;
      const attachment = {
        title: "Draft",
        text: "Exact words,\n  kept as written.",
        open: [{ target: "https://example.com/dns", label: "DNS records" }],
      };
      const ask = openCard(threadId, item.ref, "attach");
      yield* orchestrator.dispatch({
        ...ask,
        payload: decisionOpenPayload({
          item: item.ref,
          question: "Post this?",
          recommendation: "Yes.",
          attachment,
        }),
      });
      const question = () =>
        orchestrator.getThreadProjection(threadId).pipe(
          Effect.map((projection) => {
            const card = projection.turnItems.find(
              (turnItem) => turnItem.id === `turn-item:${requestId}`,
            );
            return card?.type === "user_input_request" ? card.questions[0]?.question : undefined;
          }),
        );
      assert.equal(yield* question(), `Post this?\n\nYes.${attachmentFallback(attachment)}`);
      assert.deepEqual(store.card(requestId)?.attachment, attachment);

      // Amending the card replaces it whole: without an attachment, it has none.
      yield* orchestrator.dispatch(openCard(threadId, item.ref, "attach-2", "Post this now?"));
      assert.equal(yield* question(), "Post this now?\n\nMatte matches the trim.");
      assert.isUndefined(store.card(requestId)?.attachment);
    }),
  );
});

describe("t3_record_answer: an answer William gave in chat, recorded on the card", () => {
  const ownerId = ThreadId.make("alder-owner");
  const chatId = ThreadId.make("alder-chat");
  const chatLink = "[Chief of staff](t3-thread://v2/alder/alder-chat)";

  /** The chat thread William answers in, beside the owner thread. */
  const openChat = Effect.gen(function* () {
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.create",
      commandId: CommandId.make("alder-chat-create"),
      createdBy: "user",
      creationSource: "web",
      threadId: chatId,
      projectId: ProjectId.make(`${ownerId}-project`),
      title: "Chief of staff",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
  });

  /** An item in the owner thread with its card raised at the clock's now. */
  const raise = (store: WorkItemStore) =>
    Effect.gen(function* () {
      const item = store.add({ ownerThreadId: ownerId, requester: "william", title: "Trim" }, 1);
      yield* (yield* Orchestrator.OrchestratorV2).dispatch(openCard(ownerId, item.ref, "alder"));
      return { item, requestId: `decision:${item.id}:${store.get(item.id)!.revision}` };
    });

  const setUp = (store: WorkItemStore) => Effect.andThen(openChat, raise(store));

  const say = (
    key: string,
    text: string,
    from: { createdBy: "user" | "agent"; creationSource: "web" | "mcp" } = {
      createdBy: "user",
      creationSource: "web",
    },
  ) =>
    Effect.gen(function* () {
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`alder-say-${key}`),
        threadId: chatId,
        messageId: MessageId.make(`alder-message-${key}`),
        text,
        attachments: [],
        ...from,
        dispatchMode: { type: "queue_after_active" },
      });
      return `alder-message-${key}`;
    });

  const record = (item: string, messageId: string | undefined, answer = "Satin") =>
    WorkItems.recordChatAnswer({
      callerThreadId: chatId,
      threadLink: chatLink,
      item,
      answer,
      messageId,
      commandId: CommandId.make(`alder-record-${messageId ?? "latest"}`),
    });

  const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flip(effect).pipe(Effect.map((error) => (error as { message?: string }).message ?? ""));

  it.effect(
    "closes the card through the click's path, marked as from chat, and wakes the owner",
    () =>
      withThread(ownerId, (store) =>
        Effect.gen(function* () {
          const { item, requestId } = yield* setUp(store);
          yield* TestClock.adjust("1 minute");
          const messageId = yield* say("answer", "Go with satin, it wipes clean.");

          const result = yield* record(item.id, messageId);
          const source = `From William in chat, via ${chatLink} (message ${messageId}): "Go with satin, it wipes clean."`;
          assert.equal(result.source, source);

          const card = store.card(requestId)!;
          assert.equal(card.state, "answered");
          assert.deepEqual(card.history.at(-1), {
            at: card.closedAt!,
            event: "answered",
            reason: source,
          });
          const owner = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(ownerId);
          assert.equal(owner.runtimeRequests.find((r) => r.id === requestId)?.status, "resolved");
          const reply = owner.messages.find(
            (message) => message.id === `async-answer:${requestId}`,
          );
          assert.equal(reply?.text, `Satin\n\n${source}`);
          // The owner wakes: the answer starts its next turn, as a click's does.
          assert.equal(owner.runs.find((run) => run.id === reply!.runId)?.status, "starting");
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          assert.equal(store.get(item.id)?.status, "done");
        }),
      ),
  );

  it.effect("on a review card, his feedback in chat keeps the item waiting", () =>
    withThread(ownerId, (store) =>
      Effect.gen(function* () {
        yield* openChat;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const item = store.add({ ownerThreadId: ownerId, requester: "william", title: "Copy" }, 1);
        yield* orchestrator.dispatch(
          openCard(ownerId, item.ref, "alder-review", "Review the draft", undefined, {
            needs: "review",
          }),
        );
        const requestId = `decision:${item.id}:${store.get(item.id)!.revision}`;
        yield* TestClock.adjust("1 minute");
        const words =
          "Use Shipwright in place of [Product] everywhere in the draft, then show me the result";
        const messageId = yield* say("feedback", words);
        yield* record(item.id, messageId, words);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const held = store.get(item.id)!;
        assert.deepEqual([held.status, held.answer?.text], [WAITING, words]);
        const reply = (yield* orchestrator.getThreadProjection(ownerId)).messages.find(
          (message) => message.id === `async-answer:${requestId}`,
        )?.text;
        assert.include(reply, "this is feedback, not approval");
        assert.isTrue(reply!.startsWith(`${words}\n\nFrom William in chat`));
      }),
    ),
  );

  it.effect("on a review card, his clear yes in chat closes the item", () =>
    withThread(ownerId, (store) =>
      Effect.gen(function* () {
        yield* openChat;
        const item = store.add({ ownerThreadId: ownerId, requester: "william", title: "Copy" }, 1);
        yield* (yield* Orchestrator.OrchestratorV2).dispatch(
          openCard(ownerId, item.ref, "alder-yes", "Review the draft", undefined, {
            needs: "review",
          }),
        );
        yield* TestClock.adjust("1 minute");
        yield* record(item.id, yield* say("approve", "LGTM!"), "LGTM!");
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual(
          [store.get(item.id)?.status, store.get(item.id)?.answer?.text],
          ["done", "LGTM!"],
        );
      }),
    ),
  );

  it.effect("with no message named, uses William's latest typed message, not an agent's", () =>
    withThread(ownerId, (store) =>
      Effect.gen(function* () {
        const { item, requestId } = yield* setUp(store);
        yield* TestClock.adjust("1 minute");
        const his = yield* say("his", "Satin.");
        yield* say("agent", "Noted, recording it.", { createdBy: "agent", creationSource: "mcp" });
        const result = yield* record(item.id, undefined);
        assert.equal(result.messageId, his);
        assert.equal(store.card(requestId)?.state, "answered");
      }),
    ),
  );

  it.effect("refuses an agent's message, a missing one, and one older than the card", () =>
    withThread(ownerId, (store) =>
      Effect.gen(function* () {
        yield* openChat;
        const early = yield* say("early", "Satin, I think.");
        yield* TestClock.adjust("1 minute");
        const { item, requestId } = yield* raise(store);
        yield* TestClock.adjust("1 minute");
        const agent = yield* say("agent", "Satin.", { createdBy: "agent", creationSource: "mcp" });

        assert.include(yield* refusal(record(item.id, agent)), "wasn't typed by William");
        assert.include(
          yield* refusal(record(item.id, "alder-nowhere")),
          "No message alder-nowhere",
        );
        assert.include(yield* refusal(record(item.id, early)), "older than the card");
        // With no message of his since the card asked, the latest one is too old as well.
        assert.include(yield* refusal(record(item.id, undefined)), "older than the card");
        // Nothing was recorded: the card is still open for him.
        assert.equal(store.card(requestId)?.state, "open");
        assert.lengthOf(yield* pendingCards(ownerId), 1);
      }),
    ),
  );

  // One owner thread per answer: the test provider never starts the follow-up turn an answer queues.
  const recordOnDo = (key: string, words: string) =>
    withThread(ownerId, (store) =>
      Effect.gen(function* () {
        yield* openChat;
        const item = store.add(
          { ownerThreadId: ownerId, requester: "kart-thread", title: "Send drafts" },
          1,
        );
        yield* (yield* Orchestrator.OrchestratorV2).dispatch(
          openCard(ownerId, item.ref, `alder-do-${key}`, "Send the drafts", undefined, {
            needs: "do",
          }),
        );
        const requestId = `decision:${item.id}:${store.get(item.id)!.revision}`;
        yield* TestClock.adjust("1 minute");
        const messageId = yield* say(`do-${key}`, words);
        yield* record(item.id, messageId, words);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const after = store.get(item.id)!;
        return {
          after,
          card: store.card(requestId)!,
          requesterWakes: store
            .queuedWakes()
            .filter((queued) => queued.threadId === "kart-thread")
            .map((queued) => formatWakeLine({ item: after, reason: JSON.parse(queued.reason) })),
        };
      }),
    );

  it.effect(
    "Later, a question back and an unfinished do step keep the item waiting; Done settles it",
    () =>
      Effect.gen(function* () {
        for (const [key, words] of [
          ["later", "Later, in 3 hours"],
          ["clarify", "Which drafts?"],
          ["pause", "pause"],
        ] as const) {
          const { after, card, requesterWakes } = yield* recordOnDo(key, words);
          assert.deepEqual([key, after.status, after.answer?.text], [key, WAITING, words]);
          assert.equal(card.state, "answered");
          assert.deepEqual(requesterWakes, []);
          // The clock moved one minute before he answered.
          if (key === "later") assert.equal(after.wakeAt, 60_000 + 3 * 3_600_000);
        }
        const { after, requesterWakes } = yield* recordOnDo("done", "Done");
        assert.deepEqual([after.status, after.answer?.text], ["done", "Done"]);
        // His words reach the requester on its first wake.
        assert.lengthOf(requesterWakes, 1);
        assert.include(requesterWakes[0], 'William answered "Done"');
      }),
  );

  it.effect("refuses a card already answered, and an item with no card", () =>
    withThread(ownerId, (store) =>
      Effect.gen(function* () {
        const { item, requestId } = yield* setUp(store);
        yield* TestClock.adjust("1 minute");
        const messageId = yield* say("late", "Satin.");
        // He answered on the card first.
        yield* (yield* Orchestrator.OrchestratorV2).dispatch(
          answerCard(ownerId, requestId, "alder-click", "Matte"),
        );
        assert.include(yield* refusal(record(item.id, messageId)), "already answered");
        const bare = store.add({ ownerThreadId: ownerId, requester: "william", title: "Bare" }, 2);
        assert.include(yield* refusal(record(bare.id, messageId)), "has no open card");
        const owner = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(ownerId);
        assert.equal(
          owner.messages.find((message) => message.id === `async-answer:${requestId}`)?.text,
          "Matte",
        );
      }),
    ),
  );
});
