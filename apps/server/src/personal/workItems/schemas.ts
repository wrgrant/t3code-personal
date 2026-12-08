/**
 * Work-item shapes that ride through upstream orchestration without a contracts change. A leaf
 * module: upstream's effect outbox imports it while its own module graph is still loading.
 */
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const WorkItemDecisionRef = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
});
export type WorkItemDecisionRef = typeof WorkItemDecisionRef.Type;

/** The replay-safe effect that closes the decided revision once its answer has committed. */
export const DecisionCloseRequest = Schema.Struct({
  type: Schema.Literal("decision.close"),
  decision: WorkItemDecisionRef,
});

export const WorkItemWakeReason = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("assigned"), from: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("due"), wakeVersion: Schema.optional(NonNegativeInt) }),
  Schema.Struct({ kind: Schema.Literal("done"), ownerThreadId: TrimmedNonEmptyString }),
]);
export type WorkItemWakeReason = typeof WorkItemWakeReason.Type;

export const WorkItemWakeRef = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  reason: WorkItemWakeReason,
});
export type WorkItemWakeRef = typeof WorkItemWakeRef.Type;

export const WorkItemDecisionInput = Schema.Struct({
  item: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  recommendation: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
        description: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
      }),
    ).check(Schema.isMaxLength(6)),
  ),
});
export type WorkItemDecisionInput = typeof WorkItemDecisionInput.Type;

/** The `extension.dispatch` payload that opens a decision card. */
export const DecisionOpenPayload = Schema.Struct({
  kind: Schema.Literal("work-item.decision.open"),
  ...WorkItemDecisionInput.fields,
});

/** The JSON an `extension.dispatch` carries to open a decision card. */
const encodeDecisionOpen = Schema.encodeSync(Schema.toCodecJson(DecisionOpenPayload));
export const decisionOpenPayload = (input: WorkItemDecisionInput) =>
  encodeDecisionOpen({ kind: "work-item.decision.open", ...input });

/*
 * A decision's runtime request id names its item and revision, and the queued answer's message id
 * is upstream's `async-answer:<request id>`, so neither needs a field of its own.
 */
const DECISION_REQUEST = /^decision:([^:]+):(\d+)$/u;
const ANSWER_PREFIX = "async-answer:";

export const decisionRequestId = (ref: WorkItemDecisionRef) =>
  `decision:${ref.itemId}:${ref.revision}`;

export const parseDecisionRequestId = (id: string): WorkItemDecisionRef | undefined => {
  const match = DECISION_REQUEST.exec(id);
  return match === null ? undefined : { itemId: match[1]!, revision: Number(match[2]) };
};

export const isDecisionRequestId = (id: string) => parseDecisionRequestId(id) !== undefined;

export const parseDecisionAnswerMessageId = (id: string) =>
  id.startsWith(ANSWER_PREFIX) ? parseDecisionRequestId(id.slice(ANSWER_PREFIX.length)) : undefined;

/** What the provider reads for a decision answer: which revision it decides, then the answer. */
export const decisionAnswerText = (messageId: string, text: string) => {
  const decision = parseDecisionAnswerMessageId(messageId);
  return decision === undefined
    ? text
    : `Work-item decision for ${decision.itemId}, revision ${decision.revision}.\n\n${text}`;
};

/** Work-item wake messages carry this id prefix; their item references live in the item store. */
export const WAKE_MESSAGE_PREFIX = "personal-work-item-batch-message:";
export const isWakeMessageId = (id: string) => id.startsWith(WAKE_MESSAGE_PREFIX);
