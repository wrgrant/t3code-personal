import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { dispatchFailure, newCommandId, readThread } from "../../mcp/threadAccess.ts";
import * as Rules from "./rules.ts";
import { decisionOpenPayload, fitDecisionInput } from "./schemas.ts";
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
  // Opens the card through upstream's extension command, under the thread's lock and receipts.
  t3_request_decision: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threads, projection } = yield* readThread();
        const result = yield* threads
          .dispatch({
            type: "extension.dispatch",
            commandId: yield* newCommandId(),
            threadId: projection.thread.id,
            payload: decisionOpenPayload(fitDecisionInput(input)),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
  ),
  item_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerThreadId;
      const items = yield* WorkItems.listItemsFor(
        input.threadId ?? caller,
        input.includeClosed === true,
      );
      return { items: items.map(toToolItem) };
    }),
  ),
});
