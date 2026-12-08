// Personal fork: checks fork features in William's configuration (dev Electron, local environment
// off, paired to a second fork server). Usage and what it starts: apps/web/src/personal/README.md.
// Electron gets its own HOME and a mock keychain and is launched directly, never through
// dev-electron.mjs, which would take t3code-dev:// links from the live window.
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
const keep = args.includes("--keep");
const outIndex = args.indexOf("--out");
const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remote-env-"));
const outDir = outIndex === -1 ? dir : NodePath.resolve(args[outIndex + 1]);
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
    await sleep(500);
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

const children = [];
function spawn(command, commandArgs, options) {
  const log = NodeFS.openSync(NodePath.join(dir, `${options.name}.log`), "a");
  const child = NodeChildProcess.spawn(command, commandArgs, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", log, log],
    detached: true,
  });
  children.push(child);
  return child;
}
const readLog = (name) => NodeFS.readFileSync(NodePath.join(dir, `${name}.log`), "utf8");

const serverHome = NodePath.join(dir, "server-home");
const serverBin = NodePath.join(repoRoot, "apps/server/dist/bin.mjs");
const runServerCli = (cliArgs) =>
  NodeChildProcess.execFileSync(
    process.execPath,
    [serverBin, ...cliArgs, "--base-dir", serverHome],
    {
      env: baseEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

let browser;
try {
  // The fork server, with fake build slots that have a build staged.
  const slots = NodePath.join(dir, "slots");
  NodeFS.mkdirSync(NodePath.join(slots, "a"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(slots, "b"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(slots, "state.json"),
    JSON.stringify({
      slots: { a: { sha: "a".repeat(40) }, b: { sha: "b".repeat(40) } },
      staged: "a",
    }),
  );
  NodeFS.symlinkSync(NodePath.join(slots, "b"), NodePath.join(dir, "live"));
  // agentSoul: a vault with a committed SOUL.md (two versions, then an uncommitted edit).
  const vault = NodePath.join(dir, "vault");
  const soulFile = NodePath.join(vault, "agents/probe/SOUL.md");
  NodeFS.mkdirSync(NodePath.dirname(soulFile), { recursive: true });
  const vaultGit = (...gitArgs) =>
    NodeChildProcess.execFileSync("git", ["-C", vault, ...gitArgs], {
      env: {
        ...baseEnv,
        GIT_AUTHOR_NAME: "Sample Writer",
        GIT_AUTHOR_EMAIL: "writer@example.com",
        GIT_COMMITTER_NAME: "Sample Writer",
        GIT_COMMITTER_EMAIL: "writer@example.com",
      },
    });
  vaultGit("init", "-q");
  const soulText = (job) =>
    `# Probe\n\nYou are Probe, a sample agent.\n\n## Job\n${job}\n\n## Boundaries\n- Ask before anything outward-facing.\n`;
  NodeFS.writeFileSync(soulFile, soulText("Check that the soul reaches the model."));
  vaultGit("add", "-f", "agents/probe/SOUL.md");
  vaultGit("commit", "-qm", "Add the Probe soul");
  NodeFS.writeFileSync(
    soulFile,
    soulText("Check that the soul reaches the model, after every compaction too."),
  );
  vaultGit("commit", "-qam", "Probe: survive compaction");
  // The replay agent behind a tee, so the check can read what an ACP agent was sent.
  const acpInput = NodePath.join(dir, "acp-input.log");
  const replayWrapper = NodePath.join(dir, "replay-tee.mjs");
  NodeFS.writeFileSync(
    replayWrapper,
    `import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
const child = ChildProcess.spawn(process.execPath, process.argv.slice(2), {
  stdio: ["pipe", "inherit", "inherit"],
});
process.stdin.on("data", (chunk) => {
  FS.appendFileSync(${JSON.stringify(acpInput)}, chunk);
  child.stdin.write(chunk);
});
process.stdin.on("end", () => child.stdin.end());
child.on("exit", (code) => process.exit(code ?? 0));
`,
  );
  NodeFS.mkdirSync(NodePath.join(serverHome, "userdata"), { recursive: true });
  // Replay (dev) stands in for a paid provider.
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
            commandArgs: [
              replayWrapper,
              NodePath.join(repoRoot, "apps/server/scripts/dev-replay-agent.ts"),
            ],
          },
        },
      },
    }),
  );
  const serverPort = await freePort();
  spawn(
    process.execPath,
    [
      serverBin,
      "serve",
      "--base-dir",
      serverHome,
      "--port",
      String(serverPort),
      "--host",
      "127.0.0.1",
    ],
    {
      name: "server",
      cwd: NodePath.join(repoRoot, "apps/server"),
      env: {
        ...baseEnv,
        T3_PERSONAL_SERVER_SLOTS: slots,
        T3_PERSONAL_SERVER_LIVE: NodePath.join(dir, "live"),
        T3_PERSONAL_SWAP_CMD: "true",
        T3_PERSONAL_SWAP_CANCEL_CMD: "true",
        T3_PERSONAL_VAULT_DIR: vault,
      },
    },
  );
  const pairingUrl = await waitFor(
    async () => readLog("server").match(/Pairing URL: (\S+)/)?.[1],
    "the fork server",
  );

  // A thread on that server, with one open work item.
  const project = NodePath.join(dir, "project");
  NodeFS.mkdirSync(project);
  const projectId = runServerCli(["project", "add", project, "--title", "Remote env check"]).match(
    /Added project (\S+)/,
  )[1];
  // The replay provider lists its scenarios a moment after the server starts.
  const { threadId } = await waitFor(async () => {
    try {
      const output = runServerCli([
        "thread",
        "start",
        projectId,
        "Check the strip",
        "--title",
        "Remote env check",
        "--provider",
        "devReplay",
        "--model",
        "showcase",
        "--json",
      ]);
      return JSON.parse(output.trim().split("\n").at(-1));
    } catch {
      return undefined;
    }
  }, "the replay provider");
  const itemTitle = "Strip shows over a paired desktop";
  NodeChildProcess.execFileSync(
    NodePath.join(repoRoot, "bin/t3-items"),
    [
      "add",
      "--db",
      NodePath.join(serverHome, "userdata/personal-work-items.sqlite"),
      "--thread",
      threadId,
      "--title",
      itemTitle,
      "--status",
      "waiting on William",
      "--no-wake",
    ],
    { env: baseEnv },
  );

  // The renderer, and Electron with the local environment off.
  const webPort = await freePort();
  const deadPort = await freePort();
  const devUrl = `http://127.0.0.1:${webPort}`;
  const clientEnv = {
    ...baseEnv,
    VITE_DEV_SERVER_URL: devUrl,
    VITE_HTTP_URL: `http://127.0.0.1:${deadPort}`,
    VITE_WS_URL: `ws://127.0.0.1:${deadPort}`,
    T3CODE_PORT: String(deadPort),
  };
  spawn(NodePath.join(repoRoot, "node_modules/.bin/vp"), ["dev"], {
    name: "web",
    cwd: NodePath.join(repoRoot, "apps/web"),
    env: { ...clientEnv, PORT: String(webPort), T3CODE_DEV_WEB_HOST: "127.0.0.1" },
  });
  await waitFor(() => fetch(devUrl).then((response) => response.ok), "the web dev server");
  const clientHome = NodePath.join(dir, "client-home");
  NodeFS.mkdirSync(NodePath.join(clientHome, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(clientHome, "userdata/desktop-settings.json"),
    JSON.stringify({ localEnvironmentEnabled: false }),
  );
  NodeFS.mkdirSync(NodePath.join(dir, "home"));
  const cdpPort = await freePort();
  spawn(
    require("electron"),
    [
      `--remote-debugging-port=${cdpPort}`,
      "--use-mock-keychain",
      `--t3code-dev-root=${desktopDir}`,
      "dist-electron/main.cjs",
    ],
    {
      name: "desktop",
      cwd: desktopDir,
      env: { ...clientEnv, HOME: NodePath.join(dir, "home"), T3CODE_HOME: clientHome },
    },
  );
  browser = await waitFor(() => chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`), "Electron");
  const page = await waitFor(
    async () =>
      browser
        .contexts()[0]
        ?.pages()
        .find((candidate) => candidate.url().startsWith("t3code-dev:")),
    "the app window",
  );
  await page.getByText("This computer is off").waitFor({ timeout: 60_000 });

  // Pair it the way William's window was paired.
  await page.getByText("Open Environments", { exact: true }).click();
  await page.getByText("Add environment", { exact: true }).first().click();
  await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
  await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
  await page.getByText("1 machine").waitFor({ timeout: 30_000 });
  const session = NodeChildProcess.execFileSync(
    "sqlite3",
    [
      NodePath.join(serverHome, "userdata/statev2.sqlite"),
      "select method from auth_sessions where client_label like 'T3 Code Desktop%' and revoked_at is null",
    ],
    { encoding: "utf8" },
  ).trim();

  await page.goto("t3code-dev://app/#/");
  await page.getByText("Remote env check").first().click();
  const banner = page.getByTestId("update-swap-banner");
  await banner.waitFor({ timeout: 30_000 });
  await page.getByText(/1 open/).click({ timeout: 30_000 });
  await page.getByText(itemTitle).waitFor({ timeout: 10_000 });
  const screenshot = NodePath.join(outDir, "remote-env-check.png");
  await page.screenshot({ path: screenshot });

  // Palette commands run against the open thread's environment.
  const runCommand = async (title) => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+K");
    const input = page.getByPlaceholder("Search threads · Tab or > for commands");
    await input.waitFor({ timeout: 10_000 });
    await input.fill(`>${title}`);
    await page.getByRole("option", { name: title }).first().click({ timeout: 10_000 });
  };

  // Watch: the ring shows at once and only survives a reload if the server kept the watch.
  await runCommand("Watch this thread");
  await page.locator("[data-watch-mark]").first().waitFor({ timeout: 10_000 });
  await sleep(2_000);
  await page.reload();
  await page.getByText("Remote env check").first().waitFor({ timeout: 30_000 });
  await page.locator("[data-watch-mark]").first().waitFor({ timeout: 30_000 });

  // Default tools opens Settings › Personal, whose list comes from the paired server's fork route.
  await page.getByText("Remote env check").first().click();
  await runCommand("Default tools…");
  const defaults = page.getByTestId("default-tools");
  await defaults.waitFor({ timeout: 10_000 });
  await defaults.getByText("Loading tools…").waitFor({ state: "hidden", timeout: 30_000 });
  const defaultTools = await defaults.locator("[data-default-tool]").count();
  if (defaultTools === 0) throw new Error(`Default tools: ${await defaults.innerText()}`);
  if (!page.url().endsWith("/settings/personal")) throw new Error(`Settings page: ${page.url()}`);
  await page.getByText("Vim mode", { exact: true }).waitFor({ timeout: 10_000 });
  await page.screenshot({ path: NodePath.join(outDir, "remote-env-check-personal-settings.png") });

  // agentSoul: make the thread an agent, point it at the soul, run a turn, and read the dialog.
  await page.goto("t3code-dev://app/#/");
  await page.getByText("Remote env check").first().click({ timeout: 30_000 });
  await runCommand("Make agent: Inner circle");
  await page
    .locator("[data-agents-shelf]")
    .getByText("Remote env check")
    .waitFor({ timeout: 10_000 });
  await runCommand("Agent instructions (SOUL.md)");
  const soulDialog = page.getByTestId("agent-soul-dialog");
  await soulDialog.getByRole("textbox").fill("probe");
  await soulDialog.getByRole("button", { name: "Save" }).click();
  await soulDialog.locator('[data-soul-state="unknown"]').waitFor({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  NodeChildProcess.execFileSync(
    process.execPath,
    [serverBin, "thread", "send", threadId, "Check the soul", "--wait", "--base-dir", serverHome],
    { env: baseEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const acpSoul = NodeFS.readFileSync(acpInput, "utf8").includes("after every compaction too");
  if (!acpSoul) throw new Error("The ACP agent was not sent the committed SOUL.md");
  NodeFS.appendFileSync(soulFile, "- Draft: an edit not committed yet.\n");
  await runCommand("Agent instructions (SOUL.md)");
  await soulDialog.locator('[data-soul-state="applied"]').waitFor({ timeout: 10_000 });
  await soulDialog.getByText("Probe: survive compaction").click();
  const soulShots = [];
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(500);
    const shot = NodePath.join(outDir, `agent-soul-dialog-${scheme}.png`);
    await page.screenshot({ path: shot });
    soulShots.push(shot);
  }
  await page.emulateMedia({ colorScheme: null });

  console.log(`Connection: ${session}`);
  console.log(`Update pill: ${await banner.innerText()}`);
  console.log(`Work items strip: ${itemTitle}`);
  console.log("Watch: kept by the server across a reload");
  console.log(`Settings › Personal: ${defaultTools} default tools listed`);
  console.log(
    `Agent soul: applied after a turn; the ACP agent was sent it (${soulShots.join(", ")})`,
  );
  console.log(`PASS. Screenshot: ${screenshot}`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`Logs: ${dir}`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
  await sleep(1_500);
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  if (!keep && outIndex !== -1 && process.exitCode !== 1)
    NodeFS.rmSync(dir, { recursive: true, force: true });
}
