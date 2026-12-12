#!/usr/bin/env node
// Personal fork: builds the signed "Workbench.app" (README: personalApp, workbenchBrand). Upstream's
// packager makes an unsigned mac bundle; this adds the launch environment, the fork's own name and
// icon, and signs it with hardened runtime.
//   node scripts/personal/build-personal-app.ts --out-dir <dir> [--env KEY=VALUE ...]
//     [--bundle-id local.t3-personal.app] [--name "Workbench"] [--identity "<codesign identity>"]
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a bare-node build script run by the server tool, outside T3.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import Plist from "plist";

import {
  WORKBENCH_ATTRIBUTION,
  WORKBENCH_NAME,
} from "../../packages/shared/src/personal/workbenchBrand.ts";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
const entitlements = NodePath.join(repoRoot, "scripts/personal/t3-personal.entitlements.plist");
const workbenchIcon = NodePath.join(repoRoot, "assets/personal/workbench/icon.icns");

export interface PersonalAppOptions {
  readonly outDir: string;
  readonly bundleId: string;
  readonly name: string;
  readonly identity: string | undefined;
  readonly env: Readonly<Record<string, string>>;
}

export function parseArgs(argv: readonly string[]): PersonalAppOptions {
  const env: Record<string, string> = {};
  let outDir: string | undefined;
  let bundleId = "local.t3-personal.app";
  let name = WORKBENCH_NAME;
  let identity: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    index += 1;
    if (flag === "--out-dir") outDir = NodePath.resolve(value);
    else if (flag === "--bundle-id") bundleId = value;
    else if (flag === "--name") name = value;
    else if (flag === "--identity") identity = value;
    else if (flag === "--env") {
      const separator = value.indexOf("=");
      if (separator <= 0) throw new Error(`--env takes KEY=VALUE, got ${value}`);
      env[value.slice(0, separator)] = value.slice(separator + 1);
    } else throw new Error(`unknown flag ${flag}`);
  }
  if (!outDir) throw new Error("--out-dir is required");
  return { outDir, bundleId, name, identity, env };
}

/**
 * The bundle's Info.plist with the personal launch environment, the app's own name (the window and
 * web UI read T3_PERSONAL_APP_NAME) and the attribution in the About panel; everything
 * electron-builder set stays.
 */
export function personalInfoPlist(
  info: Record<string, unknown>,
  options: Pick<PersonalAppOptions, "env" | "name">,
  commit: string,
): Record<string, unknown> {
  const inherited = (info.LSEnvironment ?? {}) as Record<string, string>;
  return {
    ...info,
    CFBundleDisplayName: options.name,
    NSHumanReadableCopyright: WORKBENCH_ATTRIBUTION,
    LSEnvironment: { ...inherited, T3_PERSONAL_APP_NAME: options.name, ...options.env },
    T3PersonalCommit: commit,
  };
}

/** Developer ID signatures carry the team in the leaf certificate's OU. */
export function teamIdOf(identity: string): string | undefined {
  return identity.match(/\(([A-Z0-9]{10})\)\s*$/u)?.[1];
}

function run(
  command: string,
  args: readonly string[],
  options: NodeChildProcess.ExecFileSyncOptions = {},
) {
  return NodeChildProcess.execFileSync(command, args, { encoding: "utf8", ...options }) as string;
}

function developerIdIdentity(): string {
  const identities = run("security", ["find-identity", "-v", "-p", "codesigning"]);
  const match = identities.match(/"(Developer ID Application: [^"]+)"/u);
  if (!match?.[1]) throw new Error("no Developer ID Application identity in the keychain");
  return match[1];
}

async function signApp(app: string, identity: string) {
  // @electron/osx-sign is electron-builder's dependency, not the workspace root's.
  const resolveFrom = (file: string, id: string) => NodeModule.createRequire(file).resolve(id);
  const builder = resolveFrom(
    NodePath.join(repoRoot, "apps/desktop/package.json"),
    "electron-builder",
  );
  const builderLib = resolveFrom(builder, "app-builder-lib");
  const { signAsync } = NodeModule.createRequire(builderLib)("@electron/osx-sign") as {
    signAsync: (options: Record<string, unknown>) => Promise<void>;
  };
  await signAsync({
    app,
    identity,
    platform: "darwin",
    type: "distribution",
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: true, entitlements }),
  });
}

export async function buildPersonalApp(options: PersonalAppOptions): Promise<string> {
  const identity = options.identity ?? developerIdIdentity();
  const teamId = teamIdOf(identity);
  if (!teamId) throw new Error(`can't read a team id from identity "${identity}"`);
  const commit = run("git", ["rev-parse", "HEAD"], { cwd: repoRoot }).trim();
  const work = NodePath.join(options.outDir, ".build");
  NodeFS.rmSync(work, { recursive: true, force: true });
  NodeFS.mkdirSync(work, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [NodePath.join(repoRoot, "node_modules/.bin"), process.env.PATH].join(NodePath.delimiter),
  };
  delete env.T3CODE_DESKTOP_SIGNED;
  // electron-builder names the bundle, helpers and bundle ids (scripts/personal/desktop-build-identity.ts).
  env.T3CODE_DESKTOP_APP_ID = options.bundleId;
  env.T3CODE_DESKTOP_PRODUCT_NAME = options.name;
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.join(repoRoot, "scripts/build-desktop-artifact.ts"),
      "--platform",
      "mac",
      "--target",
      "dir",
      "--arch",
      "arm64",
      "--output-dir",
      NodePath.join(work, "upstream"),
    ],
    { cwd: repoRoot, env, stdio: "inherit" },
  );
  const built = NodePath.join(work, "upstream/mac-arm64");
  const app = NodePath.join(built, `${options.name}.app`);
  if (!NodeFS.existsSync(app)) {
    throw new Error(`no ${options.name}.app in ${built}: ${NodeFS.readdirSync(built).join(", ")}`);
  }
  // The fork's own icon (scripts/personal/workbench-icon.ts) in place of upstream's.
  const iconFile = NodePath.join(app, "Contents/Resources/icon.icns");
  if (!NodeFS.existsSync(iconFile)) throw new Error(`no icon.icns in ${app}`);
  NodeFS.copyFileSync(workbenchIcon, iconFile);
  const infoPath = NodePath.join(app, "Contents/Info.plist");
  const info = Plist.parse(NodeFS.readFileSync(infoPath, "utf8")) as Record<string, unknown>;
  NodeFS.writeFileSync(
    infoPath,
    Plist.build(personalInfoPlist(info, options, commit) as Plist.PlistValue),
  );

  console.log(`[personal-app] signing ${app} as ${identity}`);
  await signApp(app, identity);
  run("codesign", ["--verify", "--deep", "--strict", app]);
  const requirement = run("codesign", ["-d", "-r-", app], { stdio: ["ignore", "pipe", "pipe"] });
  if (
    !requirement.includes(`identifier "${options.bundleId}"`) ||
    !requirement.includes(`certificate leaf[subject.OU] = "${teamId}"`)
  ) {
    throw new Error(`unexpected designated requirement: ${requirement}`);
  }

  // Swap the finished bundle in; a failed build above leaves the previous one in place.
  const target = NodePath.join(options.outDir, `${options.name}.app`);
  const previous = `${target}.previous`;
  NodeFS.rmSync(previous, { recursive: true, force: true });
  if (NodeFS.existsSync(target)) NodeFS.renameSync(target, previous);
  NodeFS.renameSync(app, target);
  NodeFS.rmSync(previous, { recursive: true, force: true });
  NodeFS.rmSync(work, { recursive: true, force: true });
  console.log(
    JSON.stringify({
      app: target,
      bundleId: options.bundleId,
      teamId,
      commit,
      requirement: requirement.trim(),
    }),
  );
  return target;
}

if (import.meta.main) {
  await buildPersonalApp(parseArgs(process.argv.slice(2)));
}
