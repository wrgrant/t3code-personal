// @effect-diagnostics nodeBuiltinImport:off -- a fire-and-forget hook command with a hard timeout.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import { applyItemSignal, itemEventOf, itemSignalOf } from "./eventRules.ts";
import { formatTurnBlock, formatWakeDigest, formatWakeLine } from "./format.ts";
import * as Rules from "./rules.ts";
import {
  WAKE_MESSAGE_PREFIX,
  type WorkItemDecisionRef,
  WorkItemWakeRef,
  WorkItemWakeReason,
} from "./schemas.ts";
import {
  isOpenStatus,
  type QueuedWake,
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

const threadExists = Effect.fn("WorkItems.threadExists")(function* (threadId: string) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads
    .getThreadShell(ThreadId.make(threadId))
    .pipe(Effect.orElseSucceed(() => null));
  return shell !== null && shell.deletedAt === null;
});

const decodeWakeReason = Schema.decodeUnknownOption(Schema.fromJsonString(WorkItemWakeReason));
const WakeRefsJson = Schema.fromJsonString(Schema.Array(WorkItemWakeRef));
const decodeWakeRefs = Schema.decodeUnknownOption(WakeRefsJson);
const encodeWakeRefs = Schema.encodeSync(WakeRefsJson);
// A queued wake that waits this long has long since started or been cancelled.
const WAKE_MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const wakeRefs = (rows: ReadonlyArray<QueuedWake>): WorkItemWakeRef[] =>
  rows.flatMap(({ itemId, reason }) => {
    const decoded = decodeWakeReason(reason);
    return decoded._tag === "Some" ? [{ itemId, reason: decoded.value }] : [];
  });

const currentItem = (store: WorkItemStore, threadId: string, ref: WorkItemWakeRef) => {
  const item = store.get(ref.itemId);
  if (item === undefined) return;
  const { reason } = ref;
  if (reason.kind === "done") {
    return item.status === "done" &&
      item.requester === threadId &&
      item.ownerThreadId === reason.ownerThreadId
      ? item
      : undefined;
  }
  if (item.ownerThreadId !== threadId || !isOpenStatus(item.status)) return;
  if (itemEventOf(reason) !== undefined) return item;
  if (reason.kind === "assigned") return item.requester === reason.from ? item : undefined;
  return item.wakeAt === null && item.wakeVersion === (reason.wakeVersion ?? 0) ? item : undefined;
};

const renderWake = (
  store: WorkItemStore,
  threadId: string,
  items: ReadonlyArray<WorkItemWakeRef>,
) => {
  const live = new Map<string, { item: WorkItem; ref: WorkItemWakeRef }>();
  for (const ref of items) {
    const item = currentItem(store, threadId, ref);
    // Repeats of one event, such as two worker runs ending, collapse into one line.
    const source = ref.reason.kind === "assigned" ? ref.reason.from : "";
    if (item !== undefined) live.set(`${ref.itemId}:${ref.reason.kind}:${source}`, { item, ref });
  }
  if (live.size === 0) return;
  const entries = [...live.values()];
  const wakes = entries.map(({ item, ref }) => ({ item, reason: ref.reason }));
  // The thread shows the summary as one quiet row: the item and what happened to it.
  const summary = live.size === 1 ? formatWakeLine(wakes[0]!) : `${live.size} work item updates`;
  return {
    items: entries.map(({ ref }) => ref),
    text: formatWakeDigest(wakes),
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary,
    } satisfies OrchestrationV2Notification,
  };
};

/**
 * A queued work-item wake re-rendered from the items still current: `undefined` when the message
 * is not a work-item wake (or predates the stored references), `"stale"` when none is current.
 * `narrowed` says some references dropped out; `narrowWakeMessage` stores the shorter list.
 */
export const renderWakeMessage = (threadId: string, messageId: string) => {
  const store = current;
  if (store === undefined || !messageId.startsWith(WAKE_MESSAGE_PREFIX)) return;
  const stored = store.wakeMessage(messageId);
  const refs = stored === undefined ? undefined : decodeWakeRefs(stored);
  if (refs === undefined || refs._tag === "None") return;
  const wake = renderWake(store, threadId, refs.value);
  if (wake === undefined) return "stale" as const;
  return { ...wake, narrowed: wake.items.length !== refs.value.length };
};

export const narrowWakeMessage = (messageId: string, items: ReadonlyArray<WorkItemWakeRef>) =>
  current?.setWakeMessageItems(messageId, encodeWakeRefs(items));

const sendWakeBatch = Effect.fn("WorkItems.sendWakeBatch")(function* (
  store: WorkItemStore,
  threadId: string,
  rows: ReadonlyArray<QueuedWake>,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const keys = rows.map(({ key }) => key);
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
  if (shell === null || shell.deletedAt !== null) {
    store.deleteQueuedWakes(keys);
    return;
  }
  // Leave writes unclaimed while the destination is busy so subsequent updates join the burst.
  if (shell.activeRunId !== null || shell.archivedAt !== null) return;
  const frozenId = rows.find(({ batchId }) => batchId !== null)?.batchId;
  const batch = frozenId == null ? rows : rows.filter(({ batchId }) => batchId === frozenId);
  const batchKeys = batch.map(({ key }) => key);
  const wake = renderWake(store, threadId, wakeRefs(batch));
  if (wake === undefined) {
    store.deleteQueuedWakes(batchKeys);
    return;
  }

  // Freeze the membership before crossing databases. A crash after the receipt but before the
  // delete retries the same command, even when another writer has since added new rows.
  const batchId = frozenId ?? store.freezeWakeBatch(batchKeys);
  const messageId = MessageId.make(`${WAKE_MESSAGE_PREFIX}${batchId}`);
  const now = yield* Clock.currentTimeMillis;
  const { items, ...message } = wake;
  store.putWakeMessage(messageId, encodeWakeRefs(items), now, now - WAKE_MESSAGE_RETENTION_MS);
  const sent = yield* Effect.result(
    threads.sendToThread({
      ...message,
      projectId: shell.projectId,
      commandId: CommandId.make(`personal-work-item-batch:${batchId}`),
      messageId,
      threadId: shell.id,
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    }),
  );
  // A receipt can commit after every member becomes stale under the thread lock.
  if (
    sent._tag === "Success" ||
    sent.failure._tag === "ThreadManagementDurableRunProjectionError"
  ) {
    store.deleteQueuedWakes(batchKeys);
    return;
  }
  if (sent.failure._tag === "OrchestratorCommandPreviouslyRejectedError") {
    store.releaseWakeBatch(batchId);
  }
  return yield* sent.failure;
});

const sendQueuedWakes = Effect.fn("WorkItems.sendQueuedWakes")(function* (store: WorkItemStore) {
  for (const [threadId, rows] of Map.groupBy(store.queuedWakes(), (wake) => wake.threadId)) {
    yield* sendWakeBatch(store, threadId, rows).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Work item wake failed", { threadId, cause })),
    );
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
  return item;
});

export const listItems = (ownerThreadId: string, includeClosed: boolean) =>
  Effect.map(requireStore, (store) => store.list(ownerThreadId, { includeClosed }));

/** Collects due items and drains the outbox shared with the work-item CLI. */
export const runDueWakes = Effect.gen(function* () {
  const store = current;
  if (store === undefined) return;
  const now = yield* Clock.currentTimeMillis;
  store.transaction(() => {
    for (const item of store.dueWakes(now)) {
      const wakeAt = item.wakeAt!;
      if (isOpenStatus(item.status)) {
        store.enqueueWake(
          {
            key: `${item.id}:wake:${wakeAt}:${item.wakeVersion}`,
            threadId: item.ownerThreadId,
            itemId: item.id,
            reason: JSON.stringify({
              kind: "due",
              wakeVersion: item.wakeVersion,
            } satisfies WorkItemWakeReason),
          },
          now,
        );
      }
      store.clearWake(item.id, wakeAt);
    }
  });
  yield* sendQueuedWakes(store);
});

/**
 * Notes the items an outside event touches and queues their owners' wakes; the next wake check
 * sends them. A no-op before the store opens.
 */
export const applyEvent = Effect.fn("WorkItems.applyEvent")(function* (
  event: OrchestrationV2DomainEvent,
) {
  const store = current;
  const signal = itemSignalOf(event);
  if (store === undefined || signal === undefined) return [];
  return applyItemSignal(store, signal, yield* Clock.currentTimeMillis);
});

export const getDecisionItem = Effect.fn("WorkItems.getDecisionItem")(function* (
  threadId: string,
  item: string,
) {
  const store = yield* requireStore;
  const match = Rules.decisionItem(store, threadId, item);
  if (match !== undefined) return match;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `No open work item ${item} in this thread.`,
  });
});

/** The item a decision names in this thread, open or closed; undefined when there is none. */
export const findDecisionItem = Effect.fn("WorkItems.findDecisionItem")(function* (
  threadId: string,
  itemId: string,
) {
  const item = (yield* requireStore).get(itemId);
  return item?.ownerThreadId === threadId ? item : undefined;
});

export const closeDecision = Effect.fn("WorkItems.closeDecision")(function* (
  threadId: string,
  decision: WorkItemDecisionRef,
) {
  const store = yield* requireStore;
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.sync(() => Rules.closeDecision(store, threadId, decision, now));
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
