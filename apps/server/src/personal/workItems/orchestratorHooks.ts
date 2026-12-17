/**
 * Work items' hooks into upstream orchestration. Each export is called from one line in an
 * upstream file (Orchestrator, EffectWorker, ProviderTurnStartService) and does nothing for
 * anything that is not a work-item decision or wake, so upstream behaviour is unchanged.
 */
import {
  isProviderNativeSubagentThread,
  OrchestratorMcpFailure,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type RunId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { PendingOrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import type {
  ProjectionRuntimeResponseContext,
  ProjectionStoreV2Shape,
} from "../../orchestration-v2/ProjectionStore.ts";
import {
  CHAT_SOURCE_KEY,
  changedItemNote,
  decisionAnswerText,
  decisionRequestId,
  type DecisionOpenPayload,
  DecisionPayload,
  isDecisionRequestId,
  isWakeMessageId,
  parseDecisionRequestId,
} from "./schemas.ts";
import { DECISION_CHOICE_KEY } from "@t3tools/shared/personal/decisionCards";
import { attachmentFallback } from "./cardAttachments.ts";
import * as Rules from "./rules.ts";
import * as WorkItems from "./WorkItems.ts";
import * as MemoryRecall from "../memoryRecall/MemoryRecall.ts";
import * as FastTurn from "../voice/fastTurn.ts";
import * as ThreadToolsPending from "../threadTools/pendingStore.ts";
import { WITHDRAWN_STATES } from "./WorkItemStore.ts";

export { decisionAnswerText, isDecisionRequestId, isWakeMessageId } from "./schemas.ts";

/** A thread's queued messages wait while a tools change waits for its turn end (thread tools). */
export const holdsQueue = ThreadToolsPending.holdsQueue;

/** The message as the provider reads it: a work-item decision answer leads with its item. */
export const withDecisionAnswerText = <M extends { readonly id: string; readonly text: string }>(
  message: M,
): M => ({ ...message, text: decisionAnswerText(message.id, message.text) });

/**
 * Everything the fork adds after the user's words in a turn's text, for every provider: a
 * thread's first message gets its memory recall, then every turn its state-of-play block, and a
 * turn spoken on a fast voice call its voice brief.
 */
export const withTurnContext = (
  threadId: string,
  skip: boolean,
  text: string,
  message?: { readonly id: string; readonly text: string },
) =>
  MemoryRecall.withRecall(threadId, skip, message, text).pipe(
    Effect.flatMap((recalled) => WorkItems.withTurnContext(threadId, skip, recalled, message?.id)),
    Effect.map((withContext) => {
      const brief = skip ? undefined : FastTurn.voiceBrief(threadId, message?.id);
      return brief === undefined ? withContext : `${withContext}\n\n${brief}`;
    }),
    // A tools change applied since the last turn opens this one with a note naming it.
    Effect.map((text) => ThreadToolsPending.withToolsNote(threadId, skip, text)),
  );

/**
 * The model selection a provider turn starts with: a turn spoken on a fast voice call runs at low
 * effort, and the thread's next turn restores its own explicitly. Anything else passes through.
 */
export const turnSelection = FastTurn.turnModelSelection;

type ExtensionDispatch = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "extension.dispatch" }
>;
type RuntimeRequestRespond = Extract<
  OrchestrationV2Command,
  { readonly type: "runtime-request.respond" }
>;
type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type WakeProjection = Pick<OrchestrationV2ThreadProjection, "thread" | "messages">;
type Emit<E> = <Event extends OrchestrationV2DomainEvent>(
  event: Omit<Event, "id">,
) => Effect.Effect<unknown, E>;

const decodeDecision = Schema.decodeUnknownEffect(DecisionPayload);

/** `t3_pending_request` leaves decision cards to the user, who answers them from the card. */
export const refuseAgentAnswer = (requestId: string) =>
  isDecisionRequestId(requestId)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The user answers work-item decisions from the card.",
        }),
      )
    : Effect.void;

/** Commands of ours that may commit with no events: an extension command, a wake gone stale. */
export const allowsNoEvents = (command: OrchestrationV2ServerCommand) =>
  command.type === "extension.dispatch" ||
  (command.type === "message.dispatch" && isWakeMessageId(command.messageId));

/**
 * Takes a card the thread still shows down unanswered: closes its request, node and turn item, and
 * adds one quiet row saying why. Nothing goes to the agent. A card already closed is left alone.
 */
const takeDown = Effect.fn("WorkItems.takeDown")(function* <E>(
  threadId: ThreadId,
  { request, node, item }: ProjectionRuntimeResponseContext,
  row: string,
  occurredAt: DateTime.Utc,
  ordinal: number,
  runId: RunId | null,
  emit: Emit<E>,
) {
  if (request?.status !== "pending") return false;
  const common = { threadId, nodeId: request.nodeId, occurredAt };
  yield* emit({
    ...common,
    type: "runtime-request.updated",
    payload: { ...request, status: "cancelled", resolvedAt: occurredAt },
  });
  if (node !== undefined) {
    yield* emit({
      ...common,
      type: "node.updated",
      payload: { ...node, status: "cancelled", completedAt: occurredAt },
    });
  }
  if (item !== undefined) {
    yield* emit({
      ...common,
      type: "turn-item.updated",
      payload: { ...item, status: "cancelled", completedAt: occurredAt, updatedAt: occurredAt },
    });
  }
  yield* emit({
    ...common,
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make(`turn-item:${request.id}:closed:${DateTime.toEpochMillis(occurredAt)}`),
      type: "system_notice",
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: row,
      message: row,
      level: "info",
      startedAt: occurredAt,
      completedAt: occurredAt,
      updatedAt: occurredAt,
    },
  });
  return true;
});

type PlanStore = Pick<
  ProjectionStoreV2Shape,
  "getThread" | "getRuntimeResponseContext" | "getNextTurnItemOrdinal" | "getThreadRecords"
>;

/**
 * The run a take-down row joins: the latest one that has started. A runless item sorts ahead of
 * every run, at the top of the thread, so the row joins the turn it happened in instead.
 */
const rowRun = Effect.fn("WorkItems.rowRun")(function* (
  projectionStore: PlanStore,
  threadId: ThreadId,
) {
  const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
  const started = runs.filter((run) => run.status !== "queued" && run.status !== "preparing");
  return (
    started.reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    )?.id ?? null
  );
});

/**
 * Plans the fork's `extension.dispatch` commands: open (or amend) a decision card, or take down a
 * card the item store has closed (withdrawn, expired, or its item closed).
 */
export const plan = Effect.fn("WorkItems.plan")(function* <E>(
  command: ExtensionDispatch,
  projectionStore: PlanStore,
  emit: Emit<E>,
) {
  const payload = yield* decodeDecision(command.payload).pipe(
    Effect.mapError(() => "The decision card's fields are not valid."),
  );
  if (payload.kind === "work-item.decision.close") {
    return yield* closeCard(command.threadId, payload.requestId, projectionStore, emit);
  }
  return yield* openCard(command, payload, projectionStore, emit);
});

const closeCard = Effect.fn("WorkItems.closeCard")(function* <E>(
  threadId: ThreadId,
  requestId: string,
  projectionStore: PlanStore,
  emit: Emit<E>,
) {
  const card = yield* WorkItems.decisionCard(requestId);
  if (card === undefined || card.state === "open" || card.threadId !== threadId) return;
  const context = yield* projectionStore.getRuntimeResponseContext(
    threadId,
    RuntimeRequestId.make(requestId),
  );
  yield* takeDown(
    threadId,
    context,
    Rules.withdrawnRow(card),
    yield* DateTime.now,
    yield* projectionStore.getNextTurnItemOrdinal(threadId),
    yield* rowRun(projectionStore, threadId),
    emit,
  );
});

/**
 * Opens a work-item decision card: a non-blocking message-mode question whose request id names its
 * item and revision. One open card per item: a newer revision supersedes older open cards, and the
 * same revision amends its open card in place (no second notification) or reopens a closed one.
 */
const openCard = Effect.fn("WorkItems.openCard")(function* <E>(
  command: ExtensionDispatch,
  input: typeof DecisionOpenPayload.Type,
  projectionStore: PlanStore,
  emit: Emit<E>,
) {
  const { threadId } = command;
  const thread = yield* projectionStore.getThread(threadId);
  if (isProviderNativeSubagentThread(thread)) {
    return yield* Effect.fail("A provider's own subagent thread cannot open decisions.");
  }
  if (thread.handoff?.state === "departing" || thread.handoff?.state === "departed") {
    return yield* Effect.fail("This thread has moved to another machine.");
  }
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    return yield* Effect.fail("Open decisions in an active thread.");
  }
  // A refresh: same options amend in place; a material change needs `changed` and a new revision.
  yield* WorkItems.prepareAsk(threadId, input).pipe(Effect.mapError((failure) => failure.message));
  const item = yield* WorkItems.askOnItem(threadId, input.item, {
    needs: input.needs,
    due: input.due,
  }).pipe(Effect.mapError((failure) => failure.message));
  const question =
    input.changed === undefined
      ? input.question
      : `What changed: ${input.changed}\n\n${input.question}`;
  const expiresAt = Rules.parseWakeAt(input.expiresAt);
  if (!expiresAt.ok) return yield* Effect.fail(expiresAt.message.replace("wakeAt", "expiresAt"));
  const requestId = RuntimeRequestId.make(
    decisionRequestId({ itemId: item.id, revision: item.revision }),
  );
  const occurredAt = yield* DateTime.now;
  let nextOrdinal = yield* projectionStore.getNextTurnItemOrdinal(threadId);
  let runId: RunId | null | undefined;
  // Older revisions' cards: every one still open is superseded by this one.
  for (let revision = item.revision - 1; revision >= 0; revision -= 1) {
    const olderId = decisionRequestId({ itemId: item.id, revision });
    const older = yield* projectionStore.getRuntimeResponseContext(
      threadId,
      RuntimeRequestId.make(olderId),
    );
    yield* WorkItems.supersedeCard(olderId, input.changed);
    const row = Rules.withdrawnRow({ state: "superseded", reason: null });
    if (older.request?.status !== "pending") continue;
    runId ??= yield* rowRun(projectionStore, threadId);
    if (yield* takeDown(threadId, older, row, occurredAt, nextOrdinal, runId, emit)) {
      nextOrdinal += 1;
    }
  }
  const existing = yield* projectionStore.getRuntimeResponseContext(threadId, requestId);
  const existingItem = existing.item?.type === "user_input_request" ? existing.item : undefined;
  if (existingItem?.questionAnswer !== undefined) {
    return yield* Effect.fail(
      `${item.ref} was just decided; its answer is on its way to this thread.`,
    );
  }
  yield* WorkItems.raiseCard({
    requestId,
    itemId: item.id,
    threadId,
    revision: item.revision,
    question,
    expiresAt: expiresAt.value ?? undefined,
    attachment: input.attachment,
    options: input.options?.map(({ label, intent }) =>
      intent === undefined ? { label } : { label, intent },
    ),
  });
  // An open card amended in place keeps its request as it is, so nothing notifies again.
  const amending = existing.request?.status === "pending";

  const nodeId = existing.request?.nodeId ?? NodeId.make(`node:${requestId}`);
  const common = { threadId, nodeId, occurredAt };
  if (!amending) {
    yield* emit({
      ...common,
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: existing.node?.startedAt ?? occurredAt,
        completedAt: null,
      },
    });
    yield* emit({
      ...common,
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: existing.request?.createdAt ?? occurredAt,
        resolvedAt: null,
      },
    });
  }
  yield* emit({
    ...common,
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make(`turn-item:${requestId}`),
      type: "user_input_request",
      threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: existingItem?.ordinal ?? nextOrdinal,
      status: "waiting",
      title: item.title,
      startedAt: existingItem?.startedAt ?? occurredAt,
      completedAt: null,
      updatedAt: occurredAt,
      requestId,
      responseMode: "message",
      questions: [
        {
          id: "decision",
          header: item.title,
          question: `${question}\n\n${input.recommendation}${attachmentFallback(input.attachment)}`,
          // The thread shows labels and descriptions; intents stay in the card record.
          options: (input.options ?? []).map(({ label, description }) => ({ label, description })),
          allowCustomAnswer: true,
          required: true,
        },
      ],
    },
  });
});

/**
 * Runs before upstream reads a response to a decision card. A card taken down unanswered
 * (withdrawn, expired, replaced) refuses a late answer from a stale window or the phone with why,
 * instead of upstream's bare "not pending"; a dismissal is recorded on the card.
 */
export const respond = Effect.fn("WorkItems.respond")(function* (command: RuntimeRequestRespond) {
  if (!isDecisionRequestId(command.requestId)) return;
  const card = yield* WorkItems.decisionCard(command.requestId);
  const late = typeof command.answers?.decision === "string" ? command.answers.decision.trim() : "";
  if (card?.state === "superseded" && late !== "") {
    return yield* Effect.fail(yield* WorkItems.lateAnswer(card, late));
  }
  if (card !== undefined && WITHDRAWN_STATES.has(card.state)) {
    return yield* Effect.fail(Rules.withdrawnAnswer(card));
  }
  if (command.decision === "cancel" || command.decision === "decline") {
    yield* WorkItems.respondToCard(command.requestId, "dismissed");
  }
});

/**
 * Which pending requests settling a thread cancels: all but work-item cards, which wait on the
 * Work page until William answers them, whether or not their thread is settled.
 */
export const cancelledBySettle = (request: { readonly id: string }) =>
  !isDecisionRequestId(request.id);

/**
 * A decision answer goes back as a queued follow-up, with the replay-safe close of its revision; an
 * answer to a changed item goes back flagged and leaves it open. A chat answer's `chatSource` goes
 * on the card's history and under the answer. Other questions: undefined.
 */
export const answer = Effect.fn("WorkItems.answer")(function* (
  command: RuntimeRequestRespond,
  answers: Readonly<Record<string, unknown>> | undefined,
  effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
) {
  const decision = parseDecisionRequestId(command.requestId);
  if (decision === undefined) return undefined;
  const answer = typeof answers?.decision === "string" ? answers.decision.trim() : "";
  if (answer === "") return yield* Effect.fail("Enter a decision before sending.");
  const chatSource = answers?.[CHAT_SOURCE_KEY];
  const source = typeof chatSource === "string" && chatSource !== "" ? chatSource : undefined;
  const text = source === undefined ? answer : `${answer}\n\n${source}`;
  const item = yield* WorkItems.findDecisionItem(command.threadId, decision.itemId).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (item === undefined) {
    return yield* Effect.fail(
      `Work item ${decision.itemId} is no longer in this thread, so this answer can't be delivered.`,
    );
  }
  // Atomic with a withdrawal from outside the thread lock: one of the two wins.
  const withdrawn = yield* WorkItems.respondToCard(command.requestId, "answered", source);
  if (withdrawn !== undefined) return yield* Effect.fail(Rules.withdrawnAnswer(withdrawn));
  const followUp = {
    dispatchMode: { type: "queue_after_active" } as const,
    explicitQueue: true as const,
  };
  if (item.revision !== decision.revision) {
    return { ...followUp, text: `${changedItemNote(item)}\n\n${text}` };
  }
  // Later, a question back, an unfinished do step, or feedback on a review or go card keeps the
  // item waiting (`Rules.answerOutcome`). A click names its option's index, whose declared intent
  // decides; typed words, even a label's, are read as words.
  const card = yield* WorkItems.decisionCard(command.requestId);
  const intent = Rules.clickedIntent(answer, answers?.[DECISION_CHOICE_KEY], card?.options ?? []);
  const outcome = yield* WorkItems.answerOutcome(answer, item.needs, intent);
  const held = Rules.heldAnswerNote(item.ref, outcome);
  if (held !== undefined) {
    yield* WorkItems.holdAsk(command.threadId, item.id, answer, outcome);
    return { ...followUp, text: `${text}\n\n${held}` };
  }
  const close: PendingOrchestrationEffectV2 = {
    id: `effect:${command.commandId}:decision.close:${command.requestId}`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "decision.close", decision, answer },
  };
  yield* Ref.update(effects, (existing) => [...existing, close]);
  return { ...followUp, text };
});

const queuedMessage = (projection: WakeProjection, run: OrchestrationV2Run) =>
  projection.messages.find((candidate) => candidate.id === run.userMessageId);

/** Upstream's stale-wake check, plus: a work-item wake none of whose items is still current. */
export const orStaleWake =
  (isStale: (projection: WakeProjection, run: OrchestrationV2Run) => boolean) =>
  (projection: WakeProjection, run: OrchestrationV2Run) => {
    const message = queuedMessage(projection, run);
    return (
      (message !== undefined &&
        WorkItems.renderWakeMessage(projection.thread.id, message.id) === "stale") ||
      isStale(projection, run)
    );
  };

/** Upstream's current-wake rebuild, plus: a work-item wake re-rendered from its current items. */
export const orCurrentWake =
  (
    current: (
      projection: WakeProjection,
      run: OrchestrationV2Run,
    ) => OrchestrationV2ConversationMessage | undefined,
  ) =>
  (projection: WakeProjection, run: OrchestrationV2Run) => {
    const message = queuedMessage(projection, run);
    const wake =
      message === undefined
        ? undefined
        : WorkItems.renderWakeMessage(projection.thread.id, message.id);
    if (message === undefined || wake === undefined) return current(projection, run);
    if (wake === "stale" || (wake.text === message.text && !wake.narrowed)) return undefined;
    WorkItems.narrowWakeMessage(message.id, wake.items);
    return { ...message, text: wake.text, notification: wake.notification };
  };

/** A work-item wake whose items all changed while it waited for the thread lock. */
export const isStaleWake = (command: MessageDispatch) =>
  WorkItems.renderWakeMessage(command.threadId, command.messageId) === "stale";

/** A work-item wake re-rendered under the thread lock; any other message as it is. */
export const refreshWake = (command: MessageDispatch): MessageDispatch => {
  const wake = WorkItems.renderWakeMessage(command.threadId, command.messageId);
  if (wake === undefined || wake === "stale") return command;
  if (wake.narrowed) WorkItems.narrowWakeMessage(command.messageId, wake.items);
  return { ...command, text: wake.text, notification: wake.notification };
};
