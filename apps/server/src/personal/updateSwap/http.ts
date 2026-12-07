import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import { defaultSwapConfig, makeUpdateSwap, runShellCommand } from "./UpdateSwap.ts";

/** The "Update ready" banner reads and starts the fork server's build swap here. */
const UPDATE_ROUTE = "/api/personal/update";

const NO_STORE = { "cache-control": "no-store" };
const respond = (body: unknown, status = 200) =>
  typeof body === "string"
    ? HttpServerResponse.jsonUnsafe({ error: body }, { status: 409, headers: NO_STORE })
    : HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const runningTurnStarts = () =>
      runPromise(
        // A provider-native subagent keeps working inside its parent's provider session after the
        // parent's turn ends, so a restart would kill it too. App-owned subagents run in their own
        // threads, whose turns the first query already counts.
        sql<{ readonly startedAt: string | null }>`
          SELECT started_at AS "startedAt"
          FROM orchestration_v2_projection_provider_turns
          WHERE status = 'running'
          UNION ALL
          SELECT COALESCE(started_at, updated_at) AS "startedAt"
          FROM orchestration_v2_projection_subagents
          WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
        `.pipe(Effect.map((rows) => rows.map((row) => row.startedAt))),
      );
    const swap = makeUpdateSwap({
      ...defaultSwapConfig(process.env, config.stateDir),
      runCommand: runShellCommand,
      runningTurnStarts,
      now: Date.now,
    });

    const statusRoute = HttpRouter.add(
      "GET",
      UPDATE_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        return respond(yield* Effect.promise(swap.status));
      }),
    );
    const action = (path: string, run: () => Promise<unknown>) =>
      HttpRouter.add(
        "POST",
        `${UPDATE_ROUTE}/${path}`,
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          // Only a JSON request passes CORS preflight, so another site cannot post with the cookie.
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!request.headers["content-type"]?.startsWith("application/json")) {
            return respond({ error: "json_required" }, 415);
          }
          return respond(yield* Effect.promise(run));
        }),
      );
    return Layer.mergeAll(statusRoute, action("swap", swap.swap), action("cancel", swap.cancel));
  }),
);
