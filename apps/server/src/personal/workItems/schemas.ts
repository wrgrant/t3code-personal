/**
 * Work-item shapes that ride through upstream orchestration without a contracts change. A leaf
 * module: upstream's effect outbox imports it while its own module graph is still loading.
 */
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { OPTION_INTENTS, WORK_ITEM_NEEDS } from "./needs.ts";

export const WorkItemDecisionRef = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
});
export type WorkItemDecisionRef = typeof WorkItemDecisionRef.Type;

/**
 * The replay-safe effect that settles the decided revision once its answer has committed, with
 * William's words to record on the item (absent on an effect queued before answers were recorded).
 */
export const DecisionCloseRequest = Schema.Struct({
  type: Schema.Literal("decision.close"),
  decision: WorkItemDecisionRef,
  answer: Schema.optional(Schema.String),
});

export const WorkItemWakeReason = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("assigned"), from: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("due"), wakeVersion: Schema.optional(NonNegativeInt) }),
  Schema.Struct({ kind: Schema.Literal("done"), ownerThreadId: TrimmedNonEmptyString }),
  /** A routine agent note (`personal/agentDelivery`); its text lives in the note store. */
  Schema.Struct({ kind: Schema.Literal("note"), eventId: TrimmedNonEmptyString }),
  /** William answered a card a newer one had replaced: told to its owner, once, for that ask. */
  Schema.Struct({ kind: Schema.Literal("late_answer"), requestId: TrimmedNonEmptyString }),
  /** An assignment its owner dropped, handed back to the requester to replan. */
  Schema.Struct({ kind: Schema.Literal("dropped"), ownerThreadId: TrimmedNonEmptyString }),
]);
export type WorkItemWakeReason = typeof WorkItemWakeReason.Type;

/**
 * The contract's wake reasons have no event kind, and contracts stay upstream's. An event rides as
 * an assignment from `event:<kind>`, which no thread id or requester name starts with.
 */
export const EVENT_SOURCE = "event:";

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

/** What a card can carry beside its question. `text` is never cut; the tool refuses past `text`. */
export const CARD_ATTACHMENT_LIMITS = { text: 100_000, title: 120, open: 6, label: 60 } as const;

const OpenLink = Schema.Struct({
  target: TrimmedNonEmptyString.annotate({
    description: "An http(s) URL or an absolute file path.",
  }),
  label: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: 'A few words, such as "DNS records".' }),
  ),
});

/** What `t3_request_decision` takes as `attachment`: one page, image or text, plus Open links. */
export const CardAttachmentInput = Schema.Struct({
  page: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "An html_render attachmentId, or an absolute .html file path (full-access threads), for a chart, mockup or preview.",
    }),
  ),
  image: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Absolute path to a PNG, JPEG, GIF or WebP image (full-access threads), such as a screenshot or graph.",
    }),
  ),
  text: Schema.optional(
    Schema.String.annotate({
      description: `Verbatim text, such as the post to approve, shown in full and never cut (up to ${CARD_ATTACHMENT_LIMITS.text} characters).`,
    }),
  ),
  title: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: "A few words naming the page, image or text." }),
  ),
  open: Schema.optional(
    Schema.Array(OpenLink).annotate({
      description: `Up to ${CARD_ATTACHMENT_LIMITS.open} links shown as Open buttons on the card, such as the settings page an action needs.`,
    }),
  ),
}).annotate({
  description:
    "The thing being decided, shown inside the card: one of page, image or text, plus optional open links. Pass it whenever the decision is about something the user has to see.",
});
export type CardAttachmentInput = typeof CardAttachmentInput.Type;

/** A card's attachment as stored and shown: files copied into the attachment store, by id. */
export const CardAttachment = Schema.Struct({
  title: Schema.optional(Schema.String),
  page: Schema.optional(TrimmedNonEmptyString),
  image: Schema.optional(TrimmedNonEmptyString),
  text: Schema.optional(Schema.String),
  open: Schema.optional(
    Schema.Array(Schema.Struct({ target: TrimmedNonEmptyString, label: TrimmedNonEmptyString })),
  ),
});
export type CardAttachment = typeof CardAttachment.Type;

/** Absent only on a card opened before cards said what they need. */
const NeedsLiteral = Schema.Literals(WORK_ITEM_NEEDS);

const OptionIntent = Schema.Literals(OPTION_INTENTS).annotate({
  description:
    "What clicking this option means on a review or go card, required there: `approve` closes the item on this option's scope, `decline` closes it unchanged (such as Keep current), `changes` is feedback that keeps it waiting, `later` puts the ask off. A label alone never approves. Ignored on input and do cards.",
});

export const WorkItemDecisionInput = Schema.Struct({
  item: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  needs: Schema.optional(NeedsLiteral),
  due: Schema.optional(Schema.String),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.question)),
  recommendation: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.recommendation)),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.label)),
        description: TrimmedNonEmptyString.check(Schema.isMaxLength(DECISION_LIMITS.description)),
        intent: Schema.optional(OptionIntent),
      }),
    ).check(Schema.isMaxLength(DECISION_LIMITS.options)),
  ),
  expiresAt: Schema.optional(Schema.String),
  attachment: Schema.optional(CardAttachment),
  /** The item revision the asker read; a refresh of a since-changed item is refused. */
  expectedRevision: Schema.optional(NonNegativeInt),
  /** What a material change changed: the card moves to a new revision that needs a new answer. */
  changed: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});
export type WorkItemDecisionInput = typeof WorkItemDecisionInput.Type;

/** What `t3_request_decision` accepts: the card's fields with no length limits. */
export const WorkItemDecisionToolInput = Schema.Struct({
  item: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  needs: NeedsLiteral.annotate({
    description:
      "What the user must do (see the description). `review` and `do` need `attachment`.",
  }),
  due: Schema.optional(
    Schema.String.annotate({ description: "ISO 8601 date the answer is needed by." }),
  ),
  question: TrimmedNonEmptyString,
  recommendation: TrimmedNonEmptyString,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString,
        description: TrimmedNonEmptyString,
        intent: Schema.optional(OptionIntent),
      }),
    ),
  ),
  expiresAt: Schema.optional(
    Schema.String.annotate({
      description:
        "ISO 8601 time the question stops mattering, such as the end of a decision window. The card then withdraws itself and you wake to re-ask or decide without the answer.",
    }),
  ),
  attachment: Schema.optional(CardAttachmentInput),
  expectedRevision: Schema.optional(
    NonNegativeInt.annotate({
      description:
        "The item's revision when you read it (item_list `revision`). Pass it to refresh an open card: if anything changed the item since, the refresh is refused so you can read it again.",
    }),
  ),
  changed: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        'Required when a refresh changes what William would approve (the options, their intents, or the kind of ask): what changed, in a few words ("adds the shortcut button"). The card moves to a new revision showing it, and needs a new answer; his answer to the old card approves nothing on the new one. Without it, a refresh with the same options amends the card in place, quietly.',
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
export const fitDecisionInput = (
  input: Omit<WorkItemDecisionToolInput, "needs"> & {
    readonly needs?: WorkItemDecisionInput["needs"];
  },
): WorkItemDecisionInput => {
  const options = input.options ?? [];
  const kept = options.slice(0, DECISION_LIMITS.options);
  const extra = options.slice(DECISION_LIMITS.options);
  const recommendation =
    extra.length === 0
      ? input.recommendation
      : `${input.recommendation}\n\nMore options: ${extra.map((option) => option.label).join("; ")}.`;
  return {
    item: input.item,
    ...(input.needs === undefined ? {} : { needs: input.needs }),
    ...(input.due === undefined ? {} : { due: input.due }),
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
    ...(input.changed === undefined ? {} : { changed: fitText(input.changed, 300) }),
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
            return {
              label,
              description: fitText(description, DECISION_LIMITS.description),
              ...(option.intent === undefined ? {} : { intent: option.intent }),
            };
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

/**
 * The answer key `t3_record_answer` adds beside `decision`: the line saying William gave this answer
 * in chat, and where. The answer hook puts it on the card's history and under the owner's follow-up.
 */
export const CHAT_SOURCE_KEY = "chatSource";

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
