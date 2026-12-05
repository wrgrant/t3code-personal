import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as Rules from "./rules.ts";
import * as WorkItems from "./WorkItems.ts";

/** The strip above the composer reads and closes items here; agents use the MCP tools. */
const WORK_ITEMS_ROUTE = "/api/personal/work-items";

const NO_STORE = { "cache-control": "no-store" };
const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const admit = Effect.fn("WorkItemsHttp.admit")(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (session._tag === "None") return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(scope)) return refusal(403, "scope_required");
  return request;
});

const listRoute = HttpRouter.add(
  "GET",
  WORK_ITEMS_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admit(AuthOrchestrationReadScope);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const params = new URLSearchParams(admitted.url.split("?", 2)[1] ?? "");
    const threadId = params.get("threadId");
    if (!threadId) return refusal(400, "invalid_request");
    const items = yield* WorkItems.listItems(threadId, false).pipe(Effect.option);
    if (items._tag === "None") return refusal(503, "unavailable");
    return HttpServerResponse.jsonUnsafe(
      { items: items.value.map(Rules.presentItem) },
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
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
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

export const layer = Layer.mergeAll(listRoute, updateRoute);
