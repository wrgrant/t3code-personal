import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { threadLinkFor } from "../../mcp/McpInvocationContext.ts";
import { dispatchFailure, loadCaller, newCommandId, readThread } from "../../mcp/threadAccess.ts";
import { resolveCardAttachment } from "./resolveCardAttachment.ts";
import * as Rules from "./rules.ts";
import type { AgentNote } from "./WorkItemStore.ts";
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

const SEARCH_LIMIT = 20;

const toToolNote = (note: AgentNote) => ({
  eventId: note.eventId,
  threadId: note.threadId,
  from: note.senderThreadId,
  class: note.class,
  text: note.text,
  at: DateTime.formatIso(DateTime.makeUnsafe(note.createdAt)),
});

/** Open items in every thread that match `query`, each with a link to the thread that owns it. */
const searchAcrossThreads = Effect.fn("WorkItems.searchAcrossThreads")(function* (
  search: { readonly query: string } | { readonly vaultRef: string },
) {
  const { scope, threads } = yield* loadCaller();
  const items = (
    "query" in search
      ? yield* WorkItems.searchOpenItems(search.query)
      : yield* WorkItems.itemsWithVaultRef(search.vaultRef)
  ).slice(0, SEARCH_LIMIT);
  return yield* Effect.forEach(items, (item) =>
    threads.getThreadShell(ThreadId.make(item.ownerThreadId)).pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((shell) => ({
        ...toToolItem(item),
        ownerThreadLink: threadLinkFor(
          scope,
          ThreadId.make(item.ownerThreadId),
          shell?.title ?? undefined,
        ),
      })),
    ),
  );
});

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
        blockedOn: input.blockedOn,
        wakeAt: wakeAt ?? undefined,
        deadline: input.deadline,
        noCheckDate: input.noCheckDate,
        eventId: input.eventId,
        vaultRefs: input.vaultRefs,
        nextAction: input.nextAction,
        strict: true,
      });
      return toToolItem(item);
    }),
  ),
  item_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* callerThreadId;
      const wakeAt = yield* parseWakeAt(input.wakeAt);
      const item = yield* WorkItems.updateItem(
        caller,
        input.item,
        {
          title: input.title,
          status: input.status,
          links: input.links,
          note: input.note === undefined ? undefined : input.note.trim() === "" ? null : input.note,
          blockedOn: input.blockedOn,
          wakeAt,
          ...(input.result === undefined &&
          input.proven === undefined &&
          input.evidence === undefined
            ? {}
            : {
                result: {
                  text: input.result ?? "",
                  ...(input.proven === undefined ? {} : { proven: input.proven }),
                  ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
                },
              }),
          ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
          ...(input.vaultRefs === undefined ? {} : { vaultRefs: input.vaultRefs }),
          ...(input.nextAction === undefined ? {} : { nextAction: input.nextAction }),
        },
        { strict: true, noCheckDate: input.noCheckDate, actor: caller },
      );
      return toToolItem(item);
    }),
  ),
  // Opens the card through upstream's extension command, under the thread's lock and receipts.
  t3_request_decision: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        if (input.expiresAt !== undefined) {
          const expiresAt = yield* parseWakeAt(input.expiresAt);
          if (expiresAt == null || expiresAt <= (yield* Clock.currentTimeMillis)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "expiresAt must be an ISO 8601 time in the future.",
            });
          }
        }
        const askProblem = Rules.checkAsk(input.needs, input.attachment, input.options);
        if (askProblem !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: askProblem,
          });
        }
        const due = Rules.parseDue(input.due);
        if (!due.ok) {
          return yield* new OrchestratorMcpFailure({ code: due.code, message: due.message });
        }
        const { threads, projection } = yield* readThread();
        const attachment =
          input.attachment === undefined
            ? undefined
            : yield* resolveCardAttachment(projection.thread.id, input.attachment);
        const result = yield* threads
          .dispatch({
            type: "extension.dispatch",
            commandId: yield* newCommandId(),
            threadId: projection.thread.id,
            payload: decisionOpenPayload({
              ...fitDecisionInput(input),
              ...(attachment === undefined ? {} : { attachment }),
            }),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
  ),
  // Same access as asking: the caller's own thread, which must be able to write.
  t3_withdraw_decision: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread();
        const result = yield* WorkItems.withdrawCard(
          String(projection.thread.id),
          input.item,
          input.reason,
          yield* newCommandId(),
        ).pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestratorMcpFailure" ? error : dispatchFailure(error),
          ),
        );
        return { withdrawn: result.withdrawn, message: result.message };
      }),
  ),
  // Writes the card's owner thread as William's answer would; the caller must be able to write.
  t3_record_answer: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { scope, projection } = yield* readThread();
        const result = yield* WorkItems.recordChatAnswer({
          callerThreadId: String(projection.thread.id),
          threadLink: threadLinkFor(scope, projection.thread.id, projection.thread.title),
          item: input.item,
          answer: input.answer,
          messageId: input.messageId,
          commandId: yield* newCommandId(),
        }).pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestratorMcpFailure" ? error : dispatchFailure(error),
          ),
        );
        return { recorded: `Recorded on ${result.item}'s card. ${result.source}` };
      }),
  ),
  t3_list_decisions: McpToolAccess.readsAsCaller((input) =>
    Effect.map(WorkItems.listOpenCards(input.threadId), (cards) => ({ cards })),
  ),
  item_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      if (input.health === true) {
        const owner =
          input.threadId === "*" ? undefined : (input.threadId ?? (yield* callerThreadId));
        return { items: yield* WorkItems.itemHealth(owner) };
      }
      if (input.notes === true) {
        const named = input.threadId ?? (yield* callerThreadId);
        const resolved = yield* WorkItems.resolveThreadId(named);
        const notes = yield* WorkItems.listNotes(resolved.ok ? resolved.threadId : named);
        return { items: [], notes: notes.map(toToolNote) };
      }
      if (input.query !== undefined) {
        const notes = yield* WorkItems.searchNotes(input.query);
        return {
          items: yield* searchAcrossThreads({ query: input.query }),
          ...(notes.length === 0
            ? {}
            : {
                notes: notes.map(toToolNote),
              }),
        };
      }
      if (input.vaultRef !== undefined) {
        return { items: yield* searchAcrossThreads({ vaultRef: input.vaultRef }) };
      }
      const caller = yield* callerThreadId;
      const items = yield* WorkItems.listItemsFor(
        input.threadId ?? caller,
        input.includeClosed === true,
      );
      return { items: items.map(toToolItem) };
    }),
  ),
});
