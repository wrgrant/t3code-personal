// oxlint-disable effecttsgo/node-builtin-import -- the secret is read synchronously while the backend configuration is built.
// Personal fork (README: personalApp): in the signed T3 Personal app the local environment is the
// fork server's launchd job. The server tool shares a desktop bootstrap secret with that job
// (apps/server/src/personal/attachedDesktop.ts); with it the app's primary backend attaches: its
// URL, readiness and rotating desktop tokens are the job's, and the process the backend manager
// supervises is a placeholder that never serves anything, so the app never starts a second server.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import type * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { ensureServer, type PersonalAppEnv } from "./personalApp.ts";

export interface AttachedServer {
  readonly httpBaseUrl: URL;
  readonly secret: string;
}

const trimmed = (value: string | undefined) => {
  const text = value?.trim();
  return text ? text : undefined;
};

/** The launchd server to attach to, or undefined outside the personal app (or before the tool shares a secret). */
export function attachedServer(
  env: PersonalAppEnv,
  readFile: (path: string) => string = (path) => NodeFS.readFileSync(path, "utf8"),
): AttachedServer | undefined {
  const origin = trimmed(env.T3_PERSONAL_SERVER_URL);
  const secretFile = trimmed(env.T3_PERSONAL_SERVER_SECRET_FILE);
  if (!origin || !secretFile) return undefined;
  let secret: string | undefined;
  try {
    secret = trimmed(readFile(secretFile));
  } catch {
    return undefined;
  }
  return secret ? { httpBaseUrl: new URL(origin), secret } : undefined;
}

// Exits once the app that spawned it is gone, so a crash never leaves it behind.
const PLACEHOLDER_SCRIPT =
  "const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 2000);";

/** The primary backend's start config when attached: the job's URL and secret, a placeholder process. */
export function attachedPrimaryConfig(
  server: AttachedServer,
  input: {
    readonly executablePath: string;
    readonly cwd: string;
    readonly bootstrapToken: string;
  },
): DesktopBackendManager.DesktopBackendStartConfig {
  const url = server.httpBaseUrl;
  return {
    executablePath: input.executablePath,
    args: ["-e", PLACEHOLDER_SCRIPT],
    // The manager checks this file exists before each start; the placeholder runs from it.
    entryPath: input.executablePath,
    cwd: input.cwd,
    env: { ELECTRON_RUN_AS_NODE: "1" },
    extendEnv: true,
    // Only the token derivation reads this; the placeholder never does.
    bootstrap: {
      mode: "desktop",
      noBrowser: true,
      port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      host: url.hostname,
      desktopBootstrapToken: input.bootstrapToken,
      desktopBootstrapSecret: server.secret,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    },
    bootstrapDelivery: "stdin",
    httpBaseUrl: url,
    captureOutput: true,
    preflightFailure: Option.none(),
  };
}

/** The hook in DesktopBackendConfiguration's resolvePrimary. */
export const primaryConfig = <E>(
  server: AttachedServer,
  sharedInputs: Effect.Effect<{ readonly bootstrapToken: string }, E>,
) =>
  Effect.map(sharedInputs, ({ bootstrapToken }) =>
    attachedPrimaryConfig(server, {
      executablePath: process.execPath,
      cwd: NodeOS.homedir(),
      bootstrapToken,
    }),
  );

interface CatalogEntry {
  readonly _tag?: unknown;
  readonly connectionId?: unknown;
  readonly environmentId?: unknown;
}

/**
 * Drops the bearer connections (paired by hand) that reach `environmentId`, with their profiles
 * and credentials. Null when there are none.
 */
export function dropPairedConnections(catalogJson: string, environmentId: string): string | null {
  const catalog = JSON.parse(catalogJson) as {
    readonly targets?: readonly CatalogEntry[];
    readonly profiles?: readonly CatalogEntry[];
    readonly credentials?: readonly CatalogEntry[];
  };
  const dropped = new Set(
    (catalog.targets ?? []).flatMap((target) =>
      target._tag === "BearerConnectionTarget" &&
      target.environmentId === environmentId &&
      typeof target.connectionId === "string"
        ? [target.connectionId]
        : [],
    ),
  );
  if (dropped.size === 0) return null;
  const keep = (entry: CatalogEntry) =>
    typeof entry.connectionId !== "string" || !dropped.has(entry.connectionId);
  return JSON.stringify({
    ...catalog,
    targets: (catalog.targets ?? []).filter(keep),
    profiles: (catalog.profiles ?? []).filter(keep),
    credentials: (catalog.credentials ?? []).filter(keep),
  });
}

const ADOPTED_MARKER = "personal-local-attached";

const serverEnvironmentId = (server: AttachedServer) =>
  HttpClient.get(new URL("/.well-known/t3/environment", server.httpBaseUrl)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.json),
    Effect.map((descriptor) =>
      typeof descriptor === "object" &&
      descriptor !== null &&
      "environmentId" in descriptor &&
      typeof descriptor.environmentId === "string"
        ? descriptor.environmentId
        : undefined,
    ),
    Effect.timeout("5 seconds"),
  );

/**
 * Once per T3 home: the first attached launch turns the local environment on and removes the
 * connection William paired by hand to the same server, so the Environments list has one entry
 * for it. Later launches leave the setting to him.
 */
export const adoptLocalEnvironment = Effect.fn("desktop.personal.adoptLocalEnvironment")(
  function* (server: AttachedServer) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const marker = environment.path.join(environment.stateDir, ADOPTED_MARKER);
    if (yield* fileSystem.exists(marker)) return;

    const environmentId = yield* serverEnvironmentId(server);
    if (environmentId === undefined) {
      // The server isn't answering yet; try again on the next launch.
      return yield* Effect.logWarning("personal attach: the server has no environment id yet");
    }
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    const catalog = yield* store.get;
    const next = Option.isSome(catalog)
      ? dropPairedConnections(catalog.value, environmentId)
      : null;
    if (next !== null) yield* store.set(next);
    yield* (yield* DesktopAppSettings.DesktopAppSettings).setLocalEnvironmentEnabled(true);
    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(marker, `${environmentId}\n`);
    yield* Effect.logInfo("personal attach: the local environment is the fork server", {
      removedPairedConnection: next !== null,
    });
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("personal attach: could not adopt the local environment", { cause }),
  ),
);

/**
 * Startup, before settings are read: when attached, bring the job up (a cold Dock click) and adopt
 * it as the local environment. True when the primary backend attaches instead of spawning.
 */
export const prepare = Effect.gen(function* () {
  const server = attachedServer(yield* HostProcess.Environment);
  if (server === undefined) return false;
  yield* ensureServer;
  yield* adoptLocalEnvironment(server);
  return true;
}).pipe(Effect.withSpan("desktop.personal.prepareAttach"));
