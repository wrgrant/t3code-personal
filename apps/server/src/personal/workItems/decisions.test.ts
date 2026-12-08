import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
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
  ThreadId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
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
import { layerNoTaskFolders } from "../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkItemHooks from "./orchestratorHooks.ts";
import { decisionOpenPayload } from "./schemas.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

// The smallest real orchestration runtime: one Codex instance that never opens a session.
const layerPlatformTest = Layer.mergeAll(
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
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
            { ownerThreadId: threadId, requester: "william", title: "Panel finish" },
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
          const shell = yield* orchestrator.getThreadShell(threadId);
          assert.isNotNull(shell);
          assert.equal(shell?.pendingRuntimeRequest?.id, request.id);
          assert.equal(shell?.pendingRuntimeRequest?.blocking, false);
          assert.equal(
            projectThreadAwarenessV2({
              thread: shell!,
              project: { title: "Maple Workshop" },
              environmentId: EnvironmentId.make("maple"),
            })?.phase,
            "waiting_for_input",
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

it("leaves other requests and messages to upstream", () => {
  assert.equal(WorkItemHooks.decisionAnswerText("async-answer:req-1", "Yes"), "Yes");
  assert.equal(WorkItemHooks.decisionAnswerText("message-1", "Yes"), "Yes");
  assert.isFalse(WorkItemHooks.isDecisionRequestId("approval:abc"));
  assert.isTrue(WorkItemHooks.isDecisionRequestId("decision:wi_0123456789ab:4"));
});
