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

/** The card's limits. The tool takes longer text and fits it (`fitDecisionInput`). */
export const DECISION_LIMITS = {
  question: 1_000,
  recommendation: 2_000,
  label: 80,
  description: 400,
  options: 6,
} as const;

export const WorkItemDecisionInput = Schema.Struct({
  item: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.question)),
  recommendation: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.recommendation)),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.label)),
        description: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.description)),
      }),
    ).check(Schema.isMaxLength(DECISION_LIMITS.options)),
  ),
  expiresAt: Schema.optional(Schema.String),
});
export type WorkItemDecisionInput = typeof WorkItemDecisionInput.Type;

/** What `t3_request_decision` accepts: the card's fields with no length limits. */
export const WorkItemDecisionToolInput = Schema.Struct({
  item: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  question: TrimmedNonEmptyString,
  recommendation: TrimmedNonEmptyString,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ label: TrimmedNonEmptyString, description: TrimmedNonEmptyString }),
    ),
  ),
  expiresAt: Schema.optional(
    Schema.String.annotate({
      description:
        "ISO 8601 time the question stops mattering, such as the end of a decision window. The card then withdraws itself and you wake to re-ask or decide without the answer.",
    }),
  ),
});
export type WorkItemDecisionToolInput = typeof WorkItemDecisionToolInput.Type;

/** `text` cut to `max` characters, ending in "…" when cut. */
export const fitText = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length <= max
    ? text
    : `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
};

/**
 * Fits a decision to the card's limits rather than losing it: long text is cut with "…", a cut
 * label keeps its full text at the head of its description, and options past the sixth move into
 * the recommendation.
 */
export const fitDecisionInput = (input: WorkItemDecisionToolInput): WorkItemDecisionInput => {
  const options = input.options ?? [];
  const kept = options.slice(0, DECISION_LIMITS.options);
  const extra = options.slice(DECISION_LIMITS.options);
  const recommendation =
    extra.length === 0
      ? input.recommendation
      : `${input.recommendation}\n\nMore options: ${extra.map((option) => option.label).join("; ")}.`;
  return {
    item: input.item,
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    question: fitText(input.question, DECISION_LIMITS.question),
    recommendation: fitText(recommendation, DECISION_LIMITS.recommendation),
    ...(input.options === undefined
      ? {}
      : {
          options: kept.map((option) => {
            const label = fitText(option.label, DECISION_LIMITS.label);
            const description =
              label === option.label
                ? option.description
                : `${option.label}: ${option.description}`;
            return { label, description: fitText(description, DECISION_LIMITS.description) };
          }),
        }),
  };
};

/** The `extension.dispatch` payload that opens a decision card. */
export const DecisionOpenPayload = Schema.Struct({
  kind: Schema.Literal("work-item.decision.open"),
  ...WorkItemDecisionInput.fields,
});

/** The `extension.dispatch` payload that takes down a card the item store has closed. */
export const DecisionClosePayload = Schema.Struct({
  kind: Schema.Literal("work-item.decision.close"),
  requestId: TrimmedNonEmptyString,
});

export const DecisionPayload = Schema.Union([DecisionOpenPayload, DecisionClosePayload]);

/** The JSON an `extension.dispatch` carries to open a decision card. */
const encodeDecisionOpen = Schema.encodeSync(Schema.toCodecJson(DecisionOpenPayload));
export const decisionOpenPayload = (input: WorkItemDecisionInput) =>
  encodeDecisionOpen({ kind: "work-item.decision.open", ...input });

const encodeDecisionClose = Schema.encodeSync(Schema.toCodecJson(DecisionClosePayload));
export const decisionClosePayload = (requestId: string) =>
  encodeDecisionClose({ kind: "work-item.decision.close", requestId });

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

/** The answer's lead sentence when its item changed after the card was raised. */
const CHANGED_ITEM = "The item is now at revision ";
export const changedItemNote = (item: { readonly revision: number; readonly status: string }) =>
  `${CHANGED_ITEM}${item.revision}, status "${item.status}": it changed after the card was raised, so it was not closed. Set its status yourself.`;

/**
 * What the provider reads for a decision answer: which revision it decides, then the answer. An
 * answer to a changed item keeps that first sentence and adds the item's current revision as the
 * second, so a reader that parses the first sentence still finds it.
 */
export const decisionAnswerText = (messageId: string, text: string) => {
  const decision = parseDecisionAnswerMessageId(messageId);
  if (decision === undefined) return text;
  const lead = `Work-item decision for ${decision.itemId}, revision ${decision.revision}.`;
  return `${lead}${text.startsWith(CHANGED_ITEM) ? " " : "\n\n"}${text}`;
};

/** Work-item wake messages carry this id prefix; their item references live in the item store. */
export const WAKE_MESSAGE_PREFIX = "personal-work-item-batch-message:";
export const isWakeMessageId = (id: string) => id.startsWith(WAKE_MESSAGE_PREFIX);
