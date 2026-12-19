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

/**
 * Every fork route (`/api/personal/*`) call goes through here, to the environment that owns the
 * data, with that connection's own `httpBaseUrl` and credentials (cookie, bearer or DPoP, signed
 * and renewed by upstream). See the README's "Fork routes and William's configuration".
 */
export interface PersonalRouteInit {
  readonly method?: "GET" | "POST" | "DELETE";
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
  method: "GET" | "POST" | "DELETE",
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

/**
 * A fork route on the environment this runs in (`registry.run`), with this client's own connection
 * to it. Needs the environment's supervisor and an `HttpClient`.
 */
export const requestConnectedEnvironment = (route: string, init?: PersonalRouteInit) =>
  executeConnectedEnvironmentHttpRequest(routeRequest(route, init));

// Imported lazily: the connection runtime pulls in the whole app, which unit tests don't need.
let personalRouteCommand:
  | Promise<{
      readonly run: (
        environmentId: EnvironmentId,
        route: string,
        init: PersonalRouteInit | undefined,
      ) => Promise<unknown>;
    }>
  | undefined;

function loadPersonalRouteCommand() {
  personalRouteCommand ??= Promise.all([
    import("~/connection/runtime"),
    import("~/rpc/atomRegistry"),
  ]).then(([{ connectionAtomRuntime }, { appAtomRegistry }]) => {
    const command = createEnvironmentCommand(connectionAtomRuntime, {
      label: "personal:environment-route",
      execute: (input: { readonly route: string; readonly init: PersonalRouteInit | undefined }) =>
        requestConnectedEnvironment(input.route, input.init),
    });
    return {
      run: async (environmentId, route, init) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          command,
          { environmentId, input: { route, init } },
          { reportFailure: false },
        );
        if (result._tag === "Success") return result.value;
        throw squashAtomCommandFailure(result);
      },
    };
  });
  return personalRouteCommand;
}

/**
 * A JSON request to a fork route on `environmentId`, the environment that owns the thread or data.
 * Rejects on any failure, including a server without the route (404).
 */
export async function requestEnvironmentRoute(
  environmentId: EnvironmentId,
  route: string,
  init?: PersonalRouteInit,
): Promise<unknown> {
  return (await loadPersonalRouteCommand()).run(environmentId, route, init);
}

/**
 * For app-wide routes (the update pill): the first of `candidates` whose server answers `route`,
 * with its answer, or null when none does. Callers list this machine's own environment first.
 */
export async function requestFirstAnswering(
  candidates: ReadonlyArray<EnvironmentId>,
  route: string,
  request: (
    environmentId: EnvironmentId,
    route: string,
  ) => Promise<unknown> = requestEnvironmentRoute,
): Promise<{ readonly environmentId: EnvironmentId; readonly body: unknown } | null> {
  for (const environmentId of candidates) {
    try {
      return { environmentId, body: await request(environmentId, route) };
    } catch {
      // Not a fork server, or not reachable: try the next.
    }
  }
  return null;
}

/** Candidates for an app-wide fork route: this machine's environment first, then the rest. */
export function personalServerCandidates(
  primary: EnvironmentId | null,
  connected: Iterable<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  const rest = [...connected].filter((environmentId) => environmentId !== primary);
  return primary === null ? rest : [primary, ...rest];
}
