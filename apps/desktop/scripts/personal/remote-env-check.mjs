// Personal fork: checks fork features in William's configuration. Usage: apps/web/src/personal/README.md.
// Electron runs with its own HOME, never through dev-electron.mjs (it would take t3code-dev:// links).
// Quiet unless `--show`: the window never comes to the front, and focus-guard.mjs fails the check if it does.
import * as NodeChildProcess from "node:child_process";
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
const keep = args.includes("--keep");
const quiet = quietFromArgs(args);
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
const focusGuard = startFocusGuard();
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
  // agentDelivery: David's soul, so his thread batches agent notes and folds background turns.
  NodeFS.mkdirSync(NodePath.join(vault, "agents/david"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(vault, "agents/david/SOUL.md"),
    "# David\n\nYou are David, a sample chief of staff.\n\n## Job\nKeep William's day moving.\n",
  );
  vaultGit("add", "-f", "agents/david/SOUL.md");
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
        // An agent whose turn stays open, so the check can call the MCP tools as it.
        cardAgent: {
          displayName: "Card agent",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: process.execPath,
            commandArgs: [NodePath.join(repoRoot, "apps/server/scripts/acp-mock-agent.ts")],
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
        T3_ACP_REQUEST_LOG_PATH: NodePath.join(dir, "acp-requests.log"),
        T3_ACP_PROMPT_DELAY_MS: "600000",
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
      "--no-wake",
    ],
    { env: baseEnv },
  );

  // workPage: a third thread with more items than the strip shows unfiltered, one asked for by
  // the first thread and handed to a worker, for the Work page, Cmd+K and the strip's filter.
  const workThread = JSON.parse(
    runServerCli([
      "thread",
      "start",
      projectId,
      "Hold the items",
      "--title",
      "Work check",
      "--provider",
      "devReplay",
      "--model",
      "showcase",
      "--json",
    ])
      .trim()
      .split("\n")
      .at(-1),
  ).threadId;
  const workTitles = [
    "Book the venue",
    "Renew the domain",
    "Reply to the school",
    "Order the gift",
    "File the receipts",
    "Fix the gutter",
  ];
  const lookupTitle = "Compress the screen recording";
  for (const [title, extra] of [
    ...workTitles.map((title) => [title, []]),
    [
      lookupTitle,
      ["--requester", threadId, "--worker", threadId, "--note", "Combine the call audio first"],
    ],
  ]) {
    NodeChildProcess.execFileSync(
      NodePath.join(repoRoot, "bin/t3-items"),
      [
        "add",
        "--db",
        NodePath.join(serverHome, "userdata/personal-work-items.sqlite"),
        "--thread",
        workThread,
        "--title",
        title,
        "--no-wake",
        ...extra,
      ],
      { env: baseEnv },
    );
  }

  // A second thread whose agent raises a decision card carrying verbatim text, through the MCP
  // endpoint and credential the server gave that agent.
  const cardText = "Exact words for the post,\n  kept as written.";
  runServerCli([
    "thread",
    "start",
    projectId,
    "Draft the post",
    "--title",
    "Card check",
    "--provider",
    "cardAgent",
    "--model",
    "default",
  ]);
  const mcp = await waitFor(async () => {
    const line = NodeFS.readFileSync(NodePath.join(dir, "acp-requests.log"), "utf8")
      .split("\n")
      .find((entry) => entry.includes('"mcpServers":[{'));
    const env = Object.fromEntries(
      JSON.parse(line).params.mcpServers[0].env.map((entry) => [entry.name, entry.value]),
    );
    return { url: env.T3_ACP_MCP_ENDPOINT, authorization: env.T3_ACP_MCP_AUTHORIZATION };
  }, "the card agent's MCP endpoint");
  // Calls a tool as the agent whose MCP credential `as` is, and returns the response's text.
  const callToolAs = async (as, name, toolArgs) => {
    const headers = {
      authorization: as.authorization,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const post = (body, extra = {}) =>
      fetch(as.url, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: JSON.stringify(body),
      });
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "remote-env-check", version: "1" },
      },
    });
    const session = init.headers.get("mcp-session-id");
    const extra = session
      ? { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" }
      : {};
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, extra);
    const response = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: toolArgs } },
      extra,
    );
    const text = await response.text();
    if (!text.includes('"isError":false')) throw new Error(`${name}: ${text.slice(0, 500)}`);
    return text;
  };
  const callTool = (name, toolArgs) => callToolAs(mcp, name, toolArgs);
  await waitFor(async () => {
    await callTool("item_add", { title: "Post the draft" });
    return true;
  }, "the card agent's turn");
  await callTool("t3_request_decision", {
    item: "W1",
    needs: "review",
    question: "Post this?",
    recommendation: "Yes.",
    attachment: { title: "Draft", text: cardText, open: [{ target: "https://example.com/" }] },
  });
  // workInbox: two more TEST asks from this throwaway thread, one whose steps are a markdown index
  // the Work page opens beside the card, and one whose card shows an image.
  const steps = NodePath.join(dir, "steps");
  NodeFS.mkdirSync(steps);
  const stepsIndex = NodePath.join(steps, "index.md");
  NodeFS.writeFileSync(
    stepsIndex,
    "# Point the test site at the new host\n\n1. Sign in to the registrar (test account).\n2. Open **Advanced DNS** for example.test.\n3. Add an `A` record: host `@`, value `192.0.2.10`, TTL Automatic.\n4. Save, and wait for the green check.\n",
  );
  const poster = NodePath.join(dir, "poster.png");
  NodeFS.copyFileSync(NodePath.join(repoRoot, "apps/web/public/apple-touch-icon.png"), poster);
  const tomorrow = new Date(Date.now() + 86_400_000);
  const due = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  await callTool("item_add", { title: "Point the test site at the new host" });
  await callTool("t3_request_decision", {
    item: "W2",
    needs: "do",
    due,
    question:
      "Add the A record @ → 192.0.2.10 at the test registrar (Advanced DNS), TTL Automatic.",
    recommendation: "Steps beside the card.",
    options: [
      { label: "Done", description: "Saved with its green check" },
      { label: "Later", description: "Ask again tomorrow" },
    ],
    attachment: { open: [{ target: stepsIndex, label: "Steps" }] },
  });
  await callTool("item_add", { title: "Approve the test poster" });
  await callTool("t3_request_decision", {
    item: "W3",
    needs: "review",
    question: "Approve the poster, or say what to change.",
    recommendation: "Approve.",
    attachment: { title: "Poster", image: poster },
  });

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
      env: {
        ...clientEnv,
        HOME: NodePath.join(dir, "home"),
        T3CODE_HOME: clientHome,
        ...(quiet ? QUIET_CHECK_ENV : {}),
      },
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
  // The strip polls its items while the page is visible; quiet mode keeps a covered window visible.
  await page
    .getByText(/1 open/)
    .click({ timeout: 30_000 })
    .catch(async (error) => {
      const visibility = await page.evaluate(() => document.visibilityState);
      throw new Error(`Work strip never showed "1 open" (page ${visibility})`, { cause: error });
    });
  await page.getByText(itemTitle).waitFor({ timeout: 10_000 });
  const screenshot = NodePath.join(outDir, "remote-env-check.png");
  await page.screenshot({ path: screenshot });

  // The card shows its attachment, fetched from the paired server's fork route, below the options.
  // An item card doesn't ask for attention, so its thread sits under Working, not at the top.
  await page.getByText("Working", { exact: true }).click();
  await page.getByText("Card check").first().click();
  const attachment = page.getByRole("region", { name: "Draft", exact: true });
  await attachment.waitFor({ timeout: 30_000 });
  if ((await attachment.innerText()).includes(cardText.split("\n")[1]) !== true)
    throw new Error(`Card attachment: ${await attachment.innerText()}`);
  await page.getByRole("button", { name: "Open example.com" }).waitFor({ timeout: 10_000 });
  await page.screenshot({ path: NodePath.join(outDir, "remote-env-check-card.png") });
  await page.getByText("Remote env check").first().click();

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

  // forkAttribution: Settings › About carries the unofficial-fork attribution (upstream's TRADEMARK.md).
  await page.goto("t3code-dev://app/#/settings/about");
  await page
    .getByText("T3 Personal is an unofficial fork based on the T3 Code source code", {
      exact: false,
    })
    .waitFor({ timeout: 30_000 });
  const aboutShot = NodePath.join(outDir, "remote-env-check-about.png");
  await page.screenshot({ path: aboutShot });

  // workPage: the sidebar's Work entry lists every thread's items from the paired server; search
  // finds one, a selected row's Open thread shows the owner thread with the item's details, and
  // Cmd+K finds it by words.
  await page.goto("t3code-dev://app/#/");
  await page.getByRole("button", { name: "Work", exact: true }).click({ timeout: 30_000 });
  const workSearch = page.getByRole("searchbox", { name: "Search work items" });
  await workSearch.waitFor({ timeout: 10_000 });
  const workRows = page.getByTestId("work-row");
  await workRows.filter({ hasText: itemTitle }).waitFor({ timeout: 30_000 });
  const workRowCount = await workRows.count();
  if (workRowCount !== workTitles.length + 5)
    throw new Error(`Work page: ${workRowCount} rows, expected ${workTitles.length + 5}`);
  const workShots = [];
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(500);
    const shot = NodePath.join(outDir, `work-page-${scheme}.png`);
    await page.screenshot({ path: shot });
    workShots.push(shot);
  }
  await workSearch.fill("call audio");
  await waitFor(
    async () => ((await workRows.count()) === 1 ? true : undefined),
    "the Work page search",
    10_000,
  );
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(500);
    await page.screenshot({ path: NodePath.join(outDir, `work-page-search-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: null });
  await workRows.first().click();
  await page
    .getByTestId("work-detail")
    .getByRole("button", { name: "Open thread" })
    .click({ timeout: 10_000 });
  const workDetails = page.getByTestId("work-item-details");
  await workDetails.waitFor({ timeout: 30_000 });
  if (!(await workDetails.innerText()).includes("Combine the call audio first"))
    throw new Error(`Item details: ${await workDetails.innerText()}`);
  const stripFilter = page.getByRole("searchbox", { name: "Filter work items" });
  await stripFilter.fill("gutter");
  await page.getByText("Book the venue").waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByText("Fix the gutter").waitFor({ timeout: 10_000 });
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(500);
    await page.screenshot({ path: NodePath.join(outDir, `work-strip-filter-${scheme}.png`) });
  }
  await stripFilter.fill("");
  await page.emulateMedia({ colorScheme: null });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+K");
  await page.getByPlaceholder("Search threads · Tab or > for commands").fill("screen recording");
  await page.getByRole("option", { name: new RegExp(lookupTitle) }).waitFor({ timeout: 30_000 });
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(500);
    await page.screenshot({ path: NodePath.join(outDir, `work-palette-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: null });
  await page.keyboard.press("Escape");

  // workInbox: Waiting on you splits by kind of ask; a row shows its next action; selecting it
  // shows the card beside the list with its markdown steps open, and answering it there closes
  // the TEST item in the throwaway thread.
  await page.goto("t3code-dev://app/#/");
  await page.getByRole("button", { name: "Work", exact: true }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Waiting on you" }).click({ timeout: 10_000 });
  const kinds = page.getByRole("group", { name: "Kind of ask" });
  await kinds.getByRole("button", { name: "All waiting 3" }).waitFor({ timeout: 30_000 });
  await kinds.getByRole("button", { name: "Review 2" }).waitFor({ timeout: 10_000 });
  await kinds.getByRole("button", { name: "Next action 1" }).waitFor({ timeout: 10_000 });
  const inboxShots = [];
  const shoot = async (name) => {
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await sleep(600);
      const shot = NodePath.join(outDir, `${name}-${scheme}.png`);
      await page.screenshot({ path: shot });
      inboxShots.push(shot);
    }
    await page.emulateMedia({ colorScheme: null });
  };
  const dnsRow = page.getByRole("option", { name: /Point the test site at the new host/ });
  const nextAction = await dnsRow.getByTestId("next-action").innerText();
  if (!nextAction.startsWith("Next action") || !nextAction.includes("192.0.2.10"))
    throw new Error(`Next action line: ${nextAction}`);
  await shoot("work-inbox-rows");
  await dnsRow.click();
  const detail = page.getByTestId("work-detail");
  const dnsCard = detail.getByRole("region", { name: /Point the test site/ });
  await dnsCard.getByRole("button", { name: "Done" }).waitFor({ timeout: 30_000 });
  // The steps are a markdown file, shown rendered.
  await detail
    .getByTestId("rendered-markdown")
    .getByRole("heading", { name: "Point the test site at the new host" })
    .waitFor({ timeout: 30_000 });
  await detail.getByText("Sign in to the registrar").waitFor({ timeout: 30_000 });
  await shoot("work-inbox-card-steps");
  await page.keyboard.press("Escape");
  await page.getByRole("option", { name: /Approve the test poster/ }).click();
  await detail.getByRole("img", { name: "Poster" }).waitFor({ timeout: 30_000 });
  await shoot("work-inbox-card-image");
  await page.keyboard.press("Escape");
  await dnsRow.click();
  await dnsCard.getByRole("button", { name: "Done" }).click({ timeout: 30_000 });
  // The pane moves on to the next ask, noting the answer just given.
  await detail.getByText("Answered W2: Done").waitFor({ timeout: 30_000 });
  await detail.getByRole("region", { name: /Post the draft|Approve the test poster/ }).waitFor({
    timeout: 30_000,
  });
  await shoot("work-inbox-answered");
  await waitFor(
    async () =>
      NodeChildProcess.execFileSync(
        NodePath.join(repoRoot, "bin/t3-items"),
        ["list", "--all", "--db", NodePath.join(serverHome, "userdata/personal-work-items.sqlite")],
        { env: baseEnv, encoding: "utf8" },
      ).match(/"title": "Point the test site at the new host",\s+"status": "done"/u)
        ? true
        : undefined,
    "the answered TEST item to close",
    30_000,
  );

  // chatAnswers: William answers an ask in a chat instead of on its card. The chat thread's own
  // agent records his answer with t3_record_answer: the card closes as a click closes it, marked
  // as from chat, and the owner thread gets the answer as its follow-up.
  await callTool("item_add", { title: "Pick the newsletter layout" });
  await callTool("t3_request_decision", {
    item: "W4",
    needs: "input",
    question: "One column or two for the winter newsletter?",
    recommendation: "Two columns: the photos sit beside the dates.",
    options: [
      { label: "One column", description: "Simpler on phones" },
      { label: "Two columns", description: "Photos beside the dates" },
    ],
    attachment: {
      title: "Layout notes",
      text: "## Winter newsletter\n\n- **Two columns**: photos beside the dates\n- One column: simpler on phones",
    },
  });
  await page.goto("t3code-dev://app/#/");
  await page.getByRole("button", { name: "Work", exact: true }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Waiting on you" }).click({ timeout: 10_000 });
  await page.getByRole("option", { name: /Pick the newsletter layout/ }).click({ timeout: 30_000 });
  const layoutNotes = detail.getByRole("region", { name: "Layout notes" });
  await layoutNotes
    .getByRole("heading", { name: "Winter newsletter" })
    .waitFor({ timeout: 30_000 });
  const chatShots = [];
  const shootChat = async (name) => {
    await shoot(name);
    chatShots.push(...inboxShots.slice(-2));
  };
  await shootChat("chat-answer-1-card");
  await page.keyboard.press("Escape");

  const mcpLines = () =>
    NodeFS.readFileSync(NodePath.join(dir, "acp-requests.log"), "utf8")
      .split("\n")
      .filter((entry) => entry.includes('"mcpServers":[{'));
  const credentialsBefore = mcpLines().length;
  const chatThread = JSON.parse(
    runServerCli([
      "thread",
      "start",
      projectId,
      "Walk me through today's asks",
      "--title",
      "Chief of staff",
      "--provider",
      "cardAgent",
      "--model",
      "default",
      "--json",
    ])
      .trim()
      .split("\n")
      .at(-1),
  ).threadId;
  const chatMcp = await waitFor(async () => {
    const line = mcpLines().slice(credentialsBefore).at(-1);
    if (line === undefined) return undefined;
    const env = Object.fromEntries(
      JSON.parse(line).params.mcpServers[0].env.map((entry) => [entry.name, entry.value]),
    );
    return { url: env.T3_ACP_MCP_ENDPOINT, authorization: env.T3_ACP_MCP_AUTHORIZATION };
  }, "the chat agent's MCP endpoint");
  // William types his answer in the chat, as he would in David's thread.
  await page.goto(`t3code-dev://app/#/`);
  await page.getByText("Chief of staff").first().click({ timeout: 30_000 });
  const composer = page.locator('[contenteditable="true"]').last();
  await composer.click({ timeout: 30_000 });
  await page.keyboard.type("Two columns for the newsletter, the photos should sit by the dates.");
  await page.keyboard.press("Enter");
  await page
    .getByText("Two columns for the newsletter, the photos should sit by the dates.")
    .first()
    .waitFor({ timeout: 30_000 });
  // The window shows the message before the server commits it; an agent sees it only after.
  await waitFor(
    async () =>
      NodeChildProcess.execFileSync(
        "sqlite3",
        [
          NodePath.join(serverHome, "userdata/statev2.sqlite"),
          `select count(*) from orchestration_v2_projection_messages where thread_id = '${chatThread}' and json_extract(payload_json, '$.creationSource') = 'web'`,
        ],
        { encoding: "utf8" },
      ).trim() === "1"
        ? true
        : undefined,
    "William's chat message on the server",
    30_000,
  );
  const cards = await callToolAs(chatMcp, "t3_list_decisions", {});
  const toolResult = (text) => {
    const body = JSON.parse(text.slice(text.indexOf("{")).split("\n")[0]).result;
    return body.structuredContent ?? JSON.parse(body.content[0].text);
  };
  const layoutItem = toolResult(cards).cards.find(
    (card) => card.title === "Pick the newsletter layout",
  )?.itemId;
  if (layoutItem === undefined) throw new Error(`t3_list_decisions: ${cards.slice(0, 800)}`);
  // A message id the chat doesn't hold is refused, and nothing is recorded.
  const refused = await callToolAs(chatMcp, "t3_record_answer", {
    item: layoutItem,
    answer: "Two columns",
    messageId: "not-a-message",
  }).catch((error) => String(error));
  if (!refused.includes("No message not-a-message")) throw new Error(`Refusal: ${refused}`);
  const recorded = await callToolAs(chatMcp, "t3_record_answer", {
    item: layoutItem,
    answer: "Two columns",
  });
  if (!recorded.includes("From William in chat, via"))
    throw new Error(`t3_record_answer: ${recorded.slice(0, 800)}`);
  await shootChat("chat-answer-2-chat");
  const itemsDb = NodePath.join(serverHome, "userdata/personal-work-items.sqlite");
  await waitFor(
    async () =>
      NodeChildProcess.execFileSync(
        NodePath.join(repoRoot, "bin/t3-items"),
        ["list", "--all", "--db", itemsDb],
        { env: baseEnv, encoding: "utf8" },
      ).match(/"title": "Pick the newsletter layout",\s+"status": "done"/u)
        ? true
        : undefined,
    "the item answered in chat to close",
    30_000,
  );
  const history = NodeChildProcess.execFileSync(
    "sqlite3",
    [itemsDb, `select state, history from decision_cards where item_id = '${layoutItem}'`],
    { encoding: "utf8" },
  ).trim();
  if (!history.startsWith("answered|") || !history.includes("From William in chat, via"))
    throw new Error(`Card history: ${history}`);
  // The owner thread gets the answer, with where he gave it, as a click's answer arrives.
  await page.getByText("Card check").first().click({ timeout: 30_000 });
  await page
    .getByText(/From William in chat, via/)
    .first()
    .waitFor({ timeout: 30_000 });
  await shootChat("chat-answer-3-owner");
  const chatHistory = history.split("|").slice(1).join("|");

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

  // memoryRecall: the same first message with recall off (before) and on (after), a follow-up
  // that adds nothing, and an unrelated first message. Uses the vault-search daemon on this Mac.
  const recallAsk =
    "Can you combine the call audio with my screen recording so I have one video of the meeting?";
  const startThread = (title, message) =>
    JSON.parse(
      runServerCli([
        "thread",
        "start",
        projectId,
        message,
        "--title",
        title,
        "--provider",
        "devReplay",
        "--model",
        "showcase",
        "--json",
      ])
        .trim()
        .split("\n")
        .at(-1),
    ).threadId;
  const recallDb = NodePath.join(serverHome, "userdata/personal/memory-recall.sqlite");
  const recallRows = (thread) =>
    NodeChildProcess.execFileSync(
      "sqlite3",
      [recallDb, `select message_id, recall_json from recalls where thread_id = '${thread}'`],
      { encoding: "utf8" },
    ).trim();
  // A row click can land as a hover while the sidebar settles; try until the thread opens.
  const openThread = async (title) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await page.getByText(title, { exact: true }).first().click({ timeout: 30_000 });
      const opened = await page
        .getByText(recallAsk)
        .first()
        .waitFor({ timeout: 6_000 })
        .then(() => true)
        .catch(() => false);
      if (opened) return;
    }
    await page.screenshot({ path: NodePath.join(dir, `debug-${title}.png`) });
    throw new Error(`Could not open ${title}`);
  };
  startThread("Recall off", recallAsk);
  await page.keyboard.press("Escape");
  await soulDialog.waitFor({ state: "hidden", timeout: 10_000 });
  await page.goto("t3code-dev://app/#/");
  await openThread("Recall off");
  await sleep(3_000);
  if ((await page.getByTestId("recalled-context-line").count()) !== 0)
    throw new Error("Recall showed a line while it was off");
  await page.getByText(recallAsk).first().scrollIntoViewIfNeeded();
  await sleep(500);
  await page.screenshot({ path: NodePath.join(outDir, "memory-recall-before.png") });
  await runCommand("Default tools…");
  const recallSwitch = page.getByRole("switch", { name: "First-message recall" });
  await recallSwitch.waitFor({ timeout: 30_000 });
  await recallSwitch.click();
  await page.getByText("Note lift", { exact: true }).waitFor({ timeout: 10_000 });
  await page
    .locator("#personal-memory-recall")
    .screenshot({ path: NodePath.join(outDir, "memory-recall-settings.png") })
    .catch(() => page.screenshot({ path: NodePath.join(outDir, "memory-recall-settings.png") }));
  const recallThread = startThread("Recall on", recallAsk);
  const firstRecall = await waitFor(async () => recallRows(recallThread) || undefined, "a recall");
  if (!firstRecall.includes("memory/meeting-notes-in-wispr-flow.md"))
    throw new Error(`Recall missed the Wispr note: ${firstRecall}`);
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      serverBin,
      "thread",
      "send",
      recallThread,
      "And trim the first ten minutes of the call audio too.",
      "--wait",
      "--base-dir",
      serverHome,
    ],
    { env: baseEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const followUp = recallRows(recallThread);
  if (followUp.split("\n").length !== 1) throw new Error(`A follow-up recalled: ${followUp}`);
  const giftThread = startThread("Recall gift", "gift ideas");
  await sleep(5_000);
  const giftRecall = recallRows(giftThread);
  const giftNotes =
    giftRecall === "" ? [] : JSON.parse(giftRecall.split("|").slice(1).join("|")).notes;
  if (giftNotes.length !== 0) throw new Error(`"gift ideas" recalled notes: ${giftRecall}`);
  await page.goto("t3code-dev://app/#/");
  await openThread("Recall on");
  const recallLine = page.getByTestId("recalled-context-line");
  await recallLine.waitFor({ timeout: 30_000 });
  const recallSummary = await recallLine.innerText();
  await recallLine.click();
  const wispr = page.getByText("Wispr Flow", { exact: false }).first();
  await wispr.waitFor({ timeout: 10_000 });
  await page.getByText(recallAsk).first().scrollIntoViewIfNeeded();
  await sleep(500);
  await page.screenshot({ path: NodePath.join(outDir, "memory-recall-after.png") });

  // agentDelivery (W67 slice 2): routine notes ride William's next message in David's thread and
  // show as one quiet line under it; a turn an agent's message started folds whole; the palette
  // lists the thread's notes, FYI ones included. `T3_CHECK_BEFORE=1` only takes the screenshots,
  // for a build without the feature.
  const before = process.env.T3_CHECK_BEFORE === "1";
  const deliveryShot = (name) =>
    page.screenshot({
      path: NodePath.join(outDir, `agent-delivery-${name}${before ? "-before" : ""}.png`),
    });
  const davidThread = startThread("David", "Good morning");
  // A row click can land as a hover while the sidebar settles; try until the thread opens.
  const openThreadById = async (title, id) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await page.getByText(title, { exact: true }).first().click({ timeout: 30_000 });
      const hash = await waitFor(
        async () => {
          const current = new URL(page.url()).hash;
          return decodeURIComponent(current).includes(id) ? current : undefined;
        },
        title,
        6_000,
      ).catch(() => undefined);
      if (hash) return hash;
    }
    throw new Error(`Could not open ${title}`);
  };
  await page.goto("t3code-dev://app/#/");
  await openThreadById("David", davidThread);
  await runCommand("Make agent: Inner circle");
  await page.locator("[data-agents-shelf]").getByText("David").waitFor({ timeout: 10_000 });
  await runCommand("Agent instructions (SOUL.md)");
  await soulDialog.getByRole("textbox").fill("david");
  await soulDialog.getByRole("button", { name: "Save" }).click();
  await sleep(1_000);
  await page.keyboard.press("Escape");
  const routine = [
    "Nightly backup finished green (412 files).",
    "W12 merged into personal/main; staged build is ready on the pill.",
    "Calendar sync: two new events tomorrow, no conflicts.",
    "Inbox triage moved 9 newsletters to Later.",
    "The garage inventory scan found 3 unlabelled bins.",
    "Weekly review prep: 4 projects have no next action.",
  ];
  for (const [index, message] of routine.entries()) {
    const sent = await callTool("t3_thread_send", {
      threadId: davidThread,
      message,
      delivery: "routine",
      clientRequestId: `note-${index + 1}`,
    });
    if (!before && !sent.includes("batched")) throw new Error(`A routine note went out: ${sent}`);
  }
  await callTool("t3_thread_send", {
    threadId: davidThread,
    message: "FYI the backup rotated its keys; nothing to do.",
    delivery: "fyi",
    clientRequestId: "note-fyi",
  });
  // William's own message starts the turn the notes ride.
  const davidComposer = page.locator('[contenteditable="true"]').last();
  await davidComposer.click({ timeout: 30_000 });
  await page.keyboard.type("Morning, anything I need to know?");
  await page.keyboard.press("Enter");
  await page.getByText("Morning, anything I need to know?").first().waitFor({ timeout: 30_000 });
  const notesLine = page.getByTestId("agent-notes-line");
  let notesSummary = "";
  if (before) {
    await sleep(8_000);
    await deliveryShot("1-turn");
  } else {
    await notesLine.waitFor({ timeout: 30_000 });
    notesSummary = (await notesLine.innerText()).trim();
    if (notesSummary !== "6 agent notes") throw new Error(`Notes line: "${notesSummary}"`);
    await deliveryShot("1-turn");
    await notesLine.click();
    await page.getByTestId("agent-notes-list").getByText("Card check").first().waitFor();
    await deliveryShot("2-notes-open");
    await notesLine.click();
  }
  // A message from an agent starts a background turn; once it ends, the turn folds whole.
  await callTool("t3_thread_send", {
    threadId: davidThread,
    message: "Need your call on the release date for the newsletter.",
    delivery: "now",
  });
  await page
    .getByText("Need your call on the release date", { exact: false })
    .first()
    .waitFor({ timeout: 30_000 })
    .catch(() => {});
  await sleep(10_000);
  let foldLabel = "";
  if (!before) {
    const fold = page.getByText(/^Background · /u).first();
    await fold.waitFor({ timeout: 60_000 });
    foldLabel = (await fold.innerText()).trim();
  }
  await deliveryShot("3-background-fold");
  // A routine note goes along with a work-item wake: the wake's row shows the note's line, and
  // the turn the wake started folds as Background (review 2, M1 and M2).
  let wakeSummary = "";
  let wakeFolds = 0;
  if (!before) {
    await callTool("t3_thread_send", {
      threadId: davidThread,
      message: "Export job finished; 3 files uploaded.",
      delivery: "routine",
      clientRequestId: "note-wake",
    });
    await callTool("item_add", { title: "Check the export", ownerThreadId: davidThread });
    const wakeLine = page.getByTestId("agent-notes-line").nth(1);
    await wakeLine.waitFor({ timeout: 60_000 });
    wakeSummary = (await wakeLine.innerText()).trim();
    if (wakeSummary !== "1 agent note") throw new Error(`Wake notes line: "${wakeSummary}"`);
    // The wake's own turn folds: a fold label follows the wake's row. A count of every fold would
    // not do, because the thread's first (CLI-started) turn folds too and the timeline unmounts
    // its oldest rows as new ones arrive, so the total need not rise.
    const foldAfterWake = () =>
      page.evaluate(() => {
        const text = document.querySelector("main")?.innerText ?? "";
        const wake = text.lastIndexOf("Assigned W1 Check the export");
        return wake !== -1 && /^Background · /mu.test(text.slice(wake));
      });
    await waitFor(foldAfterWake, "the wake's turn to fold", 120_000);
    wakeFolds = await page.getByText(/^Background · /u).count();
    if (await page.getByText(/^Working for /u).count()) throw new Error("A turn is still working");
    await wakeLine.click();
    await page.getByTestId("agent-notes-list").getByText("Export job finished").first().waitFor();
    await deliveryShot("5-wake-notes");
    await wakeLine.click();
  }
  if (!before) {
    await runCommand("Agent notes for this thread");
    const notesDialog = page.getByTestId("agent-notes");
    await notesDialog.getByText("rotated its keys", { exact: false }).waitFor({ timeout: 10_000 });
    await deliveryShot("4-notes-dialog");
    await page.keyboard.press("Escape");
  }

  // Call unit: a call set on the store (no audio). On its thread the controls sit in one unit
  // right before the model picker, no pill; elsewhere the pill leads back. Idle: the call button
  // there, no mic. 1440 and 900 px. `T3_CHECK_BEFORE=1` only takes the screenshots.
  const viewport = await page.context().newCDPSession(page);
  const callShots = [];
  const callShot = async (name, clip) => {
    const file = `call-${name}${before ? "-before" : ""}`;
    await page.screenshot({
      path: NodePath.join(outDir, `${file}.png`),
      ...(clip ? { clip } : {}),
    });
    callShots.push(file);
  };
  const composerClip = async () => {
    const box = await page.locator('[data-chat-composer-stack="true"]').first().boundingBox();
    return {
      x: Math.max(0, box.x - 16),
      y: Math.max(0, box.y - 16),
      width: box.width + 32,
      height: box.height + 32,
    };
  };
  // The call unit sits right before the model picker, and the row fits without overflowing.
  const composerRowOrder = () =>
    page
      .locator('[data-chat-composer-footer="true"]')
      .first()
      .evaluate((row) => {
        if (row.querySelector('button[aria-label="Start voice input"]'))
          throw new Error("The dictation mic shows with its setting off");
        const unit = row.querySelector("[data-voice-call-unit]");
        const picker = row.querySelector('[data-chat-provider-model-picker="true"]');
        if (!unit || !picker) throw new Error("The call unit or the model picker is missing");
        const buttons = [...row.querySelectorAll("button")].filter(
          (b) => b.getClientRects().length,
        );
        const next = buttons.find(
          (b) =>
            !unit.contains(b) && unit.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
        if (next !== picker && !picker.contains(next))
          throw new Error("The call unit is not right before the model picker");
        if (row.scrollWidth > row.clientWidth + 1)
          throw new Error(`The composer row overflows at ${window.innerWidth} px`);
        return buttons.map((b) => b.getAttribute("aria-label") ?? b.innerText.trim()).join(" | ");
      });
  let composerRow = "";
  // Composer close-ups at both widths, light and dark, and the whole window at 1440.
  const shootComposer = async (state) => {
    for (const width of [1440, 900]) {
      await viewport.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 0,
        mobile: false,
      });
      await page.mouse.move(0, 0);
      await sleep(500);
      if (!before) composerRow = await composerRowOrder();
      for (const scheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: scheme });
        await sleep(300);
        await callShot(`${state}-${width}-${scheme}`, await composerClip());
        if (width === 1440) await callShot(`${state}-window-${scheme}`);
      }
      await page.emulateMedia({ colorScheme: "light" });
    }
    await viewport.send("Emulation.clearDeviceMetricsOverride");
  };
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("t3code-dev://app/#/");
  const callHash = await openThreadById("David", davidThread);
  const [callEnvironmentId, callThreadId] = callHash
    .match(/^#\/([^/]+)\/([^/?]+)/)
    .slice(1)
    .map(decodeURIComponent);
  await page.evaluate(
    async ({ environmentId, threadId }) => {
      const { useVoiceCallStore } = await import("/src/personal/voice/voiceCallStore.ts");
      useVoiceCallStore.setState({
        phase: "live",
        threadRef: { environmentId, threadId },
        callEngine: "codex",
        callId: "call_pill_check",
        startedAt: Date.now() - 192_000,
        heardAt: Date.now() - 60_000,
        voiceAt: Date.now() - 60_000,
      });
    },
    { environmentId: callEnvironmentId, threadId: callThreadId },
  );
  await page
    .locator(before ? "[data-voice-call-bar]" : "[data-voice-call-unit] [data-voice-call-bar]")
    .first()
    .waitFor({ timeout: 10_000 });
  if (!before) {
    if ((await page.locator("[data-voice-call-pill]").count()) !== 0)
      throw new Error("The pill shows on the call's own thread");
    // One set of call controls: no doubled Hang up, and one mic icon (Mute).
    for (const control of ["Hang up", "Mute"]) {
      const count = await page.getByRole("button", { name: control, exact: true }).count();
      if (count !== 1) throw new Error(`${count} "${control}" buttons on the call's thread`);
    }
  }
  await shootComposer("in-call");
  await page.getByText("Recall off", { exact: true }).first().click({ timeout: 30_000 });
  await waitFor(async () => new URL(page.url()).hash !== callHash || undefined, "another thread");
  await page.locator("[data-voice-call-pill]").first().waitFor({ timeout: 10_000 });
  await page.mouse.move(0, 0);
  await sleep(500);
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(300);
    await callShot(`other-thread-window-${scheme}`);
  }
  await page.emulateMedia({ colorScheme: "light" });
  let backLabel = "";
  if (!before) {
    const stray = await page
      .locator('[data-chat-composer-footer="true"] [data-voice-call-unit]')
      .count();
    if (stray !== 0) throw new Error("Another thread's composer shows the call");
    const back = page.locator("[data-voice-call-back]");
    backLabel = (await back.innerText()).replace(/\s+/g, " ").trim();
    // The call started 3:12 ago; screenshots in between take longer on a busy or throttled Mac.
    if (!/David · 3:[1-5]\d$/.test(backLabel)) {
      throw new Error(`Call pill back button: "${backLabel}"`);
    }
    for (const control of ["Mute", "Hang up"])
      await page.getByRole("button", { name: control, exact: true }).waitFor({ timeout: 5_000 });
    await back.click();
    await waitFor(
      async () => new URL(page.url()).hash === callHash || undefined,
      "back to the call",
    );
    await page.locator("[data-voice-call-unit] [data-voice-call-bar]").waitFor({ timeout: 5_000 });
    if ((await page.locator("[data-voice-call-pill]").count()) !== 0)
      throw new Error("The pill shows on the call's own thread after going back");
  }
  await page.evaluate(async () => {
    const { dismissCall } = await import("/src/personal/voice/voiceCallStore.ts");
    dismissCall();
  });
  await page.locator('[data-chat-composer-footer="true"]').first().waitFor({ timeout: 10_000 });
  await page.locator("[data-voice-call-button]").first().waitFor({ timeout: 10_000 });
  await shootComposer("idle");

  console.log(`Connection: ${session}`);
  console.log(`Update pill: ${await banner.innerText()}`);
  console.log(`Work items strip: ${itemTitle}`);
  console.log("Decision card: its text attachment and Open button show");
  console.log("Watch: kept by the server across a reload");
  console.log(
    `Work page: ${workRowCount} items across threads; search, row details, strip filter and Cmd+K found "${lookupTitle}" (${workShots.join(", ")})`,
  );
  console.log(
    `Work inbox: kinds counted, next action shown, card answered beside the list with its markdown steps and image; the TEST item closed (${inboxShots.length} screenshots)`,
  );
  console.log(
    `Chat answers: a missing message refused; William's message in ${chatThread} closed the card and item and reached the owner; card history ${chatHistory} (${chatShots.join(", ")})`,
  );
  console.log(`Settings › Personal: ${defaultTools} default tools listed`);
  console.log(`Settings › About: the unofficial-fork attribution shows (${aboutShot})`);
  console.log(
    `Agent soul: applied after a turn; the ACP agent was sent it (${soulShots.join(", ")})`,
  );
  console.log(
    `Memory recall: "${recallSummary.trim()}" on the first message (Wispr note), nothing on the follow-up; "gift ideas": ${
      giftRecall === ""
        ? "nothing"
        : `no notes, ${JSON.parse(giftRecall.split("|").slice(1).join("|"))
            .threads.map((t) => t.title)
            .join(", ")}`
    }`,
  );
  console.log(
    before
      ? "Agent delivery: before screenshots only"
      : `Agent delivery: "${notesSummary}" under William's message; "${foldLabel}" for the agent-started turn; "${wakeSummary}" under the work-item wake, whose turn folds too (a Background fold follows the wake's row; ${wakeFolds} fold labels in the thread); the notes list shows the FYI note`,
  );
  console.log(
    before
      ? `Composer call unit: before screenshots only (${callShots.join(", ")})`
      : `Composer call unit: one shaded unit right before the model picker on the call's thread, no pill; another thread's pill led back ("${backLabel}"); idle row, no mic: ${composerRow} (${callShots.join(", ")})`,
  );
  const focus = await focusGuard.stop();
  console.log(describeFocusReport(focus));
  if (quiet && focus.stolen.length > 0) throw new Error("a check window came to the front");
  console.log(`PASS. Screenshot: ${screenshot}`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`Logs: ${dir}`);
  process.exitCode = 1;
} finally {
  await focusGuard.stop();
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
