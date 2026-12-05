import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as Rules from "./rules.ts";
import { WorkItemsToolkit } from "./tools.ts";
import * as WorkItems from "./WorkItems.ts";

const toToolItem = Rules.presentItem;

const parseWakeAt = (value: string | undefined) => {
  const parsed = Rules.parseWakeAt(value);
  return parsed.ok
    ? Effect.succeed(parsed.value)
    : Effect.fail(new OrchestratorMcpFailure({ code: parsed.code, message: parsed.message }));
};

const callerThreadId = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Work items")),
  Effect.map((scope) => String(scope.thread.threadId)),
);

export const layer = McpToolAccess.toLayer(WorkItemsToolkit, {
  item_add: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerThreadId;
      const wakeAt = yield* parseWakeAt(input.wakeAt);
      const item = yield* WorkItems.addItem(caller, {
        title: input.title,
        ownerThreadId: input.ownerThreadId,
        status: input.status,
        links: input.links,
        note: input.note,
        wakeAt: wakeAt ?? undefined,
      });
      return toToolItem(item);
    }),
  ),
  item_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerThreadId;
      const wakeAt = yield* parseWakeAt(input.wakeAt);
      const item = yield* WorkItems.updateItem(caller, input.item, {
        title: input.title,
        status: input.status,
        links: input.links,
        note: input.note === undefined ? undefined : input.note.trim() === "" ? null : input.note,
        wakeAt,
      });
      return toToolItem(item);
    }),
  ),
  item_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerThreadId;
      const items = yield* WorkItems.listItems(
        input.threadId ?? caller,
        input.includeClosed === true,
      );
      return { items: items.map(toToolItem) };
    }),
  ),
});
