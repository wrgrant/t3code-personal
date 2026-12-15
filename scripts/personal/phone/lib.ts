// oxlint-disable effecttsgo/node-builtin-import -- Build tooling run by hand on William's Mac.
// Shared by build-testflight.ts and publish-update.ts (README: phoneBuild). Both must give Expo the
// same environment, or the fingerprint the binary embeds differs from the one an update targets and
// the update reaches no phone.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  MANIFEST_ROUTE,
  buildsFile,
  storeRoot,
  type BuildRecord,
} from "../../../apps/server/src/personal/phoneUpdates/format.ts";

export const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");

const expandHome = (value: string) =>
  value.startsWith("~/") ? NodePath.join(NodeOS.homedir(), value.slice(2)) : value;

/** William's App Store Connect and signing settings; kept on the Mac, out of this public repo. */
export interface PhoneSettings {
  readonly bundleId: string;
  readonly teamId: string;
  readonly apiKeyId: string;
  readonly apiIssuerId: string;
  readonly apiKeyPath: string;
  readonly provisioningProfile: string;
  readonly updatesSigningKey: string;
}

export const SETTINGS_FILE =
  process.env.T3_PERSONAL_PHONE_SETTINGS ?? expandHome("~/.appstoreconnect/t3personal-phone.json");

export function readSettings(): PhoneSettings {
  const raw = JSON.parse(NodeFS.readFileSync(SETTINGS_FILE, "utf8")) as PhoneSettings;
  return {
    ...raw,
    apiKeyPath: expandHome(raw.apiKeyPath),
    updatesSigningKey: expandHome(raw.updatesSigningKey),
  };
}

/** The live server's state directory, where its update route reads from. */
export const STATE_DIR = expandHome(process.env.T3_PERSONAL_STATE_DIR ?? "~/.t3/userdata");
export const STORE_ROOT = storeRoot(STATE_DIR);

/** The environment every Expo step of a fork phone build runs with. */
export function phoneEnv(settings: PhoneSettings, updatesUrl: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    APP_VARIANT: "production",
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: settings.bundleId,
    T3_PERSONAL_UPDATES_URL: updatesUrl,
    EXPO_NO_GIT_STATUS: "1",
    CI: "1",
  };
}

export function run(
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd: string; env?: NodeJS.ProcessEnv; quiet?: boolean },
): string {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: options.quiet === false ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const tail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().split("\n").slice(-30);
    throw new Error(`${command} ${args.join(" ")} failed (${result.status}):\n${tail.join("\n")}`);
  }
  return result.stdout ?? "";
}

/** The fingerprint runtime version, computed the way the Xcode build phase computes it. */
export function resolveRuntimeVersion(mobileDir: string, env: NodeJS.ProcessEnv): string {
  const out = run("pnpm", ["exec", "expo-updates", "runtimeversion:resolve", "--platform", "ios"], {
    cwd: mobileDir,
    env,
  });
  const runtime = (JSON.parse(out) as { runtimeVersion?: string }).runtimeVersion;
  if (!runtime) throw new Error(`expo-updates resolved no runtime version: ${out.slice(0, 200)}`);
  return runtime;
}

/**
 * The manifest URL a new binary bakes in: the T3 Connect tunnel's public hostname, read from the
 * running cloudflared's own config. `T3_PERSONAL_UPDATES_URL` overrides it.
 */
export function resolveUpdatesUrl(): string {
  const override = process.env.T3_PERSONAL_UPDATES_URL?.trim();
  if (override) return override;
  const processes = run("pgrep", ["-fl", "/.t3/tools/cloudflared/"], { cwd: REPO_ROOT });
  const pid = processes.trim().split("\n")[0]?.split(" ")[0];
  if (!pid) throw new Error("T3 Connect's cloudflared isn't running; set T3_PERSONAL_UPDATES_URL.");
  const listen = run("lsof", ["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN"], { cwd: REPO_ROOT });
  const address = /127\.0\.0\.1:\d+/.exec(listen)?.[0];
  if (!address) throw new Error("Couldn't find cloudflared's metrics port.");
  const config = JSON.parse(
    run("curl", ["-fsS", "--max-time", "5", `http://${address}/config`], { cwd: REPO_ROOT }),
  ) as {
    config?: { ingress?: ReadonlyArray<{ hostname?: string }> };
  };
  const hostname = config.config?.ingress?.find((rule) => rule.hostname)?.hostname;
  if (!hostname) throw new Error("The tunnel has no public hostname yet.");
  return `https://${hostname}${MANIFEST_ROUTE}`;
}

export function readBuilds(root = STORE_ROOT): Array<BuildRecord> {
  try {
    return JSON.parse(NodeFS.readFileSync(buildsFile(root), "utf8")) as Array<BuildRecord>;
  } catch {
    return [];
  }
}

export function writeFileAtomic(file: string, contents: string | Uint8Array) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, contents);
  NodeFS.renameSync(temporary, file);
}

export function recordBuild(record: BuildRecord, root = STORE_ROOT) {
  const builds = readBuilds(root).filter((build) => build.buildNumber !== record.buildNumber);
  writeFileAtomic(buildsFile(root), `${JSON.stringify([...builds, record], null, 2)}\n`);
}

export function parseArgs(argv: ReadonlyArray<string>) {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) continue;
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(arg.slice(2), next);
      index += 1;
    } else {
      flags.set(arg.slice(2), true);
    }
  }
  return flags;
}
