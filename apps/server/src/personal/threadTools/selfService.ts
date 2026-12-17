import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { listAgentTools } from "../../mcp/resolveAgentTools.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  addToolsNote,
  clearPending,
  getPending,
  markStalled,
  pendingThreadIds,
} from "./pendingStore.ts";
import { applySwitches, readThreadToolsProfile, serverLabel } from "./threadTools.ts";

/**
 * Mid-turn tool changes wait until the turn ends, hold the queue meanwhile, and open the next turn
 * with a short note (or an agent follow-up turn when nothing is queued).
 */

type Row = { readonly name: string; readonly settingsEnabled: boolean; readonly enabled: boolean };

// ── Words ───────────────────────────────────────────────────────────

const list = (labels: ReadonlyArray<string>) => labels.join(", ");

/** What a call changing a working thread's tools returns: its own, or another's. */
export function pendingReply(
  on: ReadonlyArray<string>,
  off: ReadonlyArray<string>,
  ownThread = true,
): string {
  const turn = ownThread ? "your next turn" : "its next turn";
  const parts = [
    ...(on.length > 0 ? [`Turned on for this thread from ${turn}: ${list(on)}.`] : []),
    ...(off.length > 0 ? [`Turned off for this thread from ${turn}: ${list(off)}.`] : []),
  ];
  if (!ownThread) return `${parts.join(" ")} The thread is working; it applies when its turn ends.`;
  const loaded = on.length === 0 ? "the change" : on.length === 1 ? "it loaded" : "them loaded";
  return `${parts.join(" ")} Finish this turn; a follow-up turn starts automatically with ${loaded}.`;
}

/** The follow-up message that starts the next turn once the switches apply. */
export function followUpText(on: ReadonlyArray<string>, off: ReadonlyArray<string>): string {
  return [
    ...(on.length > 0 ? [`Tools now on: ${list(on)}.`] : []),
    ...(off.length > 0 ? [`Tools now off: ${list(off)}.`] : []),
    "Continue where you left off.",
  ].join(" ");
}

/** The quiet row William sees in the thread: `🔧 Gmail turned on by the agent`. */
export function changeRowSummary(on: ReadonlyArray<string>, off: ReadonlyArray<string>): string {
  return [
    ...(on.length > 0 ? [`🔧 ${list(on)} turned on by the agent`] : []),
    ...(off.length > 0 ? [`🔧 ${list(off)} turned off by the agent`] : []),
  ].join("; ");
}

/** The servers whose state differs between two listings, as readable names. */
export function changedLabels(
  before: ReadonlyArray<Row>,
  after: ReadonlyArray<Row>,
): { readonly on: ReadonlyArray<string>; readonly off: ReadonlyArray<string> } {
  const profile = readThreadToolsProfile();
  const was = new Map(before.map((row) => [row.name, row.enabled]));
  const on: Array<string> = [];
  const off: Array<string> = [];
  for (const row of after) {
    const previous = was.get(row.name);
    if (previous === undefined || previous === row.enabled) continue;
    (row.enabled ? on : off).push(serverLabel(profile, row.name));
  }
  return { on, off };
}

// ── Applying at turn end ────────────────────────────────────────────

/** What applying a pending change needs; the layer wires the real services, tests fake them. */
export interface ApplyDeps<E> {
  /** The thread's switches and listing, or undefined when it is gone. */
  readonly read: (threadId: string) => Effect.Effect<
    | {
        readonly overrides: ThreadToolOverrides | undefined;
        /** A turn is running or waiting; queued messages don't count. */
        readonly busy: boolean;
        /** A message waits in the thread's queue, not held for anything else. */
        readonly queued: boolean;
        readonly rows: (overrides: ThreadToolOverrides | undefined) => ReadonlyArray<Row>;
      }
    | undefined,
    E
  >;
  readonly setOverrides: (
    threadId: string,
    overrides: ThreadToolOverrides,
  ) => Effect.Effect<void, E>;
  readonly queueFollowUp: (
    threadId: string,
    text: string,
    notification: OrchestrationV2Notification,
  ) => Effect.Effect<void, E>;
  /** Starts the thread's next queued message, which the pending change held. */
  readonly resumeQueue: (threadId: string) => Effect.Effect<void, E>;
}

/**
 * Applies the thread's pending change once its turn has finished. A queued message then starts
 * the next turn, opened by a note naming the change; with nothing queued, an agent's own change
 * starts a follow-up turn, and anyone else's waits as the note for the next turn. A thread still
 * busy keeps the change for its next turn end. A refused change stops holding the queue.
 */
export const applyPending = Effect.fnUntraced(function* <E>(threadId: string, deps: ApplyDeps<E>) {
  const pending = getPending(threadId);
  if (pending === undefined) return "none" as const;
  const thread = yield* deps.read(threadId);
  if (thread === undefined) {
    clearPending(threadId);
    return "gone" as const;
  }
  if (thread.busy) return "busy" as const;
  const release = thread.queued ? deps.resumeQueue(threadId) : Effect.void;
  const before = thread.rows(thread.overrides);
  const next = applySwitches(thread.overrides, before, pending.servers, pending.tools);
  if (threadToolOverridesEqual(next, thread.overrides)) {
    clearPending(threadId);
    yield* release;
    return "unchanged" as const;
  }
  // A refused change (the session still has background work) stays pending for the next end,
  // without holding the queue.
  const set = yield* Effect.exit(deps.setOverrides(threadId, next));
  if (set._tag === "Failure") {
    markStalled(threadId);
    yield* release;
    yield* Effect.logWarning("Thread tools: change refused; it waits for the next turn end", {
      threadId,
      cause: set.cause,
    });
    return "refused" as const;
  }
  clearPending(threadId);
  const { on, off } = changedLabels(before, thread.rows(next));
  if (on.length === 0 && off.length === 0) {
    yield* release;
    return "applied" as const;
  }
  if (pending.followUp === true && !thread.queued) {
    yield* deps.queueFollowUp(threadId, followUpText(on, off), {
      source: { kind: "system" },
      outcome: "updated",
      summary: changeRowSummary(on, off),
    });
    return "applied" as const;
  }
  addToolsNote(threadId, { on, off });
  yield* release;
  return "applied" as const;
});

/** A thread has a turn running or waiting; queued messages hold no session and don't count. */
export const hasActiveWork = (records: {
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}) =>
  Orchestrator.threadHasUnfinishedWork({
    ...records,
    runs: records.runs.filter((run) => run.status !== "queued"),
  });

/** Why applying a pending change failed; the follower logs it and moves on. */
export class ThreadToolsApplyError extends Schema.TaggedError<ThreadToolsApplyError>()(
  "ThreadToolsApplyError",
  { cause: Schema.Defect() },
) {}

const failed = (cause: unknown) => new ThreadToolsApplyError({ cause });

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

/**
 * The servers whose state the thread's pending change would flip, by id, to their new state.
 * Empty when nothing waits or the change would leave everything as it is.
 */
export function pendingServerStates(
  threadId: string,
  overrides: ThreadToolOverrides | undefined,
  rows: (overrides: ThreadToolOverrides | undefined) => ReadonlyArray<Row>,
): Readonly<Record<string, boolean>> {
  const pending = getPending(threadId);
  if (pending === undefined) return {};
  const before = rows(overrides);
  const after = rows(applySwitches(overrides, before, pending.servers, pending.tools));
  const was = new Map(before.map((row) => [row.name, row.enabled]));
  return Object.fromEntries(
    after.flatMap((row) => (was.get(row.name) === row.enabled ? [] : [[row.name, row.enabled]])),
  );
}

/** The real services `applyPending` needs, shared by the run-end follower and the HTTP route. */
export const makeApplyDeps = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settingsService = yield* ServerSettings.ServerSettingsService;

  const deps: ApplyDeps<ThreadToolsApplyError> = {
    read: Effect.fnUntraced(function* (threadId: string) {
      const shell = yield* projections.getThreadShell(ThreadId.make(threadId));
      if (shell === null || shell.deletedAt !== null) return undefined;
      const records = yield* projections.getThreadRecords(ThreadId.make(threadId), [
        "runs",
        "runtimeRequests",
      ]);
      const settings = yield* settingsService.getSettings;
      return {
        overrides: shell.toolOverrides,
        busy: hasActiveWork(records),
        // A held run (a usage limit, a wake) waits for its own release, not for this change.
        queued: records.runs.some((run) => run.status === "queued" && run.queueHeld !== true),
        rows: (overrides: ThreadToolOverrides | undefined) =>
          listAgentTools({ settings, projectId: shell.projectId, overrides, providers: [] })
            .mcpServers,
      };
    }, Effect.mapError(failed)),
    setOverrides: Effect.fnUntraced(function* (
      threadId: string,
      toolOverrides: ThreadToolOverrides,
    ) {
      const now = yield* Clock.currentTimeMillis;
      yield* engine.dispatch({
        type: "thread.tool-overrides.set",
        commandId: CommandId.make(`server:thread-tools-self:${threadId}:${now}`),
        threadId: ThreadId.make(threadId),
        toolOverrides,
      });
    }, Effect.mapError(failed)),
    queueFollowUp: Effect.fnUntraced(function* (
      threadId: string,
      text: string,
      notification: OrchestrationV2Notification,
    ) {
      const shell = yield* projections.getThreadShell(ThreadId.make(threadId));
      if (shell === null) return;
      const id = `personal-thread-tools:${threadId}:${yield* Clock.currentTimeMillis}`;
      yield* threads.sendToThread({
        projectId: shell.projectId,
        threadId: shell.id,
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        text,
        notification,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      });
    }, Effect.mapError(failed)),
    resumeQueue: Effect.fnUntraced(function* (threadId: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* engine.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`server:thread-tools-resume:${threadId}:${now}`),
        threadId: ThreadId.make(threadId),
      });
    }, Effect.mapError(failed)),
  };
  return deps;
});

/** Follows run ends and applies the pending changes of threads that just went idle. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const deps = yield* makeApplyDeps;

    // A failed apply never leaves the queue held: the change waits for the next turn end.
    const apply = (threadId: string) =>
      applyPending(threadId, deps).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Thread tools: pending change failed", { threadId, cause }).pipe(
            Effect.andThen(Effect.sync(() => markStalled(threadId))),
            Effect.andThen(deps.resumeQueue(threadId).pipe(Effect.ignore)),
          ),
        ),
      );

    // Changes left pending across a restart apply now, to threads that are idle.
    yield* forkParked(Effect.forEach(pendingThreadIds(), apply, { discard: true }));
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "run.updated" &&
        TERMINAL.has(event.payload.status) &&
        getPending(event.payload.threadId) !== undefined
          ? apply(event.payload.threadId)
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Thread tools: event stream failed", { cause }),
        ),
      ),
    );
  }),
);
