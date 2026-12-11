import {
  type EnvironmentHttpAuthHeaders,
  executeConnectedEnvironmentHttpRequest,
} from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  createEnvironmentCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentAuthInvalidError, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../state/atom-registry";

/**
 * Options for one fork route call. See the web README's "Fork routes and William's configuration".
 */
export interface PersonalRouteInit {
  readonly method?: "GET" | "POST";
  /** A JSON body. */
  readonly body?: string;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const decodeAuthInvalid = Schema.decodeUnknownOption(EnvironmentAuthInvalidError);

/** Upstream's request options for one fork route; `url` resolves the route on the signed origin. */
function routeRequest(route: string, init: PersonalRouteInit = {}) {
  const method = init.method ?? "GET";
  // Upstream builds the URL to sign, then asks for the request; a renewed relay origin rebuilds it.
  let requestUrl = "";
  return {
    group: "metadata" as const,
    method,
    timeoutMs: init.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    requestInit: { cache: "no-store" } satisfies RequestInit,
    url: (urls: { readonly descriptor: () => string }) =>
      (requestUrl = new URL(route, urls.descriptor()).href),
    request: ({ headers }: { readonly headers: EnvironmentHttpAuthHeaders }) =>
      send(requestUrl, method, headers, init.body),
  };
}

const send = Effect.fnUntraced(function* (
  url: string,
  method: "GET" | "POST",
  auth: EnvironmentHttpAuthHeaders,
  body: string | undefined,
) {
  const client = yield* HttpClient.HttpClient;
  const headers: Record<string, string> = {};
  if (auth.authorization !== undefined) headers.authorization = auth.authorization;
  if (auth.dpop !== undefined) headers.dpop = auth.dpop;
  let request = HttpClientRequest.make(method)(url, { headers });
  if (body !== undefined) request = HttpClientRequest.bodyText(request, body, "application/json");
  const response = yield* client.execute(request);
  if (response.status === 401) {
    // Typed, so upstream renews a refused DPoP token once and retries.
    const refused = decodeAuthInvalid(yield* response.json.pipe(Effect.orElseSucceed(() => null)));
    if (Option.isSome(refused)) return yield* refused.value;
  }
  // Upstream reports any other refusal as `RemoteEnvironmentAuthUndeclaredStatusError`, with its status.
  return yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.json));
});

const routeCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "personal:environment-route",
  execute: (input: { readonly route: string; readonly init: PersonalRouteInit | undefined }) =>
    executeConnectedEnvironmentHttpRequest(routeRequest(input.route, input.init)),
});

/**
 * A JSON request to a fork route (`/api/personal/*`) on `environmentId`, over the phone's own
 * connection and credentials. Rejects on any failure, including a stock server without the route.
 * The web's twin is `apps/web/src/personal/environmentRequest.ts`.
 */
export async function requestEnvironmentRoute(
  environmentId: EnvironmentId,
  route: string,
  init?: PersonalRouteInit,
): Promise<unknown> {
  const result = await runAtomCommand(
    appAtomRegistry,
    routeCommand,
    { environmentId, input: { route, init } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
}
