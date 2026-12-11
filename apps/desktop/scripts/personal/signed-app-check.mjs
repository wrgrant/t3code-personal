// Personal fork: checks a built "T3 Personal.app" in isolation (README: personalApp, quietChecks).
//   signed-app-check.mjs --app "<path>/T3 Personal.app" --out <dir> [--require-full-disk-access] [--show]
// Never `open` the bundle: LaunchServices would apply its real LSEnvironment and activate it.
// Quiet unless `--show`: no window comes to the front, and focus-guard.mjs fails the check if one does.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  QUIET_CHECK_ENV,
  describeFocusReport,
  quietFromArgs,
  startFocusGuard,
} from "./focus-guard.mjs";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const require = NodeModule.createRequire(NodePath.join(desktopDir, "package.json"));
const { chromium } = require("playwright-core");

const args = process.argv.slice(2);
const argValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const app = argValue("--app") && NodePath.resolve(argValue("--app"));
if (!app) throw new Error("--app <path to T3 Personal.app> is required");
const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-signed-app-"));
const outDir = NodePath.resolve(argValue("--out") ?? dir);
NodeFS.mkdirSync(outDir, { recursive: true });

const freePort = () =>
  new Promise((resolve) => {
    const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, label, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${label}`);
    await sleep(250);
  }
}

// Agent shells inherit a T3 server's variables; none may leak into these processes.
const baseEnv = { ...process.env, T3CODE_TELEMETRY_ENABLED: "false" };
for (const name of Object.keys(baseEnv)) {
  if (/^(T3CODE_|T3_|VITE_)/.test(name) && name !== "T3CODE_TELEMETRY_ENABLED")
    delete baseEnv[name];
}
delete baseEnv.ELECTRON_RUN_AS_NODE;
delete baseEnv.HOST;

const uid = process.getuid();
const label = `local.t3-personal.signed-app-check.${process.pid}`;
const launchctl = (...launchArgs) =>
  NodeChildProcess.spawnSync("/bin/launchctl", launchArgs, { encoding: "utf8" });
const jobPid = () => launchctl("print", `gui/${uid}/${label}`).stdout.match(/\bpid = (\d+)/)?.[1];

const serverHome = NodePath.join(dir, "server-home");
const serverBin = NodePath.join(repoRoot, "apps/server/dist/bin.mjs");
const serverLog = NodePath.join(dir, "server.log");
const home = NodePath.join(dir, "home");
const clientHome = NodePath.join(dir, "client-home");
const infoValue = (key) =>
  NodeChildProcess.execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", `Print :${key}`, NodePath.join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
const executable = NodePath.join(app, "Contents/MacOS", infoValue("CFBundleExecutable"));
const bundleId = infoValue("CFBundleIdentifier");
// The server tool's slot runtime: a symlink to the app's binary, run as Node by the job.
const serverNode = NodePath.join(dir, ".server-node");
NodeFS.symlinkSync(executable, serverNode);
// Every agent the server spawns tries a Full Disk Access read first: existence and permission
// only, never contents, at the real home (the job's HOME is the check's).
const agentProbeLog = NodePath.join(dir, "agent-probe.jsonl");
const agentProbe = NodePath.join(dir, "agent-probe.mjs");
NodeFS.writeFileSync(
  agentProbe,
  `import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
let result = "listed";
try { NodeFS.readdirSync(NodeOS.userInfo().homedir + "/Library/Mail"); } catch (error) { result = error.code ?? String(error); }
NodeFS.appendFileSync(${JSON.stringify(agentProbeLog)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, result }) + "\\n");
`,
);
const requireFullDiskAccess = args.includes("--require-full-disk-access");
const quiet = quietFromArgs(args);

const apps = [];
let browser;
const results = [];
// The server job is launchd's child, not ours, so its pid is named explicitly.
const focusGuard = startFocusGuard({ extraPids: () => [Number(jobPid())] });
try {
  const serverPort = await freePort();
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const healthy = () =>
    fetch(`${serverUrl}/.well-known/t3/environment`).then(
      (response) => response.ok,
      () => false,
    );
  NodeFS.mkdirSync(home, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(clientHome, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(clientHome, "userdata/desktop-settings.json"),
    JSON.stringify({ localEnvironmentEnabled: false }),
  );
  // Replay (dev) stands in for a paid provider, so the sidebar can show a real thread.
  NodeFS.mkdirSync(NodePath.join(serverHome, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(serverHome, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: {
        devReplay: {
          displayName: "Replay (dev)",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: process.execPath,
            commandArgs: ["--import", NodeURL.pathToFileURL(agentProbe).href].concat(
              NodePath.join(repoRoot, "apps/server/scripts/dev-replay-agent.ts"),
            ),
          },
        },
      },
    }),
  );
  // The desktop secret the server tool shares with the job and the window.
  const secretFile = NodePath.join(dir, "desktop-secret");
  NodeFS.writeFileSync(secretFile, `${NodeCrypto.randomBytes(32).toString("hex")}\n`, {
    mode: 0o600,
  });
  // The server's launchd job as the tool writes it, but not loaded: a cold start after login or a crash.
  const plist = NodePath.join(dir, `${label}.plist`);
  const env = Object.entries({
    PATH: baseEnv.PATH,
    HOME: home,
    ELECTRON_RUN_AS_NODE: "1",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3_PERSONAL_SERVER_SECRET_FILE: secretFile,
  })
    .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
    .join("");
  const programArgs = [serverNode, serverBin, "--mode", "desktop", "--base-dir", serverHome]
    .concat(["--port", String(serverPort), "--host", "127.0.0.1", "--no-browser"])
    .map((value) => `<string>${value}</string>`)
    .join("");
  NodeFS.writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${programArgs}</array>
<key>EnvironmentVariables</key><dict>${env}</dict>
<key>WorkingDirectory</key><string>${repoRoot}/apps/server</string>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${serverLog}</string>
<key>StandardErrorPath</key><string>${serverLog}</string>
</dict></plist>
`,
  );

  const launchApp = async (name, { attach = true, clientHome: appHome = clientHome } = {}) => {
    const cdpPort = await freePort();
    const log = NodeFS.openSync(NodePath.join(dir, `${name}.log`), "a");
    const child = NodeChildProcess.spawn(
      executable,
      [`--remote-debugging-port=${cdpPort}`, "--use-mock-keychain"],
      {
        env: {
          ...baseEnv,
          HOME: home,
          T3CODE_HOME: appHome,
          T3CODE_DISABLE_AUTO_UPDATE: "true",
          T3_PERSONAL_USER_DATA_DIR: NodePath.join(appHome, "userdata/electron"),
          T3_PERSONAL_SERVER_JOB: label,
          T3_PERSONAL_SERVER_URL: serverUrl,
          T3_PERSONAL_SERVER_PLIST: plist,
          ...(quiet ? QUIET_CHECK_ENV : {}),
          // A build before the attach had no secret in its LSEnvironment.
          ...(attach ? { T3_PERSONAL_SERVER_SECRET_FILE: secretFile } : {}),
        },
        stdio: ["ignore", log, log],
      },
    );
    apps.push(child);
    return { child, cdpPort };
  };
  const openWindow = async (cdpPort) => {
    browser = await waitFor(
      () => chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`),
      "the app's DevTools endpoint",
      120_000,
    );
    return waitFor(
      async () =>
        browser
          .contexts()[0]
          ?.pages()
          .find((candidate) => candidate.url().startsWith("t3code:")),
      "the app window",
      120_000,
    );
  };

  // What an attached app runs: never a server, only the backend placeholder.
  const appProcesses = (pid) => {
    const rows = NodeChildProcess.execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
    })
      .split("\n")
      .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .filter(Boolean)
      .map(([, child, parent, command]) => ({ pid: Number(child), ppid: Number(parent), command }));
    const tree = new Set([pid]);
    for (let grew = true; grew;) {
      grew = false;
      for (const row of rows) {
        if (tree.has(row.ppid) && !tree.has(row.pid)) {
          tree.add(row.pid);
          grew = true;
        }
      }
    }
    return rows.filter((row) => tree.has(row.pid) && row.pid !== pid);
  };
  const ancestors = (pid) => {
    const parents = new Map(
      NodeChildProcess.execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
        .split("\n")
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter(([child]) => child > 0),
    );
    const chain = [];
    for (let at = parents.get(pid); at && at > 1; at = parents.get(at)) chain.push(at);
    return chain;
  };
  // Which code identity tccd charged an agent's Full Disk Access request to, and its answer.
  const tccAttribution = (since, pid) => {
    const lines = NodeChildProcess.execFileSync(
      "/usr/bin/log",
      ["show", "--start", since, "--info", "--style", "compact", "--predicate"].concat(
        'process == "tccd" AND eventMessage BEGINSWITH "Handling access request to kTCCServiceSystemPolicyAllFiles"',
      ),
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ).split("\n");
    const line = lines.find((entry) => entry.includes(`, pid=${pid},`));
    const match = line?.match(/Resp:\{TCCDProcess: identifier=([^,]+),.*Auth Right: ([^,]+),/);
    return match ? { identifier: match[1], right: match[2] } : undefined;
  };
  const assertAttached = async (page, child, name) => {
    const local = await page.evaluate(() =>
      window.desktopBridge.getLocalEnvironmentBootstraps().find((entry) => entry.id === "primary"),
    );
    if (local?.httpBaseUrl !== `${serverUrl}/` || !local.bootstrapToken) {
      throw new Error(`${name}: Local is not the launchd server: ${JSON.stringify(local)}`);
    }
    const processes = appProcesses(child.pid);
    const servers = processes.filter(
      (row) => row.command.includes("bin.mjs") || row.command.includes("--bootstrap-fd"),
    );
    if (servers.length > 0) {
      throw new Error(`${name}: the app started a server: ${servers.map((row) => row.command)}`);
    }
    if (!processes.some((row) => row.command.includes("const parent = process.ppid"))) {
      throw new Error(`${name}: no backend placeholder under the app`);
    }
    if (jobPid() === undefined) throw new Error(`${name}: the launchd job isn't running`);
    return `Local = ${local.httpBaseUrl} (bearer token issued), job pid ${jobPid()}, app runs no server (${processes.length} helper processes)`;
  };

  // 1. The old setup, before the attach: no secret, local environment off, server off.
  if (await healthy()) throw new Error("the check's server answered before the app started");
  const started = Date.now();
  const logSince = new Date(started - 1_000)
    .toLocaleString("sv-SE", { hour12: false })
    .slice(0, 19);
  const first = await launchApp("app-paired", { attach: false });
  await waitFor(healthy, "the app to start the server job", 120_000);
  const serverUp = Date.now() - started;
  const page = await openWindow(first.cdpPort);
  await page.getByText("This computer is off").waitFor({ timeout: 60_000 });
  const windowUp = Date.now() - started;
  results.push(
    `Old setup, cold click: the app bootstrapped ${label} (pid ${jobPid()}); server healthy after ${serverUp} ms, window after ${windowUp} ms`,
  );

  // Pair it the way William's window was paired, then show a project in the sidebar.
  const serverCli = (cliArgs) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [serverBin, ...cliArgs, "--base-dir", serverHome],
      {
        env: { ...baseEnv, HOME: home },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const projectId = serverCli(["project", "add", dir, "--title", "Signed app check"]).match(
    /Added project (\S+)/,
  )[1];
  // The replay provider lists its scenarios a moment after the server starts.
  await waitFor(async () => {
    try {
      return serverCli(
        ["thread", "start", projectId, "Hello from the signed app check"]
          .concat(["--title", "Cold click reaches the server", "--provider", "devReplay"])
          .concat(["--model", "showcase", "--json"]),
      );
    } catch {
      return undefined;
    }
  }, "the replay provider");
  // The server runs as the app, and macOS charges the agents it spawns to the app's grants.
  const serverPid = Number(jobPid());
  const serverImage = NodeChildProcess.execFileSync(
    "/usr/sbin/lsof",
    ["-a", "-p", String(serverPid), "-d", "txt", "-Fn"],
    { encoding: "utf8" },
  )
    .split("\n")
    .find((line) => line.startsWith("n"))
    ?.slice(1);
  if (NodeFS.realpathSync(serverImage ?? "") !== NodeFS.realpathSync(executable)) {
    throw new Error(`the server job runs ${serverImage}, not ${executable}`);
  }
  const agent = await waitFor(
    async () =>
      NodeFS.readFileSync(agentProbeLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((entry) => entry.ppid === serverPid || ancestors(entry.pid).includes(serverPid)),
    "an agent the server spawned to probe Full Disk Access",
  );
  const tcc = await waitFor(
    async () => tccAttribution(logSince, serverPid),
    "tccd's record of the agent's Full Disk Access request",
    30_000,
  );
  if (tcc.identifier !== bundleId) {
    throw new Error(`tccd charged the agent's request to ${tcc.identifier}, not ${bundleId}`);
  }
  const granted = agent.result === "listed";
  if (requireFullDiskAccess && !granted) {
    throw new Error(`the agent couldn't list ~/Library/Mail (${agent.result}); tccd: ${tcc.right}`);
  }
  results.push(
    `Privacy: the server job (pid ${serverPid}) runs ${executable} as Node; an agent it spawned (pid ${agent.pid}) asked for ~/Library/Mail and tccd charged it to ${tcc.identifier} (${tcc.right}): Full Disk Access ${granted ? "granted, the agent listed it" : `not granted to ${bundleId}, ${agent.result}`}`,
  );

  const pairingUrl = serverCli(["pair"]).match(/Pairing URL: (\S+)/)[1];
  await page.getByText("Open Environments", { exact: true }).click();
  await page.getByText("Add environment", { exact: true }).first().click();
  await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
  await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
  await page.getByText("1 machine").waitFor({ timeout: 30_000 });
  await page.goto("t3code://app/#/");
  await page.getByText("Cold click reaches the server").first().waitFor({ timeout: 30_000 });
  const sidebarShot = NodePath.join(outDir, "1-old-setup-paired.png");
  await page.screenshot({ path: sidebarShot });
  results.push(
    `Old setup: paired through the UI; sidebar shows the server's thread (${sidebarShot})`,
  );

  // 2. The first attached launch on that profile: Local is the job, the paired connection is gone.
  await browser.close().catch(() => {});
  first.child.kill("SIGTERM");
  await waitFor(
    async () => first.child.exitCode !== null || first.child.signalCode !== null,
    "the paired app to quit",
  );
  const adopted = await launchApp("app-adopted");
  const adoptedPage = await openWindow(adopted.cdpPort);
  await adoptedPage.getByText("Cold click reaches the server").first().waitFor({ timeout: 60_000 });
  const settings = JSON.parse(
    NodeFS.readFileSync(NodePath.join(clientHome, "userdata/desktop-settings.json"), "utf8"),
  );
  if (settings.localEnvironmentEnabled === false) throw new Error("Local is still off");
  if (!NodeFS.existsSync(NodePath.join(clientHome, "userdata/personal-local-attached"))) {
    throw new Error("no adoption marker");
  }
  const adoptedShot = NodePath.join(outDir, "2-attached-adopted.png");
  await adoptedPage.screenshot({ path: adoptedShot });
  results.push(
    `First attached launch: ${await assertAttached(adoptedPage, adopted.child, "adopted")}; Local turned on; thread visible (${adoptedShot})`,
  );
  await adoptedPage.goto("t3code://app/#/settings/connections").catch(() => {});
  await sleep(3_000);
  const environmentsShot = NodePath.join(outDir, "2b-attached-environments.png");
  await adoptedPage.screenshot({ path: environmentsShot });
  results.push(`Environments after adoption (${environmentsShot})`);
  await adoptedPage.goto("t3code://app/#/");

  // 3. A click while it runs: the second launch hands over to the running app and exits.
  const second = await launchApp("app-second");
  const secondExit = await waitFor(
    async () => (second.child.exitCode === null ? undefined : { code: second.child.exitCode }),
    "the second launch to exit",
    30_000,
  );
  if (adopted.child.exitCode !== null) throw new Error("the running app quit on a second launch");
  results.push(
    `Click while running: second launch exited ${secondExit.code}; the first kept running`,
  );

  // 4. Quit, with the server stopped too, then a cold click again.
  await browser.close().catch(() => {});
  adopted.child.kill("SIGTERM");
  await waitFor(
    async () => adopted.child.exitCode !== null || adopted.child.signalCode !== null,
    "the app to quit",
  );
  launchctl("kill", "SIGTERM", `gui/${uid}/${label}`);
  await waitFor(async () => !(await healthy()), "the server to stop");
  const restarted = Date.now();
  const third = await launchApp("app-relaunch");
  await waitFor(healthy, "the app to kickstart the server job", 120_000);
  const relaunchPage = await openWindow(third.cdpPort);
  await relaunchPage
    .getByText("Cold click reaches the server")
    .first()
    .waitFor({ timeout: 60_000 });
  const relaunchShot = NodePath.join(outDir, "3-cold-relaunch.png");
  await relaunchPage.screenshot({ path: relaunchShot });
  results.push(
    `After Quit and a stopped server: the app kickstarted the job and Local came back after ${Date.now() - restarted} ms; ${await assertAttached(relaunchPage, third.child, "relaunch")} (${relaunchShot})`,
  );

  // 5. A fresh profile and a cold Dock click: Local is the server, no pairing step.
  await browser.close().catch(() => {});
  third.child.kill("SIGTERM");
  await waitFor(
    async () => third.child.exitCode !== null || third.child.signalCode !== null,
    "the app to quit",
  );
  launchctl("kill", "SIGTERM", `gui/${uid}/${label}`);
  await waitFor(async () => !(await healthy()), "the server to stop");
  const freshHome = NodePath.join(dir, "fresh-client-home");
  const freshStarted = Date.now();
  const fresh = await launchApp("app-fresh", { clientHome: freshHome });
  await waitFor(healthy, "the fresh app to kickstart the server job", 120_000);
  const freshPage = await openWindow(fresh.cdpPort);
  await freshPage.getByText("Cold click reaches the server").first().waitFor({ timeout: 60_000 });
  for (const prompt of ["This computer is off", "Add environment"]) {
    if (await freshPage.getByText(prompt, { exact: true }).count()) {
      throw new Error(`fresh profile shows "${prompt}"`);
    }
  }
  const freshShot = NodePath.join(outDir, "4-fresh-profile-local.png");
  await freshPage.screenshot({ path: freshShot });
  results.push(
    `Fresh profile, cold click: thread visible after ${Date.now() - freshStarted} ms with no pairing; ${await assertAttached(freshPage, fresh.child, "fresh")} (${freshShot})`,
  );

  const focus = await focusGuard.stop();
  results.push(describeFocusReport(focus));
  if (quiet && focus.stolen.length > 0) throw new Error("a check window came to the front");
  for (const line of results) console.log(line);
  console.log("PASS");
} catch (error) {
  for (const line of results) console.log(line);
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`Logs: ${dir}`);
  process.exitCode = 1;
} finally {
  await focusGuard.stop();
  await browser?.close().catch(() => {});
  for (const child of apps) child.kill("SIGTERM");
  await sleep(2_000);
  for (const child of apps) child.kill("SIGKILL");
  launchctl("bootout", `gui/${uid}/${label}`);
  if (process.exitCode !== 1) NodeFS.rmSync(dir, { recursive: true, force: true });
}
