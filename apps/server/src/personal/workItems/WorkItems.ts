// @effect-diagnostics nodeBuiltinImport:off -- a fire-and-forget hook command with a hard timeout.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { CommandId, MessageId, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import { formatTurnBlock, formatWake, type WakeReason } from "./format.ts";
import * as Rules from "./rules.ts";
import {
  type WorkItem,
  type WorkItemLinks,
  type WorkItemPatch,
  type WorkItemStatus,
  WorkItemStore,
} from "./WorkItemStore.ts";

/**
 * One server owns one state dir, so the store is a process-wide singleton that `layer` opens at
 * startup. Until then (and in upstream tests that never start it) every entry point is a no-op.
 */
let current: WorkItemStore | undefined;

export const setStoreForTests = (store: WorkItemStore | undefined): void => {
  current = store;
};

const requireStore = Effect.suspend(() =>
  current === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Work items are not available on this server.",
        }),
      )
    : Effect.succeed(current),
);

const orFail = <A>(result: Rules.RuleResult<A>) =>
  result.ok
    ? Effect.succeed(result.value)
    : Effect.fail(new OrchestratorMcpFailure({ code: result.code, message: result.message }));

/**
 * Sends `item` to `threadId` as a queued message, the way a bound scheduled task does. False when
 * the thread is gone.
 */
const wakeThread = Effect.fn("WorkItems.wakeThread")(function* (
  threadId: string,
  item: WorkItem,
  reason: WakeReason,
  key: string,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
  if (shell === null || shell.deletedAt !== null) return false;
  yield* threads.sendToThread({
    projectId: shell.projectId,
    // The same key replays as the same command, so a retried wake is sent once.
    commandId: CommandId.make(`personal-work-item:${key}`),
    messageId: MessageId.make(`personal-work-item-message:${key}`),
    threadId: shell.id,
    text: formatWake(item, reason),
    attachments: [],
    mode: "queue",
    createdBy: "agent",
    creationSource: "server",
  });
  return true;
});

const threadExists = Effect.fn("WorkItems.threadExists")(function* (threadId: string) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads
    .getThreadShell(ThreadId.make(threadId))
    .pipe(Effect.orElseSucceed(() => null));
  return shell !== null && shell.deletedAt === null;
});

const parseReason = (raw: string): WakeReason | undefined => {
  try {
    const reason = JSON.parse(raw) as WakeReason;
    return typeof reason === "object" && reason !== null && "kind" in reason ? reason : undefined;
  } catch {
    return undefined;
  }
};

/** A queued wake that keeps failing is dropped after this long, so a bad row cannot spin. */
const QUEUED_WAKE_GIVE_UP_MS = 10 * 60_000;

/**
 * Sends every queued wake: those this server queued, and those the CLI wrote into the file. A
 * wake leaves the queue once sent, once its thread or item is gone, or once it is too old.
 */
const sendQueuedWakes = Effect.fn("WorkItems.sendQueuedWakes")(function* (store: WorkItemStore) {
  for (const wake of store.queuedWakes()) {
    const item = store.get(wake.itemId);
    const reason = parseReason(wake.reason);
    if (item === undefined || reason === undefined) {
      store.deleteQueuedWake(wake.key);
      continue;
    }
    const sent = yield* Effect.result(wakeThread(wake.threadId, item, reason, wake.key));
    const now = yield* Clock.currentTimeMillis;
    if (sent._tag === "Success" || now - wake.createdAt > QUEUED_WAKE_GIVE_UP_MS) {
      store.deleteQueuedWake(wake.key);
    }
    if (sent._tag === "Failure") {
      yield* Effect.logWarning("Work item wake failed", { key: wake.key, cause: sent.failure });
    }
  }
});

export interface AddInput {
  readonly title: string;
  readonly ownerThreadId?: string | undefined;
  readonly status?: WorkItemStatus | undefined;
  readonly links?: WorkItemLinks | undefined;
  readonly note?: string | undefined;
  readonly wakeAt?: number | undefined;
}

/**
 * Adds an item for `callerThreadId`, or assigns it to another thread and wakes that thread with
 * it. An item a thread keeps for itself is William's request.
 */
export const addItem = Effect.fn("WorkItems.addItem")(function* (
  callerThreadId: string,
  input: AddInput,
) {
  const store = yield* requireStore;
  const ownerThreadId = input.ownerThreadId ?? callerThreadId;
  const assigned = ownerThreadId !== callerThreadId;
  if (assigned && !(yield* threadExists(ownerThreadId))) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `No thread ${ownerThreadId} to assign this to.`,
    });
  }
  const item = yield* orFail(
    Rules.addItem(
      store,
      {
        ...input,
        ownerThreadId,
        requester: assigned ? callerThreadId : "william",
        wakeOwner: assigned,
      },
      yield* Clock.currentTimeMillis,
    ),
  );
  yield* sendQueuedWakes(store);
  return item;
});

/** Updates an item by id, or by ref within `ownerThreadId`, and sends any wake it queued. */
export const updateItem = Effect.fn("WorkItems.updateItem")(function* (
  ownerThreadId: string | undefined,
  idOrRef: string,
  patch: WorkItemPatch,
) {
  const store = yield* requireStore;
  const item = yield* orFail(
    Rules.updateItem(store, ownerThreadId, idOrRef, patch, yield* Clock.currentTimeMillis),
  );
  yield* sendQueuedWakes(store);
  return item;
});

export const listItems = (ownerThreadId: string, includeClosed: boolean) =>
  Effect.map(requireStore, (store) => store.list(ownerThreadId, { includeClosed }));

const DUE_REASON = JSON.stringify({ kind: "due" } satisfies WakeReason);

/**
 * Wakes every owner whose item is due, and sends wakes queued by the CLI. Both live in the file,
 * so they survive restarts.
 */
export const runDueWakes = Effect.gen(function* () {
  const store = current;
  if (store === undefined) return;
  const now = yield* Clock.currentTimeMillis;
  for (const item of store.dueWakes(now)) {
    const wakeAt = item.wakeAt ?? 0;
    // Queued under a key per wake time, so the send is once-only even across a restart.
    store.enqueueWake(
      {
        key: `${item.id}:wake:${wakeAt}`,
        threadId: item.ownerThreadId,
        itemId: item.id,
        reason: DUE_REASON,
      },
      now,
    );
    store.clearWake(item.id, wakeAt);
  }
  yield* sendQueuedWakes(store);
});

const TURN_CONTEXT_TIMEOUT_MS = 2_000;

/** stdout of `T3_PERSONAL_TURN_CONTEXT_CMD <threadId>`, or "" when unset, slow or failing. */
export const runTurnContextCommand = (threadId: string): Effect.Effect<string> => {
  const command = process.env.T3_PERSONAL_TURN_CONTEXT_CMD?.trim();
  if (!command) return Effect.succeed("");
  return Effect.callback<string>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      [threadId],
      { timeout: TURN_CONTEXT_TIMEOUT_MS, maxBuffer: 64 * 1024, shell: false },
      (error, stdout) => resume(Effect.succeed(error ? "" : String(stdout))),
    );
    return Effect.sync(() => void child.kill());
  });
};

/**
 * The state-of-play block appended to a turn's text, after the user's words, as output
 * instructions are. Commands and empty resumes go out untouched.
 */
export const withTurnContext = (threadId: string, skip: boolean, text: string) =>
  turnContext(threadId, skip, text).pipe(Effect.catchCause(() => Effect.succeed(text)));

const turnContext = Effect.fn("WorkItems.withTurnContext")(function* (
  threadId: string,
  skip: boolean,
  text: string,
) {
  const store = current;
  if (skip || text === "" || store === undefined) return text;
  const extra = yield* runTurnContextCommand(threadId);
  const block = formatTurnBlock({
    open: store.list(threadId),
    closed: store.takeClosedSinceLastBlock(threadId, yield* Clock.currentTimeMillis),
    extra,
  });
  return block === undefined ? text : `${text}\n\n${block}`;
});

const STORE_FILE = "personal-work-items.sqlite";
const WAKE_INTERVAL = "5 seconds";

/** Opens the store beside T3's state and sends due and queued wakes every few seconds. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        current = new WorkItemStore(NodePath.join(config.stateDir, STORE_FILE));
      }),
      () =>
        Effect.sync(() => {
          current?.close();
          current = undefined;
        }),
    );
    yield* forkParked(
      runDueWakes.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Work item wakes failed", { cause })),
        Effect.andThen(Effect.sleep(WAKE_INTERVAL)),
        Effect.forever,
      ),
    );
  }),
);
