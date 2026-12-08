// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- a real Node HTTP server and client.
import * as NodeHttp from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import * as ShutdownDrain from "./shutdownDrain.ts";

const post = (port: number, body: unknown) =>
  Effect.promise(() =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, json: await response.json() })),
  );

describe("shutdown drain", () => {
  it.live(
    "finishes an in-flight MCP call before the server closes, and refuses new ones meanwhile",
    () =>
      Effect.gen(function* () {
        ShutdownDrain.resetForTests();
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const applied: string[] = [];
        const closed: string[] = [];
        // A slow tool call, like t3_thread_wait, that applies its change at the end.
        const slowRoute = HttpRouter.add(
          "POST",
          "/mcp",
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            applied.push("t3_thread_send");
            return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: 1, result: { ok: true } });
          }),
        );
        // The routes, served as server.ts serves them, with the drain tapped on after.
        const routes = HttpRouter.serve(
          Layer.mergeAll(
            slowRoute,
            ShutdownDrain.middleware,
            Layer.effectDiscard(
              Effect.addFinalizer(() => Effect.sync(() => closed.push("routes"))),
            ),
          ),
          { disableLogger: true },
        ).pipe(Layer.tap(() => ShutdownDrain.drainOnShutdown));
        const app = routes.pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(() => NodeHttp.createServer(), {
              port: 0,
              host: "127.0.0.1",
              gracefulShutdownTimeout: 0,
            }),
          ),
        );

        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(app, scope);
        const address = (yield* HttpServer.HttpServer.pipe(Effect.provide(context))).address;
        const port = "port" in address ? address.port : 0;

        const inFlight = yield* Effect.forkChild(
          post(port, { jsonrpc: "2.0", id: 1, method: "tools/call" }),
        );
        yield* Deferred.await(started);
        // SIGTERM: the runtime closes the server's scope.
        const shutdown = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* ShutdownDrain.awaitDraining;
        assert.isTrue(ShutdownDrain.state().draining);
        assert.deepStrictEqual(closed, [], "routes stay up while a call is in flight");

        const late = yield* post(port, { jsonrpc: "2.0", id: 2, method: "tools/call" });
        assert.strictEqual(late.status, 200);
        assert.deepStrictEqual(late.json, {
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32000, message: ShutdownDrain.RESTARTING_MESSAGE },
        });

        yield* Deferred.succeed(release, undefined);
        const answered = yield* Fiber.join(inFlight);
        assert.deepStrictEqual(answered, {
          status: 200,
          json: { jsonrpc: "2.0", id: 1, result: { ok: true } },
        });
        yield* Fiber.join(shutdown);
        assert.deepStrictEqual(applied, ["t3_thread_send"]);
        assert.deepStrictEqual(closed, ["routes"]);
        ShutdownDrain.resetForTests();
      }),
  );
});
