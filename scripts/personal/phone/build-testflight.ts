#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Build tooling run by hand on William's Mac.
// Builds the phone app for TestFlight from a commit, reusing the last build's native project
// (README: phoneBuild).
//
//   scripts/personal/phone/build-testflight --build 5 [--ref <commit>] [--no-upload]
//
// It builds in one long-lived checkout (T3_PHONE_BUILD_CHECKOUT, default
// ~/Code/t3code-personal-wt/testflight-build), so its ios/ folder, Pods and Xcode's DerivedData
// stay warm between builds:
// - `expo prebuild --clean` and `pod install` run only when the native fingerprint changed;
// - React Native's C++ goes through ccache (USE_CCACHE=1 at pod install);
// - the archive runs at normal priority under `nice -n 10`, so William's apps and calls come first.
// It records the build's runtime version where publish-update reads it, and each phase's time.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  recordBuild,
  parseArgs,
  phoneEnv,
  readSettings,
  REPO_ROOT,
  resolveRuntimeVersion,
  resolveUpdatesUrl,
  run,
  STORE_ROOT,
  writeFileAtomic,
} from "./lib.ts";

const flags = parseArgs(process.argv.slice(2));
const log = (line: string) =>
  console.log(`build-testflight: ${new Date().toTimeString().slice(0, 8)} ${line}`);
const CHECKOUT =
  process.env.T3_PHONE_BUILD_CHECKOUT ??
  NodePath.join(NodeOS.homedir(), "Code/t3code-personal-wt/testflight-build");
const MOBILE = NodePath.join(CHECKOUT, "apps/mobile");
const OUT = NodePath.join(MOBILE, "build-testflight");
const NATIVE_MARKER = NodePath.join(MOBILE, "ios/.t3-personal-native.json");
const MIN_FREE_GB = 25; // a build writes up to ~10 GB; 15 GB must stay free afterwards
const times: Record<string, number> = {};

async function phase<A>(name: string, work: () => A | Promise<A>): Promise<A> {
  const started = Date.now();
  log(`${name}…`);
  const result = await work();
  times[name] = Math.round((Date.now() - started) / 1000);
  log(`${name} done in ${times[name]} s`);
  return result;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Never two heavy builds at once: wait for a server slot build or another Xcode build. */
async function waitForOtherBuilds() {
  for (;;) {
    const busy = ["t3_personal_server.py build", "xcodebuild"].filter((pattern) => {
      try {
        return run("pgrep", ["-f", pattern], { cwd: REPO_ROOT }).trim() !== "";
      } catch {
        return false;
      }
    });
    if (busy.length === 0) return;
    log(`waiting for ${busy.join(" and ")} to finish`);
    await sleep(30_000);
  }
}

function freeGb(): number {
  const line =
    run("df", ["-g", NodeOS.homedir()], { cwd: REPO_ROOT }).trim().split("\n").at(-1) ?? "";
  return Number(line.split(/\s+/)[3]);
}

async function main() {
  const buildNumber = Number(flags.get("build"));
  if (!Number.isInteger(buildNumber) || buildNumber < 1) throw new Error("pass --build <number>");
  const ref = typeof flags.get("ref") === "string" ? String(flags.get("ref")) : "HEAD";
  const commit = run("git", ["rev-parse", ref], { cwd: REPO_ROOT }).trim();
  const upload = flags.get("no-upload") !== true;
  const settings = readSettings();
  const started = Date.now();

  await waitForOtherBuilds();
  if (freeGb() < MIN_FREE_GB)
    throw new Error(`only ${freeGb()} GB free; a build needs ${MIN_FREE_GB} GB`);

  await phase("checkout", () => {
    if (!NodeFS.existsSync(CHECKOUT)) {
      run("git", ["worktree", "add", "--detach", CHECKOUT, commit], { cwd: REPO_ROOT });
    }
    const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"], {
      cwd: CHECKOUT,
    }).trim();
    if (dirty) throw new Error(`${CHECKOUT} has changes; it must stay a clean build checkout`);
    run("git", ["checkout", "--quiet", "--detach", commit], { cwd: CHECKOUT });
    if (!NodeFS.existsSync(NodePath.join(CHECKOUT, ".env"))) {
      // T3 Connect's public Clerk key and relay URL; without them the app builds with it off.
      NodeFS.copyFileSync(NodePath.join(CHECKOUT, ".env.example"), NodePath.join(CHECKOUT, ".env"));
    }
  });
  await phase("install", () =>
    run("nice", ["-n", "10", "pnpm", "install", "--frozen-lockfile"], { cwd: CHECKOUT }),
  );

  const updatesUrl = resolveUpdatesUrl();
  const env = { ...phoneEnv(settings, updatesUrl), USE_CCACHE: "1" };
  const runtime = resolveRuntimeVersion(MOBILE, env);
  const marker = `${JSON.stringify({ runtime, updatesUrl })}\n`;
  const nativeIsCurrent =
    NodeFS.existsSync(NATIVE_MARKER) && NodeFS.readFileSync(NATIVE_MARKER, "utf8") === marker;
  log(
    `runtime ${runtime}; native project ${nativeIsCurrent ? "unchanged, reused" : "changed, regenerating"}`,
  );
  if (!nativeIsCurrent) {
    await phase("prebuild", () => {
      run(
        "nice",
        ["-n", "10", "pnpm", "exec", "expo", "prebuild", "--clean", "--platform", "ios"],
        {
          cwd: MOBILE,
          env,
        },
      );
      writeFileAtomic(NATIVE_MARKER, marker);
    });
  }

  const workspace = NodeFS.readdirSync(NodePath.join(MOBILE, "ios")).find((name) =>
    name.endsWith(".xcworkspace"),
  );
  if (!workspace) throw new Error("no Xcode workspace in apps/mobile/ios");
  const scheme = workspace.replace(/\.xcworkspace$/, "");
  const plist = NodePath.join(MOBILE, "ios", scheme, "Info.plist");
  run("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleVersion ${buildNumber}`, plist], {
    cwd: MOBILE,
  });

  NodeFS.mkdirSync(OUT, { recursive: true });
  const archive = NodePath.join(OUT, `T3Personal-${buildNumber}.xcarchive`);
  const exportDir = NodePath.join(OUT, `export-${buildNumber}`);
  NodeFS.rmSync(archive, { recursive: true, force: true });
  NodeFS.rmSync(exportDir, { recursive: true, force: true });
  await phase("archive", () =>
    run(
      "nice",
      [
        "-n",
        "10",
        "xcodebuild",
        "-quiet",
        "-workspace",
        workspace,
        "-scheme",
        scheme,
        "-configuration",
        "Release",
        "-destination",
        "generic/platform=iOS",
        "-archivePath",
        archive,
        "-allowProvisioningUpdates",
        "-authenticationKeyPath",
        settings.apiKeyPath,
        "-authenticationKeyID",
        settings.apiKeyId,
        "-authenticationKeyIssuerID",
        settings.apiIssuerId,
        `DEVELOPMENT_TEAM=${settings.teamId}`,
        "CODE_SIGN_STYLE=Automatic",
        `CURRENT_PROJECT_VERSION=${buildNumber}`,
        "COMPILER_INDEX_STORE_ENABLE=NO",
        "archive",
      ],
      { cwd: NodePath.join(MOBILE, "ios"), env },
    ),
  );

  // The runtime the binary embeds must be the one updates target, or no update ever reaches it.
  const app = NodePath.join(archive, "Products/Applications", `${scheme}.app`);
  const embedded = embeddedRuntime(app);
  if (embedded !== runtime) {
    throw new Error(`the binary embeds runtime ${embedded}, but this checkout resolves ${runtime}`);
  }
  log(`binary runtime ${embedded} matches`);

  await phase("export", () => {
    const options = NodePath.join(OUT, "ExportOptions.plist");
    NodeFS.writeFileSync(options, exportOptions(settings));
    run(
      "xcodebuild",
      [
        "-exportArchive",
        "-archivePath",
        archive,
        "-exportPath",
        exportDir,
        "-exportOptionsPlist",
        options,
      ],
      { cwd: OUT },
    );
  });
  const ipa = NodeFS.readdirSync(exportDir).find((name) => name.endsWith(".ipa"));
  if (!ipa) throw new Error("export produced no .ipa");

  if (upload) {
    await phase("upload", () =>
      run(
        "xcrun",
        [
          "altool",
          "--upload-app",
          "-f",
          NodePath.join(exportDir, ipa),
          "-t",
          "ios",
          "--apiKey",
          settings.apiKeyId,
          "--apiIssuer",
          settings.apiIssuerId,
        ],
        { cwd: OUT },
      ),
    );
    recordBuild({
      buildNumber,
      runtimeVersion: runtime,
      updatesUrl,
      commit,
      builtAt: new Date().toISOString(),
    });
  }

  const total = Math.round((Date.now() - started) / 1000);
  const entry = {
    buildNumber,
    commit: commit.slice(0, 10),
    runtime,
    reusedNative: nativeIsCurrent,
    uploaded: upload,
    total,
    ...times,
    at: new Date().toISOString(),
  };
  NodeFS.mkdirSync(STORE_ROOT, { recursive: true });
  NodeFS.appendFileSync(
    NodePath.join(STORE_ROOT, "build-times.jsonl"),
    `${JSON.stringify(entry)}\n`,
  );
  log(
    `build ${buildNumber} done in ${total} s (${JSON.stringify(times)})${upload ? ", uploaded" : ""}`,
  );
}

/** The runtime version expo-updates baked into the app at build time. */
function embeddedRuntime(app: string): string {
  const plist = NodePath.join(app, "Expo.plist");
  const value = run("/usr/libexec/PlistBuddy", ["-c", "Print :EXUpdatesRuntimeVersion", plist], {
    cwd: REPO_ROOT,
  }).trim();
  if (value !== "file:fingerprint") return value;
  return NodeFS.readFileSync(NodePath.join(app, "EXUpdates.bundle", "fingerprint"), "utf8").trim();
}

function exportOptions(settings: ReturnType<typeof readSettings>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>export</string>
<key>teamID</key><string>${settings.teamId}</string>
<key>signingStyle</key><string>manual</string>
<key>signingCertificate</key><string>Apple Distribution</string>
<key>provisioningProfiles</key><dict><key>${settings.bundleId}</key><string>${settings.provisioningProfile}</string></dict>
<key>uploadSymbols</key><true/>
<key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
`;
}

main().catch((error: unknown) => {
  console.error(`build-testflight: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
