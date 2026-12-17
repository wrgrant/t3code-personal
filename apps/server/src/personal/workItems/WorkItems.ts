// oxlint-disable effecttsgo/node-builtin-import -- a fire-and-forget hook command with a hard timeout.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  OrchestratorMcpFailure,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import {
  applyItemSignal,
  eventReason,
  followsWorker,
  itemEventOf,
  itemSignalOf,
  type WorkerState,
} from "./eventRules.ts";
import {
  formatNoteDigest,
  formatTurnBlock,
  formatWakeDigest,
  formatWakeLine,
  type ItemWakeReason,
} from "./format.ts";
import type { OptionIntent } from "./needs.ts";
import * as NextWake from "./nextWake.ts";
import * as ItemMatch from "./itemMatch.ts";
import * as Rules from "./rules.ts";
import { answerableCards, answerableView } from "./answerable.ts";
import * as ThreadIds from "./threadIds.ts";
import { ThreadManagement } from "./threadManagementTag.ts";
import * as WorkIndex from "./workIndex.ts";
import { urgentItemFor } from "./promotion.ts";
import type { DependencyInput } from "./dependencies.ts";
import {
  CHAT_SOURCE_KEY,
  decisionClosePayload,
  WAKE_MESSAGE_PREFIX,
  type WorkItemDecisionRef,
  WorkItemWakeRef,
  WorkItemWakeReason,
} from "./schemas.ts";
import {
  type AgentNote,
  type CardRaise,
  type DecisionCard,
  isOpenStatus,
  type QueuedWake,
  type WorkItem,
  type WorkItemLinks,
  type WorkItemNeeds,
  type WorkItemStatus,
  LATE_ANSWER,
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

type ThreadFinder = (query: ThreadIds.ThreadIdQuery) => Effect.Effect<ReadonlyArray<string>>;

/** Finds live threads by id or project-scoped suffix in T3's projection; `layer` sets it. */
let findThreads: ThreadFinder | undefined;

export const setThreadFinderForTests = (finder: ThreadFinder | undefined): void => {
  findThreads = finder;
};

const findByShell = Effect.fn("WorkItems.findByShell")(function* (ids: ReadonlyArray<string>) {
  const threads = yield* ThreadManagement;
  const found: string[] = [];
  for (const id of ids) {
    const shell = yield* threads
      .getThreadShell(ThreadId.make(id))
      .pipe(Effect.orElseSucceed(() => null));
    if (shell !== null && shell.deletedAt === null) found.push(id);
  }
  return found;
});

/** The stored id of the live thread `input` names in any of the forms in `threadIds.ts`. */
export const resolveThreadId = Effect.fn("WorkItems.resolveThreadId")(function* (input: string) {
  const query = ThreadIds.threadIdQuery(input);
  if (query.exact.length === 0) {
    return { ok: false, reason: "not_found", matches: [] } satisfies ThreadIds.ThreadIdResolution;
  }
  const found =
    findThreads === undefined ? yield* findByShell(query.exact) : yield* findThreads(query);
  return ThreadIds.pickThreadId(query, found);
});

/** The stored id when `input` names a live thread, else `input` unchanged. */
const normalizeThreadId = Effect.fn("WorkItems.normalizeThreadId")(function* (input: string) {
  const resolved = yield* resolveThreadId(input);
  return resolved.ok ? resolved.threadId : input;
});

const normalizeLinks = Effect.fn("WorkItems.normalizeLinks")(function* (
  links: WorkItemLinks | undefined,
) {
  if (links?.workerThreadId === undefined) return links;
  return { ...links, workerThreadId: yield* normalizeThreadId(links.workerThreadId) };
});

const decodeWakeReason = Schema.decodeUnknownOption(Schema.fromJsonString(WorkItemWakeReason));
const encodeWakeReason = Schema.encodeSync(Schema.fromJsonString(WorkItemWakeReason));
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
  const { reason } = ref;
  if (reason.kind === "note") return;
  const item = store.get(ref.itemId);
  if (item === undefined) return;
  if (reason.kind === "dropped") {
    // A reopened item suppresses the stale handback.
    return item.status === "dropped" &&
      item.requester === threadId &&
      item.ownerThreadId === reason.ownerThreadId
      ? item
      : undefined;
  }
  if (reason.kind === "late_answer") {
    const card = store.card(reason.requestId);
    return card?.state === "superseded" && item.ownerThreadId === threadId ? item : undefined;
  }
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

/** The replaced card and William's answer to it, for a late-answer wake. */
const lateOf = (store: WorkItemStore, requestId: string) => {
  const card = store.card(requestId);
  const answer = card?.history.find((event) => event.event === LATE_ANSWER)?.reason;
  return card === undefined || answer === undefined
    ? {}
    : { late: { revision: card.revision, question: card.question, answer } };
};

/** This thread's blocked items that wait on `item`: a handback names them, so one wake covers both. */
const dependentsIn = (store: WorkItemStore, threadId: string, item: WorkItem) =>
  store
    .list(threadId)
    .filter(
      (other) =>
        other.status === "blocked" &&
        other.blockedOn.some((dep) => dep.kind === "item" && dep.ref === item.id),
    )
    .map((other) => other.ref);

const renderWake = (
  store: WorkItemStore,
  threadId: string,
  items: ReadonlyArray<WorkItemWakeRef>,
) => {
  const live = new Map<string, { item: WorkItem; ref: WorkItemWakeRef }>();
  const notes = new Map<string, { note: AgentNote; ref: WorkItemWakeRef }>();
  for (const ref of items) {
    if (ref.reason.kind === "note") {
      const note = store.note(ref.reason.eventId);
      // One entry per event id, however many times a retry queued it.
      if (note !== undefined && note.threadId === threadId) {
        notes.set(note.eventId, { note, ref });
      }
      continue;
    }
    const item = currentItem(store, threadId, ref);
    // Repeats of one event, such as two worker runs ending, collapse into one line.
    const source = ref.reason.kind === "assigned" ? ref.reason.from : "";
    if (item !== undefined) live.set(`${ref.itemId}:${ref.reason.kind}:${source}`, { item, ref });
  }
  if (live.size === 0 && notes.size === 0) return;
  const entries = [...live.values()];
  const wakes = entries.map(({ item, ref }) => ({
    item,
    reason: ref.reason as ItemWakeReason,
    ...(ref.reason.kind === "dropped" ? { dependents: dependentsIn(store, threadId, item) } : {}),
    ...(ref.reason.kind === "late_answer" ? lateOf(store, ref.reason.requestId) : {}),
  }));
  const noteList = [...notes.values()];
  // The thread shows the summary as one quiet row: the item and what happened to it.
  const itemSummary =
    live.size === 0
      ? undefined
      : live.size === 1
        ? formatWakeLine(wakes[0]!)
        : `${live.size} work item updates`;
  const noteSummary =
    notes.size === 0 ? undefined : notes.size === 1 ? "1 agent note" : `${notes.size} agent notes`;
  const summary = [itemSummary, noteSummary].filter((part) => part !== undefined).join(" · ");
  const text = [
    ...(wakes.length === 0 ? [] : [formatWakeDigest(wakes)]),
    ...(noteList.length === 0
      ? []
      : [formatNoteDigest(noteList.map(({ note }) => note).toSorted(byCreatedAt))]),
  ].join("\n\n");
  return {
    items: [...entries.map(({ ref }) => ref), ...noteList.map(({ ref }) => ref)],
    text,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary,
    } satisfies OrchestrationV2Notification,
  };
};

const byCreatedAt = (a: AgentNote, b: AgentNote) =>
  a.createdAt - b.createdAt || a.eventId.localeCompare(b.eventId);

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
) {
  const threads = yield* ThreadManagement;
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
  // Read the queue after yielding: a turn may have claimed this thread's notes meanwhile.
  const rows = store.queuedWakes().filter((row) => row.threadId === threadId);
  if (shell === null || shell.deletedAt !== null) {
    store.deleteQueuedWakes(rows.map(({ key }) => key));
    return;
  }
  // Leave writes unclaimed while the destination is busy so subsequent updates join the burst.
  if (shell.activeRunId !== null || shell.archivedAt !== null) return;
  const frozenId = rows.find(({ batchId }) => batchId !== null)?.batchId;
  // Routine notes never start a turn: they wait for the thread's next one (`takeNoteDigest`),
  // or go along with a live item wake. A frozen batch is a retry and goes as it was.
  if (frozenId == null && rows.every((row) => waitsForTurn(store, row))) return;
  const candidates = frozenId == null ? rows : rows.filter(({ batchId }) => batchId === frozenId);
  const preview = renderWake(store, threadId, wakeRefs(candidates));
  if (preview === undefined) {
    store.deleteQueuedWakes(candidates.map(({ key }) => key));
    return;
  }
  if (
    frozenId == null &&
    preview.items.every(
      (ref) => ref.reason.kind === "note" && store.note(ref.reason.eventId)?.promotedAt == null,
    )
  ) {
    // Every item wake went stale: drop those, and leave the notes for the next turn.
    store.deleteQueuedWakes(candidates.filter((row) => !isNoteRow(row)).map(({ key }) => key));
    return;
  }

  // Freeze the membership before crossing databases. A crash after the receipt but before the
  // delete retries the same command, even when another writer has since added new rows. The wake
  // renders only the rows this batch claimed, so a note a turn has taken never goes twice.
  const frozen =
    frozenId == null
      ? store.freezeWakeBatch(candidates.map(({ key }) => key))
      : { batchId: frozenId, rows: candidates };
  const { batchId } = frozen;
  const batchKeys = frozen.rows.map(({ key }) => key);
  const wake = frozenId == null ? renderWake(store, threadId, wakeRefs(frozen.rows)) : preview;
  if (wake === undefined) {
    store.deleteQueuedWakes(batchKeys);
    return;
  }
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
    store.markNotesDelivered(
      items.flatMap((ref) => (ref.reason.kind === "note" ? [ref.reason.eventId] : [])),
      messageId,
    );
    store.deleteQueuedWakes(batchKeys);
    return;
  }
  if (sent.failure._tag === "OrchestratorCommandPreviouslyRejectedError") {
    store.releaseWakeBatch(batchId);
  }
  return yield* sent.failure;
});

const isNoteRow = (row: QueuedWake) => row.itemId.startsWith(NOTE_ITEM_PREFIX);

/** A queued routine note waits for the thread's next turn, unless it was raised to now. */
const waitsForTurn = (store: WorkItemStore, row: QueuedWake) =>
  isNoteRow(row) && store.note(row.itemId.slice(NOTE_ITEM_PREFIX.length))?.promotedAt == null;

/**
 * Raises every waiting routine note whose work item is urgent to now (`promotion.ts`), so the
 * wake sweep sends it at once. Returns the raised notes' event ids.
 */
const promoteUrgentNotes = (store: WorkItemStore, now: number): string[] => {
  const waiting = store.queuedWakes().flatMap((row) => {
    if (row.batchId !== null || !isNoteRow(row)) return [];
    const note = store.note(row.itemId.slice(NOTE_ITEM_PREFIX.length));
    return note === undefined || note.promotedAt != null || note.senderThreadId === null
      ? []
      : [note];
  });
  if (waiting.length === 0) return [];
  const open = store.listAll();
  return waiting.flatMap((note) =>
    urgentItemFor(open, note, now) !== undefined && store.promoteNote(note.eventId, now)
      ? [note.eventId]
      : [],
  );
};

export const NOTE_ITEM_PREFIX = "note:";

export interface NoteInput {
  readonly eventId: string;
  readonly threadId: string;
  readonly senderThreadId: string | null;
  readonly class: "routine" | "fyi";
  readonly text: string;
  /** A CLI sender outside any thread, as `t3 thread send --author` named it. */
  readonly senderLabel?: string | undefined;
}

// Delivered and FYI notes stay searchable this long; a note still waiting is kept.
const NOTE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Files an agent note under its event id. A routine note also joins the recipient's wake queue
 * for its next turn; an FYI note stays only in the note store, outside every thread's history, so
 * no provider resume or replay ever reads it. A retry with the same event id changes nothing.
 * Returns false when there is no store (upstream tests), so the caller delivers as before.
 */
export const fileNote = Effect.fn("WorkItems.fileNote")(function* (input: NoteInput) {
  const store = current;
  if (store === undefined) return false;
  const now = yield* Clock.currentTimeMillis;
  const key = `${NOTE_ITEM_PREFIX}${input.eventId}`;
  // One transaction, so a crash can't leave a filed routine note that is never queued.
  store.transaction(() => {
    store.pruneNotes(now - NOTE_RETENTION_MS);
    if (
      !store.putNote({ ...input, senderLabel: input.senderLabel ?? null, createdAt: now }) ||
      input.class !== "routine"
    ) {
      return;
    }
    const reason: WorkItemWakeReason = { kind: "note", eventId: input.eventId };
    store.enqueueWake(
      { key, threadId: input.threadId, itemId: key, reason: encodeWakeReason(reason) },
      now,
    );
  });
  return true;
});

/** The note filed under `eventId`, if any. */
export const filedNote = (eventId: string) => current?.note(eventId);

const NOTE_SEARCH_LIMIT = 20;
const NOTE_LIST_LIMIT = 100;

/** Filed agent notes, routine and FYI, whose text has every word of `query`. */
export const searchNotes = (query: string) =>
  Effect.map(requireStore, (store) => store.searchNotes(query, NOTE_SEARCH_LIMIT));

/** One thread's filed notes, routine and FYI, newest first. */
export const listNotes = (threadId: string) =>
  Effect.map(requireStore, (store) => store.listNotes(threadId, NOTE_LIST_LIMIT));

/** The settled (delivered or FYI) notes the web's thread view reads at once; older ones by message. */
export const NOTE_PAGE_LIMIT = 100;

/**
 * A thread's notes for the web, with sender titles: every waiting note, the newest page of the
 * rest plus the whole of each turn it touches (no split counts), and the wakes that carried a card
 * answer. With `messageIds`, only the notes those messages' turns carried.
 */
export const presentThreadNotes = Effect.fn("WorkItems.presentThreadNotes")(function* (
  threadId: string,
  messageIds?: ReadonlyArray<string>,
) {
  const store = yield* requireStore;
  let notes: AgentNote[];
  let truncated = false;
  if (messageIds !== undefined) {
    notes = store.notesDeliveredWith(threadId, messageIds);
  } else {
    const settled = store.settledNotes(threadId, NOTE_PAGE_LIMIT + 1);
    truncated = settled.length > NOTE_PAGE_LIMIT;
    const page = settled.slice(0, NOTE_PAGE_LIMIT);
    const carriers = [...new Set(page.flatMap((note) => note.deliveredMessageId ?? []))];
    const byId = new Map<string, AgentNote>();
    for (const note of [
      ...store.waitingNotes(threadId),
      ...page,
      ...store.notesDeliveredWith(threadId, carriers),
    ]) {
      byId.set(note.eventId, note);
    }
    notes = [...byId.values()].toSorted((a, b) => byCreatedAt(b, a));
  }
  const senders = [
    ...new Set(
      notes.flatMap((note) => (note.senderThreadId === null ? [] : [note.senderThreadId])),
    ),
  ];
  const titles =
    findTitles === undefined || senders.length === 0 ? new Map() : yield* findTitles(senders);
  return {
    notes: notes.map((note) => ({
      eventId: note.eventId,
      class: note.class,
      senderThreadId: note.senderThreadId,
      senderTitle:
        note.senderThreadId === null ? null : (titles.get(note.senderThreadId)?.title ?? null),
      text: note.text,
      createdAt: note.createdAt,
      deliveredMessageId: note.deliveredMessageId ?? null,
      senderLabel: note.senderLabel ?? null,
      promoted: note.promotedAt != null,
    })),
    truncated,
    ...(messageIds === undefined
      ? {
          answerWakeIds: answerWakeIdsFor(store, threadId),
          williamMessageIds: store.messagesBy(threadId, WILLIAM_AUTHOR, AUTHOR_PAGE_LIMIT),
        }
      : {}),
  };
});

/** The kept work-item wake messages sent to `threadId` that carried William's answer to a card. */
const answerWakeIdsFor = (store: WorkItemStore, threadId: string): string[] =>
  store.wakeMessages().flatMap(({ messageId, items }) => {
    const refs = decodeWakeRefs(items);
    if (refs._tag === "None") return [];
    const answered = refs.value.some((ref) => {
      if (ref.reason.kind !== "done" && ref.reason.kind !== "due") return false;
      const item = store.get(ref.itemId);
      if (item === undefined || (item.answer ?? null) === null) return false;
      return ref.reason.kind === "done"
        ? item.requester === threadId
        : item.ownerThreadId === threadId;
    });
    return answered ? [messageId] : [];
  });

/** The author `t3 thread send --author william` records: William typed it himself. */
export const WILLIAM_AUTHOR = "william";
// The web folds only recent turns, so it needs only William's recent CLI messages.
const AUTHOR_PAGE_LIMIT = 200;
const AUTHOR_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** Records who wrote a CLI message (`t3 thread send --author`). A no-op before the store opens. */
export const recordMessageAuthor = Effect.fn("WorkItems.recordMessageAuthor")(function* (input: {
  readonly messageId: string;
  readonly threadId: string;
  readonly author: string;
}) {
  const store = current;
  if (store === undefined) return;
  const now = yield* Clock.currentTimeMillis;
  store.transaction(() => {
    store.pruneMessageAuthors(now - AUTHOR_RETENTION_MS);
    store.putMessageAuthor(input.messageId, input.threadId, input.author, now);
  });
});

/** Who wrote a CLI message, as `--author` named it; undefined for every other message. */
export const messageAuthor = (messageId: string): string | undefined =>
  current?.messageAuthor(messageId);

/**
 * A turn that never ran (its run failed before the provider started it) gives its notes back:
 * they go back on the thread's queue for its next turn, so none is shown as delivered on a turn no
 * provider read. Returns their event ids.
 */
export const requeueNotesOfFailedStart = Effect.fn("WorkItems.requeueNotesOfFailedStart")(
  function* (threadId: string, messageId: string) {
    const store = current;
    if (store === undefined) return [];
    const now = yield* Clock.currentTimeMillis;
    return store.requeueNotesOf(threadId, NOTE_ITEM_PREFIX, messageId, now);
  },
);

/** Whether a work-item wake message carries William's answer to a card. */
export const wakeCarriesAnswer = (messageId: string): boolean => {
  const store = current;
  if (store === undefined || !messageId.startsWith(WAKE_MESSAGE_PREFIX)) return false;
  const stored = store.wakeMessage(messageId);
  const refs = stored === undefined ? undefined : decodeWakeRefs(stored);
  if (refs === undefined || refs._tag === "None") return false;
  return refs.value.some(
    (ref) =>
      (ref.reason.kind === "done" || ref.reason.kind === "due") &&
      (store.get(ref.itemId)?.answer ?? null) !== null,
  );
};

/**
 * The digest of routine notes the starting turn carries. With a `messageId`, every note claimed
 * under that message, so a retried start carries the same notes; a wake's own notes, already in
 * its text, are left out. Notes frozen into a wake being sent stay with it.
 */
const takeNoteDigest = (
  store: WorkItemStore,
  threadId: string,
  messageId: string | undefined,
): string | undefined => {
  const notes =
    messageId === undefined
      ? store.takeNoteWakes(threadId, NOTE_ITEM_PREFIX).flatMap((row) => {
          const note = store.note(row.itemId.slice(NOTE_ITEM_PREFIX.length));
          return note === undefined ? [] : [note];
        })
      : withoutWakeNotes(
          store,
          messageId,
          store.claimNotesFor(threadId, NOTE_ITEM_PREFIX, messageId),
        );
  if (notes.length === 0) return undefined;
  return formatNoteDigest(notes.toSorted(byCreatedAt));
};

/** `notes` less those a work-item wake message `messageId` already carries in its own text. */
const withoutWakeNotes = (
  store: WorkItemStore,
  messageId: string,
  notes: ReadonlyArray<AgentNote>,
): ReadonlyArray<AgentNote> => {
  if (!messageId.startsWith(WAKE_MESSAGE_PREFIX)) return notes;
  const stored = store.wakeMessage(messageId);
  const refs = stored === undefined ? undefined : decodeWakeRefs(stored);
  if (refs === undefined || refs._tag === "None") return notes;
  const own = new Set(
    refs.value.flatMap((ref) => (ref.reason.kind === "note" ? [ref.reason.eventId] : [])),
  );
  return notes.filter((note) => !own.has(note.eventId));
};

const sendQueuedWakes = Effect.fn("WorkItems.sendQueuedWakes")(function* (store: WorkItemStore) {
  for (const threadId of new Set(store.queuedWakes().map((wake) => wake.threadId))) {
    yield* sendWakeBatch(store, threadId).pipe(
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
  readonly blockedOn?: ReadonlyArray<DependencyInput> | undefined;
  readonly deadline?: string | undefined;
  readonly noCheckDate?: boolean | undefined;
  readonly eventId?: string | undefined;
  readonly vaultRefs?: ReadonlyArray<Rules.VaultRefInput> | undefined;
  readonly nextAction?: string | undefined;
  /** An agent's tool call, held to the strict rules (`Rules.AddRequest.strict`). */
  readonly strict?: boolean | undefined;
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
  let ownerThreadId = callerThreadId;
  if (input.ownerThreadId !== undefined && input.ownerThreadId.trim() !== callerThreadId) {
    const resolved = yield* resolveThreadId(input.ownerThreadId);
    if (!resolved.ok) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message:
          resolved.reason === "ambiguous"
            ? `${input.ownerThreadId} names more than one thread: ${resolved.matches.join(", ")}. Pass the full id.`
            : `No thread ${input.ownerThreadId} to assign this to.`,
      });
    }
    ownerThreadId = resolved.threadId;
  }
  const assigned = ownerThreadId !== callerThreadId;
  const item = yield* orFail(
    Rules.addItem(
      store,
      {
        ...input,
        links: yield* normalizeLinks(input.links),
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
  patch: Rules.PatchRequest,
  options?: Rules.WriteOptions,
) {
  const store = yield* requireStore;
  const links = yield* normalizeLinks(patch.links);
  const item = yield* orFail(
    Rules.updateItem(
      store,
      ownerThreadId,
      idOrRef,
      links === patch.links ? patch : { ...patch, links },
      yield* Clock.currentTimeMillis,
      options,
    ),
  );
  return item;
});

export const listItems = (ownerThreadId: string, includeClosed: boolean) =>
  Effect.map(requireStore, (store) => store.list(ownerThreadId, { includeClosed }));

/** Every thread's open items linked to a vault path or gtd-id (`item_list` `vaultRef`). */
export const itemsWithVaultRef = (ref: string) =>
  Effect.map(requireStore, (store) => Rules.withVaultRef(store.listAll(), ref));

/** The owner's health review (`item_list` `health`): `undefined` reviews every owner. */
export const itemHealth = Effect.fn("WorkItems.itemHealth")(function* (
  threadId: string | undefined,
) {
  const store = yield* requireStore;
  const owner = threadId === undefined ? undefined : yield* normalizeThreadId(threadId);
  return Rules.itemHealth(store, owner, yield* Clock.currentTimeMillis);
});

/** Every thread's open items that share words with `query`, best first (`item_list` `query`). */
export const searchOpenItems = (query: string) =>
  Effect.map(requireStore, (store) => ItemMatch.searchItems(store.listAll(), query));

type TitleFinder = (
  threadIds: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyMap<string, WorkIndex.ThreadTitle>>;

/** Reads thread titles from T3's projection in one statement; `layer` sets it. */
let findTitles: TitleFinder | undefined;

export const setTitleFinderForTests = (finder: TitleFinder | undefined): void => {
  findTitles = finder;
};

/**
 * The Work page's index: every thread's open items (and recent closed ones when asked), with the
 * titles of the threads they name, looked up in one batch.
 */
export const workIndex = Effect.fn("WorkItems.workIndex")(function* (includeClosed: boolean) {
  const store = yield* requireStore;
  const items = WorkIndex.selectIndexItems(store.listAll({ includeClosed }), includeClosed);
  const ids = WorkIndex.threadIdsOf(items);
  const titles = findTitles === undefined || ids.length === 0 ? new Map() : yield* findTitles(ids);
  return WorkIndex.presentWorkIndex(
    items,
    titles,
    answerableView(store, yield* Clock.currentTimeMillis),
  );
});

/** The threads with a card William can answer now (`answerable.ts`); none without a store. */
export const openCardThreadIds = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  return WorkIndex.cardThreadIds(current === undefined ? [] : answerableCards(current, now));
});

/** Other threads' open items a message is about, for first-message recall; none without a store. */
export const openItemsAbout = (message: string, excludeThreadId: string, limit: number) =>
  current === undefined
    ? []
    : ItemMatch.itemsAbout(
        current.listAll().filter((item) => item.ownerThreadId !== excludeThreadId),
        message,
        limit,
      );

/** `listItems` for a thread named in any id form. */
export const listItemsFor = Effect.fn("WorkItems.listItemsFor")(function* (
  threadId: string,
  includeClosed: boolean,
) {
  return yield* listItems(yield* normalizeThreadId(threadId), includeClosed);
});

/**
 * The thread's next wake from every source that knows (`nextWake.ts`), and a reported wake that
 * has passed. The caller reads upstream's scheduled tasks (`http.ts`), which this module cannot
 * import: the scheduler reaches the orchestrator, whose hooks reach this module.
 */
export const nextWakeFor = Effect.fn("WorkItems.nextWakeFor")(function* (
  threadId: string,
  tasks: ReadonlyArray<NextWake.ScheduledTaskLike>,
) {
  const store = yield* requireStore;
  const now = yield* Clock.currentTimeMillis;
  const reported = NextWake.reportedWakes(store.reportedWakes(threadId));
  return {
    next: NextWake.pickNextWake(
      [
        ...NextWake.itemWakes(store.list(threadId)),
        ...NextWake.scheduledTaskWakes(threadId, tasks),
        ...reported,
      ],
      now,
    ),
    overdue: NextWake.pickOverdueWake(reported, now),
  };
});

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
    // An expired card withdraws itself and wakes its thread to re-ask or decide without it.
    for (const card of store.expireCards(now)) {
      const item = store.get(card.itemId);
      if (item === undefined) continue;
      store.enqueueWake(
        {
          key: `${item.id}:event:decision_expired:${card.requestId}:${now}`,
          threadId: card.threadId,
          itemId: item.id,
          reason: JSON.stringify(eventReason("decision_expired")),
        },
        now,
      );
    }
  });
  promoteUrgentNotes(store, now);
  yield* sendCardClosures(store);
  yield* sendQueuedWakes(store);
});

/**
 * Notes the items an outside event touches and queues their owners' wakes; the next wake check
 * sends them. A no-op before the store opens. A completed run of a followed worker reads the
 * worker's state with `readWorker` first; without it the worker counts as settled.
 */
export const applyEvent = Effect.fn("WorkItems.applyEvent")(function* (
  event: OrchestrationV2DomainEvent,
  readWorker?: (threadId: string) => Effect.Effect<WorkerState>,
) {
  const store = current;
  const signal = itemSignalOf(event);
  if (store === undefined || signal === undefined) return [];
  const worker =
    readWorker !== undefined &&
    signal.kind === "worker" &&
    signal.outcome === "finished" &&
    followsWorker(store, signal.workerThreadId)
      ? yield* readWorker(signal.workerThreadId)
      : undefined;
  return applyItemSignal(store, signal, yield* Clock.currentTimeMillis, worker);
});

/** The open item a card asks about, now waiting on William (`Rules.askOnItem`). */
export const askOnItem = Effect.fn("WorkItems.askOnItem")(function* (
  threadId: string,
  item: string,
  ask: Rules.Ask,
) {
  const store = yield* requireStore;
  return yield* orFail(Rules.askOnItem(store, threadId, item, ask, yield* Clock.currentTimeMillis));
});

/**
 * How a refresh of an item's open card lands (`Rules.refreshPlan`); a material change moves the
 * item to a new revision first, so the open-card path supersedes the old card.
 */
export const prepareAsk = Effect.fn("WorkItems.prepareAsk")(function* (
  threadId: string,
  ask: Parameters<typeof Rules.refreshPlan>[2],
) {
  const store = yield* requireStore;
  const plan = yield* orFail(Rules.refreshPlan(store, threadId, ask));
  if (plan === "revise") Rules.reviseAsk(store, threadId, ask.item, yield* Clock.currentTimeMillis);
  return plan;
});

/** The item a decision names in this thread, open or closed; undefined when there is none. */
export const findDecisionItem = Effect.fn("WorkItems.findDecisionItem")(function* (
  threadId: string,
  itemId: string,
) {
  const item = (yield* requireStore).get(itemId);
  return item?.ownerThreadId === threadId ? item : undefined;
});

/** What an answer does to its item (`Rules.answerOutcome`), at the current time. */
export const answerOutcome = Effect.fn("WorkItems.answerOutcome")(function* (
  answer: string,
  needs: WorkItemNeeds | null,
  intent?: OptionIntent | undefined,
) {
  return Rules.answerOutcome(answer, needs, yield* Clock.currentTimeMillis, intent);
});

/** An answer that keeps the item waiting: recorded on it, with its revisit (`Rules.holdAsk`). */
export const holdAsk = Effect.fn("WorkItems.holdAsk")(function* (
  threadId: string,
  itemId: string,
  answer: string,
  outcome: Rules.AnswerOutcome,
) {
  const store = yield* requireStore;
  const now = yield* Clock.currentTimeMillis;
  return Rules.holdAsk(store, threadId, itemId, answer, outcome, now);
});

export const closeDecision = Effect.fn("WorkItems.closeDecision")(function* (
  threadId: string,
  decision: WorkItemDecisionRef,
  answer: string | undefined,
) {
  const store = yield* requireStore;
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.sync(() => Rules.closeDecision(store, threadId, decision, answer, now));
});

/*
 * Decision cards' lifecycle lives in the item store (`decision_cards`), so every writer (the
 * orchestrator's hooks, the tools, the strip, the CLI and the wake check) reads one record. These are
 * no-ops before the store opens.
 */

export const decisionCard = (requestId: string) => Effect.sync(() => current?.card(requestId));

export const respondToCard = Effect.fn("WorkItems.respondToCard")(function* (
  requestId: string,
  state: "answered" | "dismissed",
  reason?: string,
) {
  const store = current;
  const now = yield* Clock.currentTimeMillis;
  return store === undefined
    ? undefined
    : Rules.respondToCard(store, requestId, state, now, reason ?? null);
});

export const raiseCard = Effect.fn("WorkItems.raiseCard")(function* (input: CardRaise) {
  const store = current;
  const now = yield* Clock.currentTimeMillis;
  return store?.transaction(() => store.raiseCard(input, now));
});

/** An answer to a superseded card: to its owner once, for that ask only (`Rules.lateAnswer`). */
export const lateAnswer = Effect.fn("WorkItems.lateAnswer")(function* (
  card: DecisionCard,
  answer: string,
) {
  const store = yield* requireStore;
  return Rules.lateAnswer(store, card, answer, yield* Clock.currentTimeMillis);
});

export const supersedeCard = Effect.fn("WorkItems.supersedeCard")(function* (
  requestId: string,
  changed?: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const reason = changed === undefined ? "replaced by a newer card" : `replaced: ${changed}`;
  return current?.closeCard(requestId, "superseded", reason, now, {
    pendingClose: false,
  });
});

/** Open cards, in every thread or one named in any id form. */
export const listOpenCards = Effect.fn("WorkItems.listOpenCards")(function* (
  threadId: string | undefined,
) {
  const store = yield* requireStore;
  const thread = threadId === undefined ? undefined : yield* normalizeThreadId(threadId);
  return Rules.listOpenCards(store, thread, yield* Clock.currentTimeMillis);
});

/** Takes down one card the store has closed but its thread still shows. */
const sendCardClosure = Effect.fn("WorkItems.sendCardClosure")(function* (
  store: WorkItemStore,
  card: DecisionCard,
  commandId: CommandId,
) {
  const threads = yield* ThreadManagement;
  const shell = yield* threads.getThreadShell(ThreadId.make(card.threadId));
  if (shell !== null && shell.deletedAt === null) {
    yield* threads.dispatch({
      type: "extension.dispatch",
      commandId,
      threadId: shell.id,
      payload: decisionClosePayload(card.requestId),
    });
  }
  store.settleCard(card.requestId, card.closedAt);
});

/** Takes down every card the store closed outside a thread: a CLI withdrawal, a closed item, expiry. */
const sendCardClosures = Effect.fn("WorkItems.sendCardClosures")(function* (store: WorkItemStore) {
  for (const card of store.cardsPendingClose()) {
    const commandId = CommandId.make(`personal-decision-close:${card.requestId}:${card.closedAt}`);
    yield* sendCardClosure(store, card, commandId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Decision card close failed", { requestId: card.requestId, cause }),
      ),
    );
  }
});

/**
 * Withdraws an item's open card in `threadId` and takes it down now; the wake check retries a
 * take-down that fails. With no open card it says so.
 */
export const withdrawCard = Effect.fn("WorkItems.withdrawCard")(function* (
  threadId: string,
  item: string,
  reason: string | undefined,
  commandId: CommandId,
) {
  const store = yield* requireStore;
  const result = yield* orFail(
    Rules.withdrawCard(store, threadId, item, reason, yield* Clock.currentTimeMillis),
  );
  if (result.withdrawn) yield* sendCardClosure(store, result.card, commandId);
  return result;
});

/** How far back a chat answer looks for William's latest message when it names none. */
const CHAT_ANSWER_LOOKBACK = 50;

/**
 * Records an answer William gave in a chat (the caller's thread) on an item's open card, by the same
 * answer a click on the card sends: `runtime-request.respond` on the card's thread, which closes the
 * card and item and wakes the owner. The cited message (by default his latest in the chat) must be
 * one he typed after the card asked; `chatSource` says so on the card's history and in the wake.
 */
export const recordChatAnswer = Effect.fn("WorkItems.recordChatAnswer")(function* (input: {
  readonly callerThreadId: string;
  /** A markdown link to the caller's thread, labelled with its title. */
  readonly threadLink: string;
  readonly item: string;
  readonly answer: string;
  readonly messageId: string | undefined;
  readonly commandId: CommandId;
}) {
  const store = yield* requireStore;
  const { item, card } = yield* orFail(
    Rules.chatAnswerCard(store, input.callerThreadId, input.item),
  );
  const threads = yield* ThreadManagement;
  const { messages } = yield* threads.getThreadRecords(
    ThreadId.make(input.callerThreadId),
    ["messages"],
    input.messageId === undefined
      ? { messageRoles: ["user"], recentMessageLimit: CHAT_ANSWER_LOOKBACK }
      : { messageIds: [MessageId.make(input.messageId)] },
  );
  const candidates = messages.map((message) => ({
    ...message,
    createdAt: DateTime.toEpochMillis(message.createdAt),
  }));
  const message =
    input.messageId === undefined
      ? candidates.filter(Rules.isTypedByUser).at(-1)
      : candidates.find((candidate) => candidate.id === input.messageId);
  const refuse = (message: string) =>
    new OrchestratorMcpFailure({ code: "invalid_request", message });
  if (message === undefined) {
    return yield* refuse(
      input.messageId === undefined
        ? "William hasn't written in this thread, so there is no answer of his to record."
        : `No message ${input.messageId} in this thread.`,
    );
  }
  const problem = Rules.chatAnswerProblem(message, card);
  if (problem !== undefined) return yield* refuse(problem);
  const messageId = message.id;
  const source = Rules.chatAnswerSource({
    threadLink: input.threadLink,
    messageId,
    words: message.text,
  });
  const result = yield* threads.dispatch({
    type: "runtime-request.respond",
    commandId: input.commandId,
    threadId: ThreadId.make(card.threadId),
    requestId: RuntimeRequestId.make(card.requestId),
    answers: { decision: input.answer.trim(), [CHAT_SOURCE_KEY]: source },
  });
  return { item: item.id, messageId, source, sequence: result.sequence };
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
export const withTurnContext = (
  threadId: string,
  skip: boolean,
  text: string,
  messageId?: string | undefined,
) =>
  turnContext(threadId, skip, text, messageId).pipe(Effect.catchCause(() => Effect.succeed(text)));

const turnContext = Effect.fn("WorkItems.withTurnContext")(function* (
  threadId: string,
  skip: boolean,
  text: string,
  messageId: string | undefined,
) {
  const store = current;
  if (skip || text === "" || store === undefined) return text;
  const extra = yield* runTurnContextCommand(threadId);
  const block = formatTurnBlock({
    open: store.list(threadId),
    asks: new Map(
      Object.entries(answerableView(store, yield* Clock.currentTimeMillis, threadId)).flatMap(
        ([, entries]) => entries.map((entry) => [entry.item.id, entry.state] as const),
      ),
    ),
    closed: store.takeClosedSinceLastBlock(threadId, yield* Clock.currentTimeMillis),
    extra,
  });
  const notes = takeNoteDigest(store, threadId, messageId);
  const author = messageId === undefined ? undefined : store.messageAuthor(messageId);
  return [text, author === undefined ? undefined : authorLine(author), block, notes]
    .filter((part) => part !== undefined)
    .join("\n\n");
});

/** Who sent a CLI message, for the agent reading it: William himself, or a named script. */
export const authorLine = (author: string) =>
  author === WILLIAM_AUTHOR
    ? "[T3 Personal: William sent this himself from the t3 CLI.]"
    : `[T3 Personal: ${JSON.stringify(author)} sent this from the t3 CLI, not William.]`;

const STORE_FILE = "personal-work-items.sqlite";
const WAKE_INTERVAL = "5 seconds";

/** Opens the store beside T3's state and sends due and queued wakes every few seconds. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        current = new WorkItemStore(NodePath.join(config.stateDir, STORE_FILE));
        findThreads = (query) =>
          sql
            .unsafe<{ readonly threadId: string }>(
              ThreadIds.threadLookupSql(query.exact.length, query.projectScopedSuffix !== null),
              ThreadIds.threadLookupParams(query),
            )
            .pipe(
              Effect.map((rows) => rows.map((row) => row.threadId)),
              Effect.orDie,
            );
        findTitles = (threadIds) =>
          sql
            .unsafe<{
              readonly threadId: string;
              readonly title: string;
              readonly archivedAt: string | null;
            }>(WorkIndex.threadTitlesSql(threadIds.length), [...threadIds])
            .pipe(
              Effect.map(
                (rows) =>
                  new Map(
                    rows.map((row) => [
                      row.threadId,
                      { title: row.title, archived: row.archivedAt !== null },
                    ]),
                  ),
              ),
              // Titles are decoration: a failed read shows ids rather than failing the page.
              Effect.orElseSucceed(() => new Map()),
            );
      }),
      () =>
        Effect.sync(() => {
          current?.close();
          current = undefined;
          findThreads = undefined;
          findTitles = undefined;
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
