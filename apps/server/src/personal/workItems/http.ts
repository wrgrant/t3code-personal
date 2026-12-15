import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateRawRouteWithScope } from "../../http.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { attachmentFallback } from "./cardAttachments.ts";
import * as WorkItemEvents from "./events.ts";
import * as NextWake from "./nextWake.ts";
import * as Rules from "./rules.ts";
import { CardAttachment } from "./schemas.ts";
import * as WorkItems from "./WorkItems.ts";

/** The strip above the composer reads and closes items here; agents use the MCP tools. */
const WORK_ITEMS_ROUTE = "/api/personal/work-items";
const DECISION_ATTACHMENT_ROUTE = `${WORK_ITEMS_ROUTE}/decision-attachment`;
/** The Work page and Cmd+K read every thread's items here. */
const WORK_INDEX_ROUTE = `${WORK_ITEMS_ROUTE}/all`;
/** The sidebar polls which threads have an open card here, for its needs-you icon. */
const OPEN_CARDS_ROUTE = `${WORK_ITEMS_ROUTE}/open-cards`;
/** A thread's agent notes: the quiet "N agent notes" line and the notes list read them here. */
const NOTES_ROUTE = `${WORK_ITEMS_ROUTE}/notes`;

const NO_STORE = { "cache-control": "no-store" };
const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

// Cookie, bearer or DPoP. A refusal is upstream's typed error, so a DPoP client renews and retries.
const admit = Effect.fn("WorkItemsHttp.admit")(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  yield* authenticateRawRouteWithScope(scope);
  return yield* HttpServerRequest.HttpServerRequest;
});

/** Upstream's scheduled tasks, or none when this server runs no scheduler or the read fails. */
const scheduledTasks = Effect.gen(function* () {
  const scheduler = yield* Effect.serviceOption(ScheduledTaskService);
  if (scheduler._tag === "None") return [];
  return yield* scheduler.value.list().pipe(
    Effect.map((result) => result.tasks),
    Effect.orElseSucceed(() => []),
  );
});

const listRoute = HttpRouter.add(
  "GET",
  WORK_ITEMS_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admit(AuthOrchestrationReadScope);
    const params = new URLSearchParams(admitted.url.split("?", 2)[1] ?? "");
    const threadId = params.get("threadId");
    if (!threadId) return refusal(400, "invalid_request");
    const items = yield* WorkItems.listItems(threadId, false).pipe(Effect.option);
    if (items._tag === "None") return refusal(503, "unavailable");
    // The Agents shelf also asks for the thread's next wake from every scheduler.
    const wakes =
      params.get("nextWake") === "1"
        ? yield* WorkItems.nextWakeFor(threadId, yield* scheduledTasks).pipe(
            Effect.map((found) => ({
              nextWake: NextWake.presentNextWake(found.next),
              overdueWake: NextWake.presentNextWake(found.overdue),
            })),
            Effect.orElseSucceed(() => ({})),
          )
        : {};
    return HttpServerResponse.jsonUnsafe(
      { items: items.value.map(Rules.presentItem), ...wakes },
      { headers: NO_STORE },
    );
  }),
);

/** Every thread's open items, `closed=1` adds recent closed ones, with the threads' titles. */
const indexRoute = HttpRouter.add(
  "GET",
  WORK_INDEX_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admit(AuthOrchestrationReadScope);
    const params = new URLSearchParams(admitted.url.split("?", 2)[1] ?? "");
    const index = yield* WorkItems.workIndex(params.get("closed") === "1").pipe(Effect.option);
    if (index._tag === "None") return refusal(503, "unavailable");
    return HttpServerResponse.jsonUnsafe(index.value, { headers: NO_STORE });
  }),
);

/** The threads with an open decision card. */
const openCardsRoute = HttpRouter.add(
  "GET",
  OPEN_CARDS_ROUTE,
  Effect.gen(function* () {
    yield* admit(AuthOrchestrationReadScope);
    const threadIds = yield* WorkItems.openCardThreadIds;
    return HttpServerResponse.jsonUnsafe({ threadIds }, { headers: NO_STORE });
  }),
);

/** The agent notes sent to a thread, routine and FYI, newest first (`presentThreadNotes`). */
const notesRoute = HttpRouter.add(
  "GET",
  NOTES_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admit(AuthOrchestrationReadScope);
    const params = new URLSearchParams(admitted.url.split("?", 2)[1] ?? "");
    const threadId = params.get("threadId");
    if (!threadId) return refusal(400, "invalid_request");
    // `messageIds` (comma-separated) asks for the notes of those messages' turns only.
    const messageIds = params
      .get("messageIds")
      ?.split(",")
      .filter((id) => id !== "");
    const notes = yield* WorkItems.presentThreadNotes(threadId, messageIds).pipe(Effect.option);
    if (notes._tag === "None") return refusal(503, "unavailable");
    return HttpServerResponse.jsonUnsafe(notes.value, { headers: NO_STORE });
  }),
);

const decodeAttachment = Schema.decodeUnknownOption(CardAttachment);

/**
 * A decision card's attachment, for the web card to render inside itself, and the plain-markdown
 * copy its question text ends with, which the card strips. `attachment: null` when it has none.
 */
const attachmentRoute = HttpRouter.add(
  "GET",
  DECISION_ATTACHMENT_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admit(AuthOrchestrationReadScope);
    const params = new URLSearchParams(admitted.url.split("?", 2)[1] ?? "");
    const requestId = params.get("requestId");
    if (!requestId) return refusal(400, "invalid_request");
    const card = yield* WorkItems.decisionCard(requestId);
    const attachment = Option.getOrUndefined(decodeAttachment(card?.attachment));
    return HttpServerResponse.jsonUnsafe(
      { attachment: attachment ?? null, fallback: attachmentFallback(attachment) },
      { headers: NO_STORE },
    );
  }),
);

// A JSON body forces a CORS preflight, so another site cannot post here with the user's cookie.
const updateRoute = HttpRouter.add(
  "POST",
  WORK_ITEMS_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admit(AuthOrchestrationOperateScope);
    if (!admitted.headers["content-type"]?.startsWith("application/json")) {
      return refusal(415, "json_required");
    }
    const body = yield* admitted.json.pipe(Effect.option);
    if (body._tag === "None" || typeof body.value !== "object" || body.value === null) {
      return refusal(400, "invalid_request");
    }
    const { threadId, item, status } = body.value as Record<string, unknown>;
    if (typeof threadId !== "string" || typeof item !== "string" || !Rules.isStatus(status)) {
      return refusal(400, "invalid_request");
    }
    const updated = yield* WorkItems.updateItem(threadId, item, { status }).pipe(Effect.option);
    if (updated._tag === "None") return refusal(404, "not_found");
    return HttpServerResponse.jsonUnsafe(
      { item: Rules.presentItem(updated.value) },
      { headers: NO_STORE },
    );
  }),
);

/** The routes, and the event watcher that keeps items current (`events.ts`). */
export const layer = Layer.mergeAll(
  listRoute,
  indexRoute,
  openCardsRoute,
  notesRoute,
  updateRoute,
  attachmentRoute,
  WorkItemEvents.layer,
);
