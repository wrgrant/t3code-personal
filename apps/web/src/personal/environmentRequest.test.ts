import {
  BearerConnectionTarget,
  EnvironmentSupervisor,
  type PreparedConnection,
  type PreparedHttpAuthorization,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/connection/runtime", () => ({}));
vi.mock("~/rpc/atomRegistry", () => ({}));

const { personalServerCandidates, requestConnectedEnvironment, requestFirstAnswering } =
  await import("./environmentRequest");

type DpopAuthorization = Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>;

// Services resolve by key, and client-runtime does not export this one.
class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeDirectDpopHttp: (
      connection: { readonly connectionId: string; readonly httpBaseUrl: string },
      rejectedAccessToken?: string,
    ) => Effect.Effect<DpopAuthorization>;
    readonly authorizeDpopHttp: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly rejectedAccessToken?: string;
    }) => Effect.Effect<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly httpBaseUrl: string;
      readonly httpAuthorization: DpopAuthorization;
    }>;
  }
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- the key must match the real service tag this test stands in for.
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const ENVIRONMENT_ID = EnvironmentId.make("environment-nightly");
const ROUTE = "/api/personal/work-items?threadId=thread-1";
const BASE = "http://127.0.0.1:3773";

const rejected = () =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-1",
    },
    { status: 401 },
  );

function harness(input: {
  readonly target: PreparedConnection["target"];
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly httpBaseUrl?: string;
  readonly replies?: ReadonlyArray<() => Response>;
}) {
  const calls: Array<{ url: string; init: RequestInit; headers: Record<string, string> }> = [];
  const proofs: Array<ManagedRelay.ManagedRelayDpopProofInput> = [];
  const renewals: Array<{ kind: "direct" | "relay"; rejected: string | undefined }> = [];
  const replies = [...(input.replies ?? [])];
  const fetchFn: typeof fetch = async (request, init) => {
    calls.push({
      url: String(request),
      init: init ?? {},
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return replies.shift()?.() ?? Response.json({ items: [] });
  };
  const prepared: PreparedConnection = {
    environmentId: ENVIRONMENT_ID,
    label: "Nightly",
    httpBaseUrl: input.httpBaseUrl ?? BASE,
    socketUrl: "ws://unused",
    httpAuthorization: input.httpAuthorization,
    target: input.target,
  };
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint"),
    createProof: (proof) =>
      Effect.sync(() => {
        proofs.push(proof);
        return `proof-${proofs.length}`;
      }),
  });
  const remote = RemoteEnvironmentAuthorization.of({
    authorizeDirectDpopHttp: (connection, rejectedAccessToken) =>
      Effect.sync(() => {
        renewals.push({ kind: "direct", rejected: rejectedAccessToken });
        return {
          _tag: "Dpop",
          accessToken: rejectedAccessToken ? "renewed-token" : "fresh-token",
          expiresAtEpochMs: 4_102_444_800_000,
          directConnection: connection,
        };
      }),
    authorizeDpopHttp: ({ expectedEnvironmentId, rejectedAccessToken }) =>
      Effect.sync(() => {
        renewals.push({ kind: "relay", rejected: rejectedAccessToken });
        return {
          environmentId: expectedEnvironmentId,
          label: "Nightly",
          httpBaseUrl: "https://relay.example.test/env/abc",
          httpAuthorization: {
            _tag: "Dpop",
            accessToken: "relay-token",
            expiresAtEpochMs: 4_102_444_800_000,
          },
        };
      }),
  });
  const run = (route: string, init?: Parameters<typeof requestConnectedEnvironment>[1]) =>
    Effect.gen(function* () {
      const supervisor = {
        target: input.target,
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
      return yield* requestConnectedEnvironment(route, init).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(ManagedRelay.ManagedRelayDpopSigner, signer),
        Effect.provideService(RemoteEnvironmentAuthorization, remote),
        Effect.provide(layerRemoteHttpClient(fetchFn)),
      );
    }).pipe(Effect.runPromise);
  return { calls, proofs, renewals, run };
}

const primaryTarget = new PrimaryConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "This Mac",
  httpBaseUrl: BASE,
  wsBaseUrl: "ws://127.0.0.1:3773",
});
const savedTarget = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Nightly",
  connectionId: "bearer:nightly",
});
const relayTarget = new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Nightly" });

describe("requestConnectedEnvironment", () => {
  it("sends the page's cookie to a cookie (same-origin primary) connection", async () => {
    const h = harness({ target: primaryTarget, httpAuthorization: null });
    expect(await h.run(ROUTE)).toEqual({ items: [] });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe(`${BASE}${ROUTE}`);
    expect(h.calls[0]!.init.credentials).toBe("include");
    expect(h.calls[0]!.init.cache).toBe("no-store");
    expect(h.calls[0]!.headers.authorization).toBeUndefined();
  });

  it("sends the bearer token of a bearer connection", async () => {
    const h = harness({
      target: savedTarget,
      httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
    });
    await h.run(ROUTE);
    expect(h.calls[0]!.url).toBe(`${BASE}${ROUTE}`);
    expect(h.calls[0]!.headers.authorization).toBe("Bearer bearer-token");
    expect(h.calls[0]!.headers.dpop).toBeUndefined();
    expect(h.calls[0]!.init.credentials).not.toBe("include");
  });

  it("signs a DPoP proof for a desktop paired with a key-bound token, and renews once if refused", async () => {
    const h = harness({
      target: savedTarget,
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: "stale-token",
        expiresAtEpochMs: 0,
        directConnection: { connectionId: "bearer:nightly", httpBaseUrl: BASE },
      },
      replies: [rejected],
    });
    expect(await h.run(ROUTE)).toEqual({ items: [] });
    expect(h.renewals).toEqual([
      { kind: "direct", rejected: undefined },
      { kind: "direct", rejected: "fresh-token" },
    ]);
    expect(h.calls.map((call) => call.headers.authorization)).toEqual([
      "DPoP fresh-token",
      "DPoP renewed-token",
    ]);
    expect(h.calls.map((call) => call.headers.dpop)).toEqual(["proof-1", "proof-2"]);
    expect(h.proofs[1]).toEqual({
      method: "GET",
      url: `${BASE}${ROUTE}`,
      accessToken: "renewed-token",
    });
  });

  it("signs for the relay's origin on a T3 Connect connection", async () => {
    const h = harness({
      target: relayTarget,
      httpAuthorization: { _tag: "Dpop", accessToken: "old", expiresAtEpochMs: 0 },
      httpBaseUrl: "https://stale.example.test",
    });
    await h.run("/api/personal/update");
    expect(h.calls[0]!.url).toBe("https://relay.example.test/api/personal/update");
    expect(h.calls[0]!.headers.authorization).toBe("DPoP relay-token");
    expect(h.proofs[0]!.url).toBe("https://relay.example.test/api/personal/update");
  });

  it("posts a JSON body", async () => {
    const h = harness({
      target: savedTarget,
      httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
    });
    await h.run("/api/personal/work-items", { method: "POST", body: '{"status":"done"}' });
    expect(h.calls[0]!.init.method).toBe("POST");
    expect(h.calls[0]!.headers["content-type"]).toBe("application/json");
    expect(await new Response(h.calls[0]!.init.body as BodyInit).text()).toBe('{"status":"done"}');
  });

  it("rejects with the status when the server lacks the route", async () => {
    const h = harness({
      target: savedTarget,
      httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
      replies: [() => new Response("Not Found", { status: 404 })],
    });
    await expect(h.run(ROUTE)).rejects.toMatchObject({ status: 404 });
  });
});

describe("choosing the environment for an app-wide route", () => {
  const local = EnvironmentId.make("local");
  const nightly = EnvironmentId.make("nightly");
  const laptop = EnvironmentId.make("laptop");

  it("tries this machine's environment first when it has one", () => {
    expect(personalServerCandidates(local, [nightly, local, laptop])).toEqual([
      local,
      nightly,
      laptop,
    ]);
  });

  it("uses the connected environments when the local one is off", () => {
    expect(personalServerCandidates(null, [nightly, laptop])).toEqual([nightly, laptop]);
  });

  it("answers with the first environment whose server serves the route", async () => {
    const asked: string[] = [];
    const answer = await requestFirstAnswering([laptop, nightly], "/api/personal/update", (id) => {
      asked.push(id);
      return id === nightly ? Promise.resolve({ ready: true }) : Promise.reject({ status: 404 });
    });
    expect(answer).toEqual({ environmentId: nightly, body: { ready: true } });
    expect(asked).toEqual([laptop, nightly]);
  });

  it("answers null when no server serves the route", async () => {
    expect(
      await requestFirstAnswering([laptop], "/api/personal/update", () => Promise.reject()),
    ).toBeNull();
  });
});
