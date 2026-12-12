// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-date -- the Dock-click start probes and kickstarts the server job through a plain injectable host, so tests can fake it.
// Personal fork: William's window is a signed, packaged app (scripts/personal/build-personal-app.ts).
// Its local environment IS the fork server's launchd job: the app attaches to it instead of
// spawning a backend, and signs in with the desktop secret the server tool shares with the job.
// The build writes these variables into the bundle's Info.plist (LSEnvironment), so a Dock click
// carries them; dev and upstream builds never set them and every hook does nothing. The attach
// itself is in attachedServer.ts.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

export interface PersonalAppEnv {
  /** Chromium profile directory, so the app never shares Nightly's `t3code-v2` profile and lock. */
  readonly T3_PERSONAL_USER_DATA_DIR?: string | undefined;
  /** launchd label of the fork server job, e.g. `local.t3-personal.server`. */
  readonly T3_PERSONAL_SERVER_JOB?: string | undefined;
  /** The server's origin, e.g. `http://127.0.0.1:3773`. */
  readonly T3_PERSONAL_SERVER_URL?: string | undefined;
  /** The job's plist, bootstrapped when launchd has no such job loaded. */
  readonly T3_PERSONAL_SERVER_PLIST?: string | undefined;
  /** The desktop bootstrap secret the server tool shares with the job (0600). Set: attach. */
  readonly T3_PERSONAL_SERVER_SECRET_FILE?: string | undefined;
  /** The app's own name ("Workbench"), shown wherever upstream shows "T3 Code". */
  readonly T3_PERSONAL_APP_NAME?: string | undefined;
}

const trimmed = (value: string | undefined) => {
  const text = value?.trim();
  return text ? text : undefined;
};

export function personalUserDataDir(env: PersonalAppEnv): string | undefined {
  return trimmed(env.T3_PERSONAL_USER_DATA_DIR);
}

/**
 * The fork ships under its own name (upstream's TRADEMARK.md): with T3_PERSONAL_APP_NAME set, the
 * window title, the About panel and the web UI's app name all read it. The stage label stays, since
 * code branches on it; Electron's safeStorage keychain item is named after package.json, not this.
 */
export function personalAppBranding<B extends { baseName: string; displayName: string }>(
  env: PersonalAppEnv,
  upstream: B,
): B {
  const name = trimmed(env.T3_PERSONAL_APP_NAME);
  return name ? { ...upstream, baseName: name, displayName: name } : upstream;
}

export interface ServerJobHost {
  readonly uid: number;
  readonly healthy: (url: string) => Promise<boolean>;
  readonly launchctl: (args: readonly string[]) => Promise<{ code: number; stdout: string }>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export type ServerJobResult = "absent" | "healthy" | "started" | "disabled" | "timeout";

/**
 * Make sure the fork server answers before the window opens, so a cold Dock click is enough.
 * A job the server tool disabled (its `rollback` hands `~/.t3` back to Nightly) stays down.
 */
export async function ensurePersonalServer(
  env: PersonalAppEnv,
  host: ServerJobHost,
  timeoutMs = 90_000,
): Promise<ServerJobResult> {
  const job = trimmed(env.T3_PERSONAL_SERVER_JOB);
  const origin = trimmed(env.T3_PERSONAL_SERVER_URL);
  if (!job || !origin) return "absent";
  const healthUrl = new URL("/.well-known/t3/environment", origin).href;
  if (await host.healthy(healthUrl)) return "healthy";

  const domain = `gui/${host.uid}`;
  const disabled = await host.launchctl(["print-disabled", domain]);
  if (new RegExp(`"${job.replaceAll(".", "\\.")}" => (disabled|true)`).test(disabled.stdout)) {
    return "disabled";
  }
  const plist = trimmed(env.T3_PERSONAL_SERVER_PLIST);
  const loaded = (await host.launchctl(["print", `${domain}/${job}`])).code === 0;
  if (!loaded && plist) {
    await host.launchctl(["bootstrap", domain, plist]);
  } else {
    // Without -k: a server that is still starting keeps running.
    await host.launchctl(["kickstart", `${domain}/${job}`]);
  }

  const deadline = host.now() + timeoutMs;
  while (host.now() < deadline) {
    await host.sleep(500);
    if (await host.healthy(healthUrl)) return "started";
  }
  return "timeout";
}

const nodeHost: ServerJobHost = {
  uid: process.getuid?.() ?? 0,
  healthy: (url) =>
    fetch(url, { signal: AbortSignal.timeout(2_000) }).then(
      (response) => response.ok,
      () => false,
    ),
  launchctl: (args) =>
    new Promise((resolve) => {
      NodeChildProcess.execFile("/bin/launchctl", args, (error, stdout) => {
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout: String(stdout) });
      });
    }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** Hooked into `startLocalBackend`: before attaching, and where the local environment is off. */
export const ensureServer = Effect.promise(() => ensurePersonalServer(process.env, nodeHost)).pipe(
  Effect.tap((result) =>
    result === "absent"
      ? Effect.void
      : Effect.logInfo("personal server job", { result, job: process.env.T3_PERSONAL_SERVER_JOB }),
  ),
  Effect.withSpan("desktop.personal.ensureServer"),
);
