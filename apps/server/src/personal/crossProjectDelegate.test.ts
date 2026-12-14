import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { placeDelegation } from "./crossProjectDelegate.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const notesProject = ProjectId.make("project:cross-delegate:notes");
const codeProject = ProjectId.make("project:cross-delegate:code");
const parentCheckout = "/work/notes-checkout";

const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("cross-project delegation tests start no provider turns"),
};

const makeLayer = (settings?: Parameters<typeof ServerSettings.layerTest>[0]) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "cross-project-delegate" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      ...(settings === undefined ? {} : { settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerThreads = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings)),
  );
  return Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerThreads).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
};

/** A parent in the notes project, working in its own checkout, with a running run. */
const startParent = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${parentThreadId}:create`),
      threadId: parentThreadId,
      projectId: notesProject,
      title: "Area agent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "notes-branch",
      worktreePath: parentCheckout,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${parentThreadId}:first`),
      threadId: parentThreadId,
      messageId: MessageId.make(`${parentThreadId}:first`),
      text: "Build it in the code repository.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    return (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  });

const delegate = (
  parentThreadId: ThreadId,
  run: Pick<OrchestrationV2Run, "id" | "rootNodeId">,
  options: { readonly projectId?: ProjectId; readonly worktree: boolean },
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* threads.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`${parentThreadId}:delegate`),
      parentThreadId,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      task: "Change the code.",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      ...(options.worktree
        ? {
            workspaceStrategy: {
              type: "worktree" as const,
              baseRef: "main",
              startFromOrigin: false,
            },
          }
        : {}),
      ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

it.effect.each([
  { name: "worktree isolation", worktree: true },
  { name: "no isolation", worktree: false },
])("runs a child in another project and wakes its parent when done ($name)", ({ worktree }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make(`thread:cross-delegate:${worktree ? "wt" : "root"}`);
    const parentRun = yield* startParent(parentThreadId);

    yield* delegate(parentThreadId, parentRun, { projectId: codeProject, worktree });

    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const task = parent.subagents[0]!;
    const child = yield* orchestrator.getThreadProjection(task.childThreadId!);
    // The child lives in the code project, starts from its root (or the worktree T3 prepares
    // there from the child's project), and never inherits the notes checkout.
    expect(child.thread).toMatchObject({
      projectId: codeProject,
      worktreePath: null,
      branch: null,
      lineage: { parentThreadId, relationshipToParent: "subagent" },
    });
    const childRun = child.runs[0]!;
    expect(childRun.workspacePreparation !== undefined).toBe(worktree);
    expect(task).toMatchObject({ threadId: parentThreadId, origin: "app_owned" });

    // The child's completion reaches the parent as for a same-project child.
    const now = yield* DateTime.now;
    yield* eventSink.write({
      commandId: CommandId.make(`command:runtime-reconcile:${parentThreadId}`),
      events: [
        {
          id: EventId.make(`${parentThreadId}:child-completed`),
          type: "run.updated",
          threadId: child.thread.id,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const finished = yield* orchestrator.getThreadProjection(parentThreadId);
    expect([
      finished.subagents[0]?.status,
      finished.subagents[0]?.completionDelivery?.state,
      finished.runs[0]?.delegatedCompletion?.delivery?.taskIds,
    ]).toEqual(["completed", "claimed", [task.id]]);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("leaves a same-project child in its parent's checkout", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:cross-delegate:same");
    const parentRun = yield* startParent(parentThreadId);
    yield* delegate(parentThreadId, parentRun, { worktree: false });
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    const child = yield* orchestrator.getThreadProjection(task.childThreadId!);
    expect(child.thread).toMatchObject({
      projectId: notesProject,
      worktreePath: parentCheckout,
      branch: "notes-branch",
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("checks provider enablement against the child's project", () => {
  const work = ProviderInstanceId.make("codex");
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:cross-delegate:policy");
    const parentRun = yield* startParent(parentThreadId);
    const error = yield* Effect.flip(
      delegate(parentThreadId, parentRun, { projectId: codeProject, worktree: true }),
    );
    expect(error).toBeInstanceOf(
      ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
    );
    expect(error).toMatchObject({ projectId: codeProject, instanceId: work });
    expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(0);
  }).pipe(
    Effect.provide(
      makeLayer({
        providerInstances: { [work]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [codeProject]: { providerInstances: { [work]: { enabled: false } } },
        },
      }),
    ),
  );
});

describe("placeDelegation", () => {
  const caller = {
    thread: {
      id: ThreadId.make("thread:cross-delegate:caller"),
      projectId: notesProject,
      worktreePath: parentCheckout,
      branch: "notes-branch",
      runtimeMode: "approval-required",
    } as unknown as OrchestrationV2AppThread,
    runs: ["the caller's runs"],
  };
  const project = (fields: Partial<Project> & { readonly deletedAt?: string | null }) =>
    ({
      id: codeProject,
      title: "Code",
      workspaceRoot: "/code",
      archivedAt: null,
      deletedAt: null,
      ...fields,
    }) as unknown as Project;
  // A ProjectService with one lookup, passed as an argument (placeDelegation takes the service).
  const projects = (found: Project | undefined) =>
    ({
      getById: () => Effect.succeed(Option.fromNullishOr(found)),
    }) as unknown as ProjectService.ProjectService["Service"];

  it.effect("keeps the caller when no other project is named", () =>
    Effect.gen(function* () {
      expect(yield* placeDelegation(projects(undefined), caller, undefined)).toBe(caller);
      expect(yield* placeDelegation(projects(undefined), caller, notesProject)).toBe(caller);
    }),
  );

  it.effect("places the caller in another project's root, keeping its runs and modes", () =>
    Effect.gen(function* () {
      const placed = yield* placeDelegation(projects(project({})), caller, codeProject);
      expect(placed.runs).toBe(caller.runs);
      expect(placed.thread).toMatchObject({
        id: caller.thread.id,
        projectId: codeProject,
        worktreePath: null,
        branch: null,
        runtimeMode: "approval-required",
      });
    }),
  );

  it.effect.each([
    { name: "unknown", found: undefined, message: "was not found on this machine" },
    {
      name: "deleted",
      found: project({ deletedAt: "2026-12-01T00:00:00.000Z" }),
      message: "was not found on this machine",
    },
    {
      name: "archived",
      found: project({ archivedAt: "2026-12-01T00:00:00.000Z" }),
      message: 'Project "Code" (project:cross-delegate:code) is archived',
    },
  ])("refuses an $name project with a clear error", ({ found, message }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(placeDelegation(projects(found), caller, codeProject));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(message);
    }),
  );
});
