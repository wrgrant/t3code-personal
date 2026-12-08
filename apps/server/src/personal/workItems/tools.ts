import { NonNegativeInt, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { WorkItemDecisionToolInput } from "./schemas.ts";
import { WORK_ITEM_STATUSES } from "./WorkItemStore.ts";

const Status = Schema.Literals(WORK_ITEM_STATUSES).annotate({
  description:
    "`worker on it` (someone is working), `waiting on William` (needs his decision or review), `blocked`, `done`, `dropped`.",
});

const Links = Schema.Struct({
  prUrl: Schema.optionalKey(Schema.String),
  workerThreadId: Schema.optionalKey(
    Schema.String.annotate({ description: "The thread doing the work." }),
  ),
  urls: Schema.optionalKey(Schema.Array(Schema.String)),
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
  wakeAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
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
      "Add a work item (a PR, deliverable, research or decision in flight) to this thread's list, which William sees above the composer and you get back every turn as W1, W2. With `ownerThreadId`, assign it to that thread's agent instead: it wakes with the item, and you wake when it is done.",
    parameters: Schema.Struct({
      title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      status: Schema.optionalKey(Status),
      ownerThreadId: Schema.optionalKey(Schema.String),
      links: Schema.optionalKey(Links),
      note: Schema.optionalKey(
        Schema.String.annotate({ description: "Context or draft text for the item." }),
      ),
      wakeAt: Schema.optionalKey(WakeAt),
    }),
    success: Item,
  }),
);

const ItemUpdateTool = thread(
  Tool.make("item_update", {
    ...shared,
    description:
      "Update a work item by ref (W2, in this thread) or id: status, title, links (merged), note, or wakeAt. Mark it `done` or `dropped` to close it. Pass an empty `note` or `wakeAt` to clear it.",
    parameters: Schema.Struct({
      item: Schema.String.annotate({ description: "Ref such as W2, or the item id." }),
      status: Schema.optionalKey(Status),
      title: Schema.optionalKey(Schema.String),
      links: Schema.optionalKey(Links),
      note: Schema.optionalKey(Schema.String),
      wakeAt: Schema.optionalKey(WakeAt),
    }),
    success: Item,
  }),
);

const ItemListTool = thread(
  Tool.make("item_list", {
    ...shared,
    description:
      "List this thread's open work items, or another thread's with `threadId`. `includeClosed` adds done and dropped ones.",
    parameters: Schema.Struct({
      threadId: Schema.optionalKey(Schema.String),
      includeClosed: Schema.optionalKey(Schema.Boolean),
    }),
    success: Schema.Struct({ items: Schema.Array(Item) }),
  }).annotate(Tool.Readonly, true),
);

// Not marked always-loaded: the agent reaches for it only when an item needs William's call.
const RequestDecisionTool = Tool.make("t3_request_decision", {
  ...shared,
  dependencies: [...shared.dependencies, SecureRandom.SecureRandom],
  description:
    "Ask the user to decide a work item in this thread. The card stays open while turns continue, and an item has one card: asking again replaces its open card. Give the question, your recommendation, and up to 6 optional choices. The card fits longer text rather than failing: the question to 1000 characters, the recommendation to 2000, a choice's label to 80 (a cut label's full text moves into its description) and its description to 400, each ending in \"…\" when cut; choices past the sixth are listed in the recommendation. The user's answer returns as a queued follow-up and closes that revision of the item. If the item changed after the card was raised, the answer still arrives, says so, and leaves the item's status to you.",
  parameters: WorkItemDecisionToolInput,
  success: Schema.Struct({ sequence: NonNegativeInt }),
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WorkItemsToolkit = Toolkit.make(
  ItemAddTool,
  ItemUpdateTool,
  ItemListTool,
  RequestDecisionTool,
);
