import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { MCP_HTTP_PATH } from "../httpCors.ts";

/**
 * Restarts finish agents' MCP tool calls instead of cutting them off. On shutdown the server
 * stops taking new `/mcp` calls, answering them "restarting, retry", and waits up to
 * `DRAIN_LIMIT_MS` for the calls already running before the HTTP server and the services they
 * use close. `server.ts` adds `middleware` to the routes and `drainOnShutdown` to their scope.
 */
export const DRAIN_LIMIT_MS = 15_000;
// A response body can still be on its way out when its handler returns.
const FLUSH_MS = 250;
const POLL_MS = 50;

export const RESTARTING_MESSAGE =
  "The T3 server is restarting, so this call was not applied. Retry it in a few seconds.";

let draining = false;
let inFlight = 0;
let onDraining: Array<() => void> = [];

export const resetForTests = () => {
  draining = false;
  inFlight = 0;
  onDraining = [];
};

/** Completes once shutdown has started draining. */
export const awaitDraining = Effect.callback<void>((resume) => {
  if (draining) resume(Effect.void);
  else onDraining.push(() => resume(Effect.void));
});

export const state = () => ({ draining, inFlight });

const isMcpCall = (request: HttpServerRequest.HttpServerRequest) => {
  if (request.method !== "POST") return false;
  const path = request.url.split("?", 1)[0];
  return path === MCP_HTTP_PATH || path?.startsWith(`${MCP_HTTP_PATH}/`) === true;
};

const rpcIds = (body: unknown): ReadonlyArray<unknown> =>
  (Array.isArray(body) ? body : [body]).flatMap((message) =>
    typeof message === "object" && message !== null && "id" in message ? [message.id] : [],
  );

/** A JSON-RPC error for each request in the body, so the agent's client reports it on the call. */
const restarting = Effect.fn("ShutdownDrain.restarting")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const body = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
  const ids = rpcIds(body);
  const headers = { "cache-control": "no-store", "retry-after": "5" };
  if (ids.length === 0) {
    return HttpServerResponse.jsonUnsafe(
      { jsonrpc: "2.0", id: null, error: { code: -32000, message: RESTARTING_MESSAGE } },
      { status: 503, headers },
    );
  }
  const errors = ids.map((id) => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message: RESTARTING_MESSAGE },
  }));
  return HttpServerResponse.jsonUnsafe(Array.isArray(body) ? errors : errors[0], { headers });
});

export const middleware = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      if (!isMcpCall(request)) return httpEffect;
      if (draining) return restarting(request);
      return Effect.suspend(() => {
        inFlight += 1;
        return httpEffect;
      }).pipe(Effect.ensuring(Effect.sync(() => void (inFlight -= 1))));
    }),
  { global: true },
);

/** Waits for in-flight MCP calls, up to `limitMs`; returns how many were still running. */
export const drain = Effect.fn("ShutdownDrain.drain")(function* (limitMs: number = DRAIN_LIMIT_MS) {
  draining = true;
  for (const notify of onDraining.splice(0)) notify();
  const started = inFlight;
  if (started === 0) return 0;
  yield* Effect.logInfo(`Shutdown: waiting for ${started} MCP tool call(s) to finish`);
  let waited = 0;
  const busy = () => inFlight > 0;
  while (busy() && waited < limitMs) {
    yield* Effect.sleep(POLL_MS);
    waited += POLL_MS;
  }
  yield* Effect.sleep(FLUSH_MS);
  if (inFlight > 0) {
    yield* Effect.logWarning(
      `Shutdown: ${inFlight} MCP tool call(s) still running after ${limitMs} ms; stopping anyway`,
    );
  } else {
    yield* Effect.logInfo(`Shutdown: ${started} MCP tool call(s) finished`);
  }
  return inFlight;
});

/** Added after the routes are served, so it runs before their finalizers close anything. */
export const drainOnShutdown = Effect.addFinalizer(() => Effect.asVoid(drain()));
