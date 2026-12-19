import { NonNegativeInt, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ServerConfig from "../../config.ts";
import * as HtmlRender from "../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { WorkItemDecisionToolInput } from "./schemas.ts";
import {
  DEPENDENCY_KINDS,
  PROOF_SCOPES,
  VAULT_REF_KINDS,
  WORK_ITEM_STATUSES,
} from "./WorkItemStore.ts";

const Status = Schema.Literals(WORK_ITEM_STATUSES).annotate({
  description:
    "From whose point of view: `worker on it` (the owner agent or its worker is doing it), `blocked` (waiting for something else; needs `blockedOn`), `done`, `dropped`. `waiting on William` is set by t3_request_decision.",
});

const Dependency = Schema.Struct({
  kind: Schema.Literals(DEPENDENCY_KINDS),
  ref: Schema.String,
  expect: Schema.optionalKey(
    Schema.String.annotate({
      description: 'For a person or event: the outcome expected, such as "a secure upload link".',
    }),
  ),
});

const BlockedOn = Schema.Array(Dependency).annotate({
  description:
    "What a `blocked` item waits on, required to block it: `item` (an item id, or W12 in this thread; resolves when it is done), `card` (an item whose decision card must be answered), `pr` (a pull request URL that must merge), `date` (an ISO time; also becomes wakeAt), `event` (what must happen, in words), `person` (who you wait for; add `expect`). When every item, card and pr dependency resolves, you wake once; a dropped dependency wakes you to replan. A person or event dependency needs a future `wakeAt`: the next follow-up, separate from `deadline` (pass `noCheckDate: true` when there is honestly no date; it shows in your review instead). Nothing chases anyone automatically.",
});

const Deadline = Schema.String.annotate({
  description:
    "The item's own deadline (ISO date), kept apart from wakeAt (the next check) and a card's due date. \"\" clears it on update.",
});

const NoCheckDate = Schema.Boolean.annotate({
  description:
    "Block on a person or event with no follow-up date, because there is honestly none to give.",
});

const VaultRefs = Schema.Array(
  Schema.Struct({ kind: Schema.Literals(VAULT_REF_KINDS), ref: Schema.String }),
).annotate({
  description:
    "The vault project, area of focus or goal this item serves, as references only: a vault path or gtd-id (p-jrcdnk). Optional; on update it replaces the list, and [] unlinks it.",
});

const NextActionParam = Schema.String.annotate({
  description:
    'Your next concrete step on an active item, in a few words ("Run the sync, then stage slot b"); or the ref or id of another item that is that step; or "title" when the title already says it. You see it every turn and in this item\'s wakes, so it survives a restart or compaction. "" clears it.',
});

const PresentedDependency = Schema.Struct({
  kind: Schema.String,
  ref: Schema.String,
  expect: Schema.optionalKey(Schema.String),
  resolvedAt: Schema.optionalKey(Schema.String),
});

const Links = Schema.Struct({
  prUrl: Schema.optionalKey(Schema.String),
  workerThreadId: Schema.optionalKey(
    Schema.String.annotate({ description: "The thread doing the work." }),
  ),
  urls: Schema.optionalKey(Schema.Array(Schema.String)),
  resumes: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "On item_add: the id of a dropped (paused) item this one picks back up, so its history stays linked.",
    }),
  ),
});

const WakeAt = Schema.String.annotate({
  description:
    "ISO 8601 time to wake the owner thread with this item, such as 2026-12-05T15:00:00-08:00.",
});

const Item = Schema.Struct({
  id: Schema.String,
  ref: Schema.String,
  ownerThreadId: Schema.String,
  requester: Schema.String,
  title: Schema.String,
  status: Schema.String,
  links: Links,
  note: Schema.optionalKey(Schema.String),
  blockedOn: Schema.optionalKey(Schema.Array(PresentedDependency)),
  result: Schema.optionalKey(
    Schema.Struct({
      text: Schema.String,
      proven: Schema.optionalKey(Schema.String),
      evidence: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Rules an item from before them breaks, such as `blocked without blockedOn`. */
  flags: Schema.optionalKey(Schema.Array(Schema.String)),
  wakeAt: Schema.optionalKey(Schema.String),
  deadline: Schema.optionalKey(Schema.String),
  eventId: Schema.optionalKey(Schema.String),
  /** The owner's next step on an open item. */
  nextAction: Schema.optionalKey(Schema.String),
  vaultRefs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ kind: Schema.String, ref: Schema.String })),
  ),
  /** On an assignment: whether its owner has acted on it yet (delivery alone isn't). */
  uptake: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
  /** Bumped by every change; `t3_request_decision` `expectedRevision` checks it. */
  revision: Schema.Number,
  /** With `query`: a link to the thread that owns the item, labelled with its title. */
  ownerThreadLink: Schema.optionalKey(Schema.String),
});

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const thread = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
    // Claude Code defers MCP tools; the per-turn state of play names these, so keep them loaded.
    .annotate(Tool.Meta, { "anthropic/alwaysLoad": true }) as T;

const ItemAddTool = thread(
  Tool.make("item_add", {
    ...shared,
    description:
      "Add a work item (a PR, deliverable, research or decision in flight) to this thread's list, which William sees above the composer and you get back every turn as W1, W2. With `ownerThreadId`, assign it to that thread's agent instead: it wakes with the item, and you wake when it is done. To ask William for something on an item, raise a t3_request_decision card on it.",
    parameters: Schema.Struct({
      title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      status: Schema.optionalKey(Status),
      ownerThreadId: Schema.optionalKey(Schema.String),
      links: Schema.optionalKey(Links),
      note: Schema.optionalKey(
        Schema.String.annotate({ description: "Context or draft text for the item." }),
      ),
      blockedOn: Schema.optionalKey(BlockedOn),
      noCheckDate: Schema.optionalKey(NoCheckDate),
      deadline: Schema.optionalKey(Deadline),
      wakeAt: Schema.optionalKey(WakeAt),
      vaultRefs: Schema.optionalKey(VaultRefs),
      nextAction: Schema.optionalKey(NextActionParam),
      eventId: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "Your stable id for this request when assigning work: the `messageId` t3_thread_send returned for the message that asked (the event id agent notes use; pass the same `clientRequestId` on a retry so it stays the same), or the job run it came from. Sending it again returns the same item and wakes no one twice; a different request with the same wording gets its own id. Use it for actions, never for FYIs.",
        }),
      ),
    }),
    success: Item,
  }),
);

const ItemUpdateTool = thread(
  Tool.make("item_update", {
    ...shared,
    description:
      "Update a work item by ref (W2, in this thread) or id: status, title, links (merged), note, nextAction, blockedOn (replaces the list) or wakeAt. Keep `nextAction` on an active item whose next step isn't its title. Blocking an item needs `blockedOn`; closing a deliverable as done needs `result`, `proven` and `evidence`. Mark it `done` or `dropped` to close it. T3 has no Someday status: to pause a job, drop it with `result` saying where the idea now lives in the vault (the Someday/Maybe list or the project note, also as `vaultRefs`); pick it up later by reopening it (same id and history) or with a new item whose `links.resumes` names it. Pass an empty `note` or `wakeAt` to clear it. To ask William for something, raise a t3_request_decision card on the item.",
    parameters: Schema.Struct({
      item: Schema.String.annotate({ description: "Ref such as W2, or the item id." }),
      status: Schema.optionalKey(Status),
      title: Schema.optionalKey(Schema.String),
      links: Schema.optionalKey(Links),
      note: Schema.optionalKey(Schema.String),
      blockedOn: Schema.optionalKey(BlockedOn),
      noCheckDate: Schema.optionalKey(NoCheckDate),
      deadline: Schema.optionalKey(Deadline),
      vaultRefs: Schema.optionalKey(VaultRefs),
      nextAction: Schema.optionalKey(NextActionParam),
      wakeAt: Schema.optionalKey(WakeAt),
      result: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "What came of it, in a sentence, sent with the close to the thread that asked. Closing a deliverable as done needs it with `proven` and `evidence`. Dropping an item another thread assigned needs it too: why, so that thread can replan (a drop is never reported as done).",
        }),
      ),
      proven: Schema.optionalKey(
        Schema.Literals(PROOF_SCOPES).annotate({
          description:
            "On a done close, how far it is proven: `verified` (a test or observation checked it), `built`, `staged`, `live` (seen in release), or `acknowledged` (nothing to prove, such as a simple reply). Claim only what you checked.",
        }),
      ),
      evidence: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "On a done close: the checkable observation or existing artifact (test command and outcome, build receipt, path, commit, URL). Not needed for `acknowledged`.",
        }),
      ),
    }),
    success: Item,
  }),
);

const ItemListTool = thread(
  Tool.make("item_list", {
    ...shared,
    description:
      "List this thread's open work items, or another thread's with `threadId`; `query` searches every thread's open items by title and note, and agent notes sent as routine or fyi; `vaultRef` lists every thread's open items linked to a vault project, area or goal (its path or gtd-id). `includeClosed` adds done and dropped ones. `health` is the owner's review: only the open items that need repair, each with `flags` (blocked without blockedOn, dependencies done but still blocked, waiting on a person or event with no date, a request not taken up, a wakeAt that never fired, or no next step); `threadId: \"*\"` reviews every owner. It changes nothing. `notes` lists the agent notes this thread (or `threadId`) was sent, newest first, in full.",
    parameters: Schema.Struct({
      threadId: Schema.optionalKey(Schema.String),
      query: Schema.optionalKey(Schema.String),
      vaultRef: Schema.optionalKey(Schema.String),
      health: Schema.optionalKey(Schema.Boolean),
      includeClosed: Schema.optionalKey(Schema.Boolean),
      notes: Schema.optionalKey(Schema.Boolean),
    }),
    success: Schema.Struct({
      items: Schema.Array(Item),
      /** With `query`: matching agent notes, newest first. */
      notes: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            eventId: Schema.String,
            threadId: Schema.String,
            from: Schema.NullOr(Schema.String),
            class: Schema.Literals(["routine", "fyi"]),
            text: Schema.String,
            at: Schema.String,
          }),
        ),
      ),
    }),
  }).annotate(Tool.Readonly, true),
);

// Not marked always-loaded: the agent reaches for it only when an item needs William's call.
const RequestDecisionTool = Tool.make("t3_request_decision", {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    SecureRandom.SecureRandom,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    HtmlRender.HtmlRender,
  ],
  description:
    "Ask the user to decide or do something on a work item in this thread; asking sets the item to `waiting on William` with `needs`: a step in another system is `do`, looking at an artifact is `review`, finished work that needs only a yes to ship, send or merge is `go`, otherwise `input`. Before raising a `do` card or re-asking after \"Later\", check live state to confirm the step isn't already done. Write the question as their next action, standing on its own: what to do, where, and with what values. The card stays open while turns continue. An item has one card. To refresh it, ask again with `expectedRevision` (the item's `revision` when you read it; a since-changed item is refused): the same options and kind of ask amend the open card in place, quietly; a change to what a click approves (options, intents, kind of ask) needs `changed`, which moves the item to a new revision and replaces the card with one that shows what changed and needs a new answer. William's answer to a replaced card comes to you once, for that earlier ask only, and approves nothing on the new card. Asking after the item changed otherwise replaces the card too. Give the question, your recommendation, up to 6 optional choices (on a `review` or `go` card each choice must carry an `intent`: `approve` for a scope William can ship, such as \"Ship both\" or \"Look alone\", `decline` for keeping things as they are, `changes` for a revision, `later` to put it off; the card is refused without them, since a label alone never approves), and an optional `expiresAt` when the question stops mattering (the card then withdraws itself and you wake to re-ask or decide without it). The card fits longer text rather than failing: the question to 1000 characters, the recommendation to 2000, a choice's label to 80 (a cut label's full text moves into its description) and its description to 400, each ending in \"…\" when cut; choices past the sixth are listed in the recommendation. The user's answer returns as a queued follow-up and closes that revision of the item, except that Later (you wake at the revisit time to ask again), a question back, on a `do` card anything but Done or a cancellation, and on a `review` or `go` card anything but a clicked `approve` or `decline` choice, a clear standalone yes (Yes, Approve, Ship it, Ship both, Go, Done, LGTM), a plain no (No, Reject, Keep current) or a cancellation leaves it waiting: the follow-up says so (other words, including a typed copy of a choice's label, are feedback, not approval), and you act on it and ask again with a new card. An approved or declined choice's follow-up is its label, so you know which scope was chosen. If the item changed after the card was raised, the answer still arrives, says so, and leaves the item's status to you. Use t3_withdraw_decision when the question no longer needs asking. Put the thing being decided in the card with `attachment`, never only earlier in the thread, which the user may not find: the post text verbatim as `text`, a chart or mockup as `page` (an html_render attachmentId or an .html path), a screenshot or graph as `image`, and pages the user needs to act on or check as `open` links.",
  parameters: WorkItemDecisionToolInput,
  success: Schema.Struct({ sequence: NonNegativeInt }),
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WITHDRAW_DECISION_DESCRIPTION =
  'Withdraw the open decision card on a work item in this thread when it no longer needs the user: the answer arrived elsewhere (they said it in chat, or another thread settled it), the question no longer applies, or you\'re about to change the item substantially. The card leaves their screen and phone, the thread shows one quiet row ("Withdrawn: <reason>"), nothing comes back to you, and the item\'s status stays as it is. A late click on the card shows that it was withdrawn and sends nothing. With no open card it returns "No open card for <item>", which is not an error. Re-asking with t3_request_decision replaces the open card, so there is no need to withdraw before re-asking. Closing an item (done or dropped) withdraws its card on its own.';

const WithdrawDecisionTool = Tool.make("t3_withdraw_decision", {
  ...shared,
  dependencies: [...shared.dependencies, SecureRandom.SecureRandom],
  description: WITHDRAW_DECISION_DESCRIPTION,
  parameters: Schema.Struct({
    item: Schema.String.annotate({ description: "Ref such as W2, or the item id." }),
    reason: Schema.optionalKey(
      Schema.String.annotate({
        description: 'A few words the thread shows, such as "settled in chat".',
      }),
    ),
  }),
  success: Schema.Struct({ withdrawn: Schema.Boolean, message: Schema.String }),
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// Not marked always-loaded: the agent reaches for it only when William answers an ask in chat.
const RecordAnswerTool = Tool.make("t3_record_answer", {
  ...shared,
  dependencies: [...shared.dependencies, SecureRandom.SecureRandom],
  description:
    "Record on an item's open decision card an answer William gave you in this chat, as if he had typed it on the card: the card closes and its owner wakes with the answer, marked as given in chat here; the item settles or stays waiting by the rules for typed words, never a choice's intent: on a review or go card only a clear yes approves, so an option he named (by its label or its place) is feedback unless his words are themselves a clear yes or no. Only an answer he actually gave, in his words or an option he named; never one you inferred. Leave anything he hasn't answered open.",
  parameters: Schema.Struct({
    item: Schema.String.annotate({
      description: "The item's id (from t3_list_decisions), or its ref in this thread.",
    }),
    answer: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "The option label he chose, or his answer as free text.",
    }),
    messageId: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "His message that gave the answer (t3_thread_read `messageId`); omit for his latest message here.",
      }),
    ),
  }),
  success: Schema.Struct({ recorded: Schema.String }),
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const OpenCard = Schema.Struct({
  item: Schema.String,
  itemId: Schema.String,
  title: Schema.optionalKey(Schema.String),
  threadId: Schema.String,
  question: Schema.String,
  raisedAt: Schema.String,
  expiresAt: Schema.optionalKey(Schema.String),
  age: Schema.String,
  /** `answerable` now, `deferred` by a future wake, or `stale` (an older revision's card). */
  state: Schema.String,
});

const WaitingWithoutCard = Schema.Struct({
  item: Schema.String,
  itemId: Schema.String,
  title: Schema.String,
  threadId: Schema.String,
  /** `deferred` (a future wake) or `awaiting owner` (no current card to answer). */
  state: Schema.String,
  wakeAt: Schema.optionalKey(Schema.String),
});

const ListDecisionsTool = Tool.make("t3_list_decisions", {
  ...shared,
  description:
    "List open decision cards (item, thread, question, raised at, expiresAt, age, state) in every thread, or one with `threadId`, in the order William should answer them: `answerable` cards first (current revision, no future wake; real deadlines first, then what unblocks most work, then oldest), then `deferred` (a future wake or snooze holds it, even past due), then `stale` (raised at an older revision: its owner re-asks or withdraws it). Only `answerable` cards are for William now. `waiting` lists waiting items with no card up. Check before asking so you don't raise a card another thread already has.",
  parameters: Schema.Struct({ threadId: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({
    cards: Schema.Array(OpenCard),
    waiting: Schema.Array(WaitingWithoutCard),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WorkItemsToolkit = Toolkit.make(
  ItemAddTool,
  ItemUpdateTool,
  ItemListTool,
  RequestDecisionTool,
  WithdrawDecisionTool,
  RecordAnswerTool,
  ListDecisionsTool,
);
