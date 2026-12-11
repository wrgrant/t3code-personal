// oxlint-disable effecttsgo/node-builtin-import -- a small synchronous JSON file beside the profile.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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
  applySwitches,
  personalStateFile,
  readThreadToolsProfile,
  serverLabel,
} from "./threadTools.ts";

/**
 * Self-service tools: an agent turning its own thread's servers on mid-turn. A session's tools are
 * fixed when it opens, and changing them ends the session, so the change waits as pending until
 * the turn ends, then applies, and a queued follow-up starts the next turn with the servers loaded.
 */

export type Switches = Readonly<Record<string, boolean | null>>;

export interface PendingChange {
  readonly servers: Switches;
  readonly tools: Switches;
}

type Row = { readonly name: string; readonly settingsEnabled: boolean; readonly enabled: boolean };

// ── Words ───────────────────────────────────────────────────────────

const list = (labels: ReadonlyArray<string>) => labels.join(", ");

/** What a self-enabling call returns while its turn runs. */
export function pendingReply(on: ReadonlyArray<string>, off: ReadonlyArray<string>): string {
  const parts = [
    ...(on.length > 0 ? [`Turned on for this thread from your next turn: ${list(on)}.`] : []),
    ...(off.length > 0 ? [`Turned off for this thread from your next turn: ${list(off)}.`] : []),
  ];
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

// ── Pending changes, kept in a file so a restart keeps them ─────────

const PENDING_FILE = "thread-tools-pending.json";
let memory: Record<string, PendingChange> = {};

function readPending(): Record<string, PendingChange> {
  const path = personalStateFile(PENDING_FILE);
  if (path === undefined) return memory;
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, PendingChange>;
  } catch {
    return {};
  }
}

function writePending(all: Record<string, PendingChange>): void {
  const path = personalStateFile(PENDING_FILE);
  if (path === undefined) {
    memory = all;
    return;
  }
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`);
  NodeFS.renameSync(temp, path);
}

/** Adds a change to the thread's pending one; later switches win. Returns the merged change. */
export function addPending(threadId: string, change: PendingChange): PendingChange {
  const all = readPending();
  const before = all[threadId];
  const merged = {
    servers: { ...before?.servers, ...change.servers },
    tools: { ...before?.tools, ...change.tools },
  };
  writePending({ ...all, [threadId]: merged });
  return merged;
}

export function getPending(threadId: string): PendingChange | undefined {
  return readPending()[threadId];
}

export function pendingThreadIds(): ReadonlyArray<string> {
  return Object.keys(readPending());
}

export function clearPending(threadId: string): void {
  const all = readPending();
  if (all[threadId] === undefined) return;
  const { [threadId]: _dropped, ...rest } = all;
  writePending(rest);
}

// ── Applying at turn end ────────────────────────────────────────────

/** What applying a pending change needs; the layer wires the real services, tests fake them. */
export interface ApplyDeps<E> {
  /** The thread's switches and listing, or undefined when it is gone. */
  readonly read: (threadId: string) => Effect.Effect<
    | {
        readonly overrides: ThreadToolOverrides | undefined;
        readonly busy: boolean;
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
}

/**
 * Applies the thread's pending change once its work has finished, then queues the follow-up that
 * starts its next turn. A thread still busy keeps the change for its next turn end.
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
  const before = thread.rows(thread.overrides);
  const next = applySwitches(thread.overrides, before, pending.servers, pending.tools);
  if (threadToolOverridesEqual(next, thread.overrides)) {
    clearPending(threadId);
    return "unchanged" as const;
  }
  // A refused change (the session still has background work) stays pending for the next end.
  yield* deps.setOverrides(threadId, next);
  clearPending(threadId);
  const { on, off } = changedLabels(before, thread.rows(next));
  if (on.length === 0 && off.length === 0) return "applied" as const;
  yield* deps.queueFollowUp(threadId, followUpText(on, off), {
    source: { kind: "system" },
    outcome: "updated",
    summary: changeRowSummary(on, off),
  });
  return "applied" as const;
});

/** Why applying a pending change failed; the follower logs it and moves on. */
export class ThreadToolsApplyError extends Schema.TaggedError<ThreadToolsApplyError>()(
  "ThreadToolsApplyError",
  { cause: Schema.Defect() },
) {}

const failed = (cause: unknown) => new ThreadToolsApplyError({ cause });

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** Follows run ends and applies the pending changes of threads that just went idle. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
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
          busy: Orchestrator.threadHasUnfinishedWork(records),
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
    };

    const apply = (threadId: string) =>
      applyPending(threadId, deps).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Thread tools: pending change failed", { threadId, cause }),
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
