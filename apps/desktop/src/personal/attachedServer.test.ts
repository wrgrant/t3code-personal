// oxlint-disable effecttsgo/node-builtin-import -- a real loopback HTTP server stands in for the fork server's descriptor endpoint.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DesktopBackendBootstrap } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "../wsl/DesktopWslServerTree.ts";
import {
  adoptLocalEnvironment,
  attachedPrimaryConfig,
  attachedServer,
  dropPairedConnections,
} from "./attachedServer.ts";

// personal personalApp: the signed app's local environment is the fork server's launchd job. It
// attaches with the secret the server tool shares, never spawns a server, and on its first
// attached launch replaces the connection William paired by hand.
const SECRET = "a".repeat(64);
const encodeBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const files: Record<string, string> = { "/tool/secret": `${SECRET}\n`, "/tool/empty": " \n" };
const readFile = (path: string) => {
  const text = files[path];
  if (text === undefined) throw new Error(`ENOENT: ${path}`);
  return text;
};

describe("attachedServer", () => {
  it("is off without the server URL and secret file (dev and upstream builds)", () => {
    assert.isUndefined(attachedServer({}, readFile));
    assert.isUndefined(
      attachedServer({ T3_PERSONAL_SERVER_URL: "http://127.0.0.1:3773" }, readFile),
    );
    assert.isUndefined(
      attachedServer({ T3_PERSONAL_SERVER_SECRET_FILE: "/tool/secret" }, readFile),
    );
  });

  it("stays off when the secret file is missing or empty, so the app keeps its old behavior", () => {
    const url = { T3_PERSONAL_SERVER_URL: "http://127.0.0.1:3773" };
    assert.isUndefined(
      attachedServer({ ...url, T3_PERSONAL_SERVER_SECRET_FILE: "/tool/missing" }, readFile),
    );
    assert.isUndefined(
      attachedServer({ ...url, T3_PERSONAL_SERVER_SECRET_FILE: "/tool/empty" }, readFile),
    );
  });

  it("reads the server's URL and the shared secret", () => {
    const server = attachedServer(
      {
        T3_PERSONAL_SERVER_URL: "http://127.0.0.1:3773",
        T3_PERSONAL_SERVER_SECRET_FILE: "/tool/secret",
      },
      readFile,
    );
    assert.strictEqual(server?.httpBaseUrl.href, "http://127.0.0.1:3773/");
    assert.strictEqual(server?.secret, SECRET);
  });
});

describe("attachedPrimaryConfig", () => {
  const server = { httpBaseUrl: new URL("http://127.0.0.1:3773"), secret: SECRET };
  const config = attachedPrimaryConfig(server, {
    executablePath: "/Applications/T3 Personal.app/Contents/MacOS/T3 Personal",
    cwd: "/Users/sample",
    bootstrapToken: "token",
  });

  it("points the primary at the launchd server and its secret", () => {
    assert.strictEqual(config.httpBaseUrl.href, "http://127.0.0.1:3773/");
    assert.strictEqual(config.bootstrap.desktopBootstrapSecret, SECRET);
    assert.strictEqual(config.bootstrap.port, 3773);
    // No control channel: the manager polls the server's readiness endpoint over HTTP.
    assert.isUndefined(config.bootstrap.desktopTelemetryControlFd);
    assert.isUndefined(config.readinessProbe);
  });

  it("supervises a placeholder, never a server", () => {
    assert.strictEqual(config.args[0], "-e");
    assert.notInclude(config.args.join(" "), "bin.mjs");
    assert.strictEqual(config.env.ELECTRON_RUN_AS_NODE, "1");
    // The backend manager won't start an instance whose entry file is missing.
    assert.strictEqual(config.entryPath, config.executablePath);
  });

  it.effect("encodes as a desktop bootstrap, as the manager does before it spawns", () =>
    Effect.gen(function* () {
      const json = yield* encodeBootstrap(config.bootstrap);
      assert.include(json, '"port":3773');
    }),
  );
});

describe("dropPairedConnections", () => {
  const catalog = {
    schemaVersion: 1,
    targets: [
      {
        _tag: "BearerConnectionTarget",
        environmentId: "env-mac",
        connectionId: "paired",
        label: "Mac",
      },
      {
        _tag: "BearerConnectionTarget",
        environmentId: "env-vps",
        connectionId: "vps",
        label: "VPS",
      },
      { _tag: "RelayConnectionTarget", environmentId: "env-mac", label: "Mac" },
    ],
    profiles: [
      { _tag: "BearerConnectionProfile", connectionId: "paired", environmentId: "env-mac" },
      { _tag: "BearerConnectionProfile", connectionId: "vps", environmentId: "env-vps" },
    ],
    credentials: [
      { connectionId: "paired", credential: { _tag: "Bearer" } },
      { connectionId: "vps", credential: { _tag: "Bearer" } },
    ],
    remoteDpopTokens: [],
    disabledEnvironmentIds: [],
    pinnedEnvironmentIds: ["env-mac"],
  };

  it("removes the hand-paired connection to the attached server and nothing else", () => {
    const next = JSON.parse(dropPairedConnections(JSON.stringify(catalog), "env-mac") ?? "null");
    assert.deepStrictEqual(
      next.targets.map((target: { _tag: string }) => target._tag),
      ["BearerConnectionTarget", "RelayConnectionTarget"],
    );
    assert.deepStrictEqual(next.targets[0].connectionId, "vps");
    assert.deepStrictEqual(
      next.profiles.map((profile: { connectionId: string }) => profile.connectionId),
      ["vps"],
    );
    assert.deepStrictEqual(
      next.credentials.map((credential: { connectionId: string }) => credential.connectionId),
      ["vps"],
    );
    assert.deepStrictEqual(next.pinnedEnvironmentIds, ["env-mac"]);
  });

  it("changes nothing when no connection reaches that server", () => {
    assert.isNull(dropPairedConnections(JSON.stringify(catalog), "env-other"));
  });
});

// The same shell double upstream's DesktopBackendConfiguration.test.ts uses.
const layerShellEnvironment = (prepared = true) =>
  Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
    installIntoProcess: Effect.succeed(prepared),
    awaitDiscovery: Effect.succeed(prepared),
    awaitUserShellDiscovery: Effect.succeed(prepared),
    discoveryFinished: Effect.succeed(true),
    updates: Stream.empty,
  });

const layerServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.die("an attached primary never reads the desktop's own exposure"),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerEnvironment = (baseDir: string) =>
  DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir, T3CODE_MODE: "desktop" }),
      ),
    ),
  );

const layerCatalog = (ref: Ref.Ref<Option.Option<string>>) =>
  Layer.succeed(DesktopConnectionCatalogStore.DesktopConnectionCatalogStore, {
    get: Ref.get(ref),
    set: (catalog: string) => Ref.set(ref, Option.some(catalog)).pipe(Effect.as(true)),
  });

/** A loopback server answering the descriptor endpoint the way the fork server does. */
const descriptorServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<NodeHttp.Server>((resolve) => {
        const server = NodeHttp.createServer((request, response) => {
          response.setHeader("content-type", "application/json");
          response.end(
            request.url === "/.well-known/t3/environment"
              ? JSON.stringify({ environmentId: "env-mac", label: "Mac" })
              : "{}",
          );
        });
        server.listen(0, "127.0.0.1", () => resolve(server));
      }),
  ),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
).pipe(
  Effect.map((server) => {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return new URL(`http://127.0.0.1:${address.port}`);
  }),
);

describe("an attached primary", () => {
  it.effect("resolves to the launchd server and derives tokens from the shared secret", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-attached-" });
      const secretFile = `${baseDir}/secret`;
      yield* fileSystem.writeFileString(secretFile, SECRET);
      const env = {
        T3_PERSONAL_SERVER_URL: "http://127.0.0.1:3773",
        T3_PERSONAL_SERVER_SECRET_FILE: secretFile,
      };
      const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration.pipe(
        Effect.provide(
          DesktopBackendConfiguration.layer.pipe(
            Layer.provide(layerShellEnvironment()),
            Layer.provide(DesktopState.layer),
            Layer.provide(layerServerExposure),
            Layer.provide(DesktopAppSettings.layerTest()),
            Layer.provide(DesktopWslEnvironment.layerTest()),
            Layer.provide(DesktopWslServerTree.layerTest()),
            Layer.provide(layerEnvironment(baseDir)),
            Layer.provide(Layer.succeed(HostProcess.Environment, env)),
          ),
        ),
      );
      const config = yield* configuration.resolvePrimary;
      assert.strictEqual(config.httpBaseUrl.href, "http://127.0.0.1:3773/");
      assert.strictEqual(config.bootstrap.desktopBootstrapSecret, SECRET);
      const expected = yield* currentDesktopBootstrapToken(SECRET, yield* Clock.currentTimeMillis);
      assert.strictEqual(yield* configuration.currentBootstrapToken, expected);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("adoptLocalEnvironment", () => {
  it.effect(
    "turns the local environment on and drops the paired connection, once per T3 home",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-adopt-" });
        const httpBaseUrl = yield* descriptorServer;
        const catalog = yield* Ref.make(
          Option.some(
            JSON.stringify({
              schemaVersion: 1,
              targets: [
                {
                  _tag: "BearerConnectionTarget",
                  environmentId: "env-mac",
                  connectionId: "paired",
                  label: "Mac",
                },
              ],
              profiles: [],
              credentials: [{ connectionId: "paired", credential: { _tag: "Bearer" } }],
              remoteDpopTokens: [],
              disabledEnvironmentIds: [],
              pinnedEnvironmentIds: [],
            }),
          ),
        );
        const run = Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setLocalEnvironmentEnabled(false);
          yield* adoptLocalEnvironment({ httpBaseUrl, secret: SECRET });
          const first = (yield* settings.get).localEnvironmentEnabled;
          // William turns it off again; a later launch leaves that alone.
          yield* settings.setLocalEnvironmentEnabled(false);
          yield* adoptLocalEnvironment({ httpBaseUrl, secret: SECRET });
          return { first, second: (yield* settings.get).localEnvironmentEnabled };
        });
        const result = yield* run.pipe(
          Effect.provide(
            Layer.mergeAll(
              DesktopAppSettings.layerTest(),
              layerCatalog(catalog),
              layerEnvironment(baseDir),
              NodeHttpClient.layerUndici,
            ),
          ),
        );
        assert.deepStrictEqual(result, { first: true, second: false });
        const stored = JSON.parse(Option.getOrThrow(yield* Ref.get(catalog)));
        assert.deepStrictEqual(stored.targets, []);
        assert.deepStrictEqual(stored.credentials, []);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
