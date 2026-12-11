// Personal fork: checks a built "T3 Personal.app" in isolation (README: personalApp): cold click,
// pairing, a second launch, and a relaunch after Quit with the server stopped.
//   node apps/desktop/scripts/personal/signed-app-check.mjs --app "<path>/T3 Personal.app" --out <dir>
// Never `open` the bundle here: LaunchServices would apply its real LSEnvironment.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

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
const executable = NodePath.join(
  app,
  "Contents/MacOS",
  NodeChildProcess.execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleExecutable", NodePath.join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim(),
);

const apps = [];
let browser;
const results = [];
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
            commandArgs: [NodePath.join(repoRoot, "apps/server/scripts/dev-replay-agent.ts")],
          },
        },
      },
    }),
  );
  // The server's launchd job, written but not loaded: a cold start after login or a crash.
  const plist = NodePath.join(dir, `${label}.plist`);
  const env = Object.entries({ PATH: baseEnv.PATH, HOME: home, T3CODE_TELEMETRY_ENABLED: "false" })
    .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
    .join("");
  const programArgs = [process.execPath, serverBin, "serve", "--base-dir", serverHome]
    .concat(["--port", String(serverPort), "--host", "127.0.0.1"])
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

  const launchApp = async (name) => {
    const cdpPort = await freePort();
    const log = NodeFS.openSync(NodePath.join(dir, `${name}.log`), "a");
    const child = NodeChildProcess.spawn(
      executable,
      [`--remote-debugging-port=${cdpPort}`, "--use-mock-keychain"],
      {
        env: {
          ...baseEnv,
          HOME: home,
          T3CODE_HOME: clientHome,
          T3CODE_DISABLE_AUTO_UPDATE: "true",
          T3_PERSONAL_USER_DATA_DIR: NodePath.join(clientHome, "userdata/electron"),
          T3_PERSONAL_SERVER_JOB: label,
          T3_PERSONAL_SERVER_URL: serverUrl,
          T3_PERSONAL_SERVER_PLIST: plist,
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

  // 1. Cold click: no server, job not loaded.
  if (await healthy()) throw new Error("the check's server answered before the app started");
  const started = Date.now();
  const first = await launchApp("app-cold");
  await waitFor(healthy, "the app to start the server job", 120_000);
  const serverUp = Date.now() - started;
  const page = await openWindow(first.cdpPort);
  await page.getByText("This computer is off").waitFor({ timeout: 60_000 });
  const windowUp = Date.now() - started;
  results.push(
    `Cold click: the app bootstrapped ${label} (pid ${jobPid()}); server healthy after ${serverUp} ms, window after ${windowUp} ms`,
  );

  // Pair it the way William's window is paired, then show a project in the sidebar.
  const pairingUrl = await waitFor(
    async () => NodeFS.readFileSync(serverLog, "utf8").match(/Pairing URL: (\S+)/)?.[1],
    "the server's pairing URL",
  );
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
  await page.getByText("Open Environments", { exact: true }).click();
  await page.getByText("Add environment", { exact: true }).first().click();
  await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
  await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
  await page.getByText("1 machine").waitFor({ timeout: 30_000 });
  await page.goto("t3code://app/#/");
  await page.getByText("Cold click reaches the server").first().waitFor({ timeout: 30_000 });
  const sidebarShot = NodePath.join(outDir, "signed-app-sidebar.png");
  await page.screenshot({ path: sidebarShot });
  results.push(`Paired through the UI; sidebar shows the server's thread (${sidebarShot})`);

  // 2. A click while it runs: the second launch hands over to the running app and exits.
  const second = await launchApp("app-second");
  const secondExit = await waitFor(
    async () => (second.child.exitCode === null ? undefined : { code: second.child.exitCode }),
    "the second launch to exit",
    30_000,
  );
  if (first.child.exitCode !== null) throw new Error("the running app quit on a second launch");
  results.push(
    `Click while running: second launch exited ${secondExit.code}; the first kept running`,
  );

  // 3. Quit, with the server stopped too, then a cold click again.
  await browser.close().catch(() => {});
  first.child.kill("SIGTERM");
  await waitFor(
    async () => first.child.exitCode !== null || first.child.signalCode !== null,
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
  const relaunchShot = NodePath.join(outDir, "signed-app-cold-relaunch.png");
  await relaunchPage.screenshot({ path: relaunchShot });
  results.push(
    `After Quit and a stopped server: the app kickstarted the job and its window came back paired after ${Date.now() - restarted} ms (${relaunchShot})`,
  );

  for (const line of results) console.log(line);
  console.log("PASS");
} catch (error) {
  for (const line of results) console.log(line);
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`Logs: ${dir}`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  for (const child of apps) child.kill("SIGTERM");
  await sleep(2_000);
  for (const child of apps) child.kill("SIGKILL");
  launchctl("bootout", `gui/${uid}/${label}`);
  if (process.exitCode !== 1) NodeFS.rmSync(dir, { recursive: true, force: true });
}
