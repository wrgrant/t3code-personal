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
  changedItemNote,
  decisionRequestId,
  DecisionOpenPayload,
  isDecisionRequestId,
  isWakeMessageId,
  parseDecisionRequestId,
} from "./schemas.ts";
import * as WorkItems from "./WorkItems.ts";

export { decisionAnswerText, isDecisionRequestId, isWakeMessageId } from "./schemas.ts";
export { withTurnContext } from "./WorkItems.ts";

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

const decodeDecisionOpen = Schema.decodeUnknownEffect(DecisionOpenPayload);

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

/** Closes an open card without an answer: a newer card for the same item replaced it. */
const supersede = Effect.fn("WorkItems.supersede")(function* <E>(
  threadId: ThreadId,
  { request, node, item }: ProjectionRuntimeResponseContext,
  occurredAt: DateTime.Utc,
  emit: Emit<E>,
) {
  if (request === undefined) return;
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
});

/**
 * Plans a work-item decision card: a non-blocking message-mode question whose request id names its
 * item and revision. One open card per item: a newer revision supersedes older open cards, and the
 * same revision replaces (or reopens) its card in place.
 */
export const plan = Effect.fn("WorkItems.plan")(function* <E>(
  command: ExtensionDispatch,
  projectionStore: Pick<
    ProjectionStoreV2Shape,
    "getThread" | "getRuntimeResponseContext" | "getNextTurnItemOrdinal"
  >,
  emit: Emit<E>,
) {
  const input = yield* decodeDecisionOpen(command.payload).pipe(
    Effect.mapError(() => "The decision card's fields are not valid."),
  );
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
  const item = yield* WorkItems.getDecisionItem(threadId, input.item).pipe(
    Effect.mapError((failure) => failure.message),
  );
  const requestId = RuntimeRequestId.make(
    decisionRequestId({ itemId: item.id, revision: item.revision }),
  );
  const occurredAt = yield* DateTime.now;
  // Older revisions' cards: every one still open is superseded by this one.
  for (let revision = item.revision - 1; revision >= 0; revision -= 1) {
    const older = yield* projectionStore.getRuntimeResponseContext(
      threadId,
      RuntimeRequestId.make(decisionRequestId({ itemId: item.id, revision })),
    );
    if (older.request?.status === "pending") yield* supersede(threadId, older, occurredAt, emit);
  }
  const existing = yield* projectionStore.getRuntimeResponseContext(threadId, requestId);
  const existingItem = existing.item?.type === "user_input_request" ? existing.item : undefined;
  if (existingItem?.questionAnswer !== undefined) {
    return yield* Effect.fail(
      `${item.ref} was just decided; its answer is on its way to this thread.`,
    );
  }

  const nodeId = existing.request?.nodeId ?? NodeId.make(`node:${requestId}`);
  const common = { threadId, nodeId, occurredAt };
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
      ordinal: existingItem?.ordinal ?? (yield* projectionStore.getNextTurnItemOrdinal(threadId)),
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
          question: `${input.question}\n\n${input.recommendation}`,
          options: input.options ?? [],
          allowCustomAnswer: true,
          required: true,
        },
      ],
    },
  });
});

/**
 * A decision answer goes back as a queued follow-up. At the card's revision it queues the
 * replay-safe close of that revision, committed with the answer; after a change it goes back led by
 * the item's current revision and leaves the item open. Other questions: undefined.
 */
export const answer = Effect.fn("WorkItems.answer")(function* (
  command: RuntimeRequestRespond,
  answers: Readonly<Record<string, unknown>> | undefined,
  effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
) {
  const decision = parseDecisionRequestId(command.requestId);
  if (decision === undefined) return undefined;
  const text = typeof answers?.decision === "string" ? answers.decision.trim() : "";
  if (text === "") return yield* Effect.fail("Enter a decision before sending.");
  const item = yield* WorkItems.findDecisionItem(command.threadId, decision.itemId).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (item === undefined) {
    return yield* Effect.fail(
      `Work item ${decision.itemId} is no longer in this thread, so this answer can't be delivered.`,
    );
  }
  const followUp = {
    dispatchMode: { type: "queue_after_active" } as const,
    explicitQueue: true as const,
  };
  if (item.revision !== decision.revision) {
    return { ...followUp, text: `${changedItemNote(item)}\n\n${text}` };
  }
  const close: PendingOrchestrationEffectV2 = {
    id: `effect:${command.commandId}:decision.close:${command.requestId}`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "decision.close", decision },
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
