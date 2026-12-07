// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- real slot files and symlinks, like the server tool's.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  countLiveTurns,
  DONE_FOR_MS,
  parseLogPath,
  resolveSwap,
  STALLED_AFTER_MS,
  type SwapRecord,
} from "./swapState.ts";
import { type CommandResult, defaultSwapConfig, makeUpdateSwap } from "./UpdateSwap.ts";

const T0 = Date.parse("2026-12-07T12:00:00Z");
const LIVE = "b".repeat(40);
const NEW = "a".repeat(40);

const waiting = (overrides: Partial<SwapRecord> = {}): SwapRecord => ({
  state: "waiting",
  since: new Date(T0).toISOString(),
  sha: NEW,
  logPath: "/log",
  ...overrides,
});

describe("resolveSwap", () => {
  it("is idle without a record and done once the server runs the requested sha", () => {
    assert.isNull(resolveSwap(null, LIVE, null, T0));
    assert.strictEqual(resolveSwap(waiting(), NEW, null, T0 + 5)?.state, "done");
  });

  it("follows the job's log from waiting to swapping", () => {
    const log = "[12:00:00] waiting for 2 running agent turn(s) to finish (up to 7200s):\n";
    assert.strictEqual(resolveSwap(waiting(), LIVE, log, T0)?.state, "waiting");
    const swapping = `${log}[12:10:00] restarted on a (aaaaaaaaaa); waiting for health\n`;
    assert.strictEqual(resolveSwap(waiting(), LIVE, swapping, T0)?.state, "swapping");
  });

  it("fails with the tool's error, and says when it rolled back", () => {
    const log =
      "error: build aaaaaaaaaa did not come up healthy; reverted to slot b (healthy). See log\nexit 1\n";
    const failed = resolveSwap(waiting({ state: "swapping" }), LIVE, log, T0);
    assert.strictEqual(failed?.state, "failed");
    assert.isTrue(failed?.rolledBack);
    assert.match(failed?.message ?? "", /did not come up healthy/);

    const timedOut = resolveSwap(
      waiting(),
      LIVE,
      "error: 3 agent turn(s) still running after 7200s; retry later or pass --force\nexit 1\n",
      T0,
    );
    assert.isFalse(timedOut?.rolledBack);
    assert.match(timedOut?.message ?? "", /still running after 7200s/);
  });

  it("forgets a done swap after a while and fails one that never reported", () => {
    const done = waiting({ state: "done" });
    assert.strictEqual(resolveSwap(done, NEW, null, T0 + 1000)?.state, "done");
    assert.isNull(resolveSwap(done, NEW, null, T0 + DONE_FOR_MS + 1));
    assert.strictEqual(resolveSwap(waiting({ logPath: null }), LIVE, null, T0)?.state, "waiting");
    assert.strictEqual(
      resolveSwap(waiting({ logPath: null }), LIVE, null, T0 + STALLED_AFTER_MS + 1)?.state,
      "failed",
    );
  });
});

describe("swap helpers", () => {
  it("reads the hand-off's log path and counts turns like the tool", () => {
    assert.strictEqual(
      parseLogPath(
        "[12:00:00] running inside the T3 server, so launchd runs `restart --max-wait 7200` outside it once turns finish; log: /Users/x/.local/state/t3-personal-deploy-20261207-1200.log\n",
      ),
      "/Users/x/.local/state/t3-personal-deploy-20261207-1200.log",
    );
    assert.isNull(parseLogPath("nothing here"));
    const hour = 3_600_000;
    const at = (ago: number) => new Date(T0 - ago).toISOString();
    assert.strictEqual(countLiveTurns([at(hour), at(13 * hour), null], T0), 2);
  });
});

function fixture(slots: { live: string; staged?: string }) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "update-swap-"));
  const slotsDir = NodePath.join(dir, "slots");
  NodeFS.mkdirSync(NodePath.join(slotsDir, "a"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(slotsDir, "b"), { recursive: true });
  const writeState = (state: object) =>
    NodeFS.writeFileSync(NodePath.join(slotsDir, "state.json"), JSON.stringify(state));
  writeState({
    slots: {
      b: { sha: LIVE, builtAt: "2026-12-06T12:00:00" },
      ...(slots.staged ? { a: { sha: slots.staged, builtAt: "2026-12-07T12:00:00" } } : {}),
    },
    ...(slots.staged ? { staged: "a" } : { staged: "b" }),
  });
  const liveLink = NodePath.join(dir, "live");
  NodeFS.symlinkSync(NodePath.join(slotsDir, slots.live), liveLink);
  const logPath = NodePath.join(dir, "deploy.log");
  const commands: string[] = [];
  let starts: Array<string | null> = [];
  let now = T0;
  const service = makeUpdateSwap({
    files: { slotsDir, liveLink },
    recordFile: NodePath.join(dir, "state", "personal", "update-swap.json"),
    swapCommand: "swap",
    cancelCommand: "cancel",
    runCommand: async (command): Promise<CommandResult> => {
      commands.push(command);
      return command === "swap"
        ? { code: 0, stdout: `handing off; log: ${logPath}\n`, stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    },
    runningTurnStarts: async () => starts,
    now: () => now,
  });
  return {
    service,
    commands,
    log: (text: string) => NodeFS.appendFileSync(logPath, text),
    setStarts: (next: Array<string | null>) => (starts = next),
    tick: (ms: number) => (now += ms),
    /** What the server tool's restart does: point the live link at the new slot. */
    swapLink: () => {
      NodeFS.rmSync(liveLink);
      NodeFS.symlinkSync(NodePath.join(slotsDir, "a"), liveLink);
    },
  };
}

describe("update swap service", () => {
  it("is not ready when nothing newer is staged, and refuses to swap", async () => {
    const { service, commands } = fixture({ live: "b" });
    const status = await service.status();
    assert.deepStrictEqual(status.live, { slot: "b", sha: LIVE });
    assert.isFalse(status.ready);
    assert.strictEqual(await service.swap(), "nothing_staged");
    assert.deepStrictEqual(commands, []);
  });

  it("swaps a staged build: waits for turns, and the server that comes back reports done", async () => {
    const t = fixture({ live: "b", staged: NEW });
    t.setStarts([new Date(T0).toISOString()]);
    const ready = await t.service.status();
    assert.isTrue(ready.ready);
    assert.deepStrictEqual(ready.staged, { slot: "a", sha: NEW, builtAt: "2026-12-07T12:00:00" });
    assert.strictEqual(ready.runningTurns, 1);

    t.log("waiting for 1 running agent turn(s) to finish (up to 7200s):\n");
    const started = await t.service.swap();
    assert.notStrictEqual(typeof started, "string");
    assert.strictEqual(typeof started === "string" ? null : started.swap.state, "waiting");
    // A second click does not start a second job.
    await t.service.swap();
    assert.deepStrictEqual(t.commands, ["swap"]);

    t.log("restarted on a (aaaaaaaaaa); waiting for health\n");
    assert.strictEqual((await t.service.status()).swap.state, "swapping");
    t.swapLink();
    t.tick(1000);
    const done = await t.service.status();
    assert.strictEqual(done.swap.state, "done");
    assert.strictEqual(done.swap.sha, NEW);
    assert.isFalse(done.ready);
    t.tick(DONE_FOR_MS + 1);
    assert.strictEqual((await t.service.status()).swap.state, "idle");
  });

  it("cancels a waiting swap but not one already restarting", async () => {
    const t = fixture({ live: "b", staged: NEW });
    t.log("waiting for 1 running agent turn(s)\n");
    await t.service.swap();
    const cancelled = await t.service.cancel();
    assert.strictEqual(typeof cancelled === "string" ? null : cancelled.swap.state, "idle");
    assert.deepStrictEqual(t.commands, ["swap", "cancel"]);

    await t.service.swap();
    t.log("restarted on a (aaaaaaaaaa); waiting for health\n");
    assert.strictEqual(await t.service.cancel(), "too_late");
  });

  it("reports a failed swap until it is dismissed", async () => {
    const t = fixture({ live: "b", staged: NEW });
    await t.service.swap();
    t.log(
      "error: build aaaaaaaaaa did not come up healthy; reverted to slot b (healthy)\nexit 1\n",
    );
    const failed = await t.service.status();
    assert.strictEqual(failed.swap.state, "failed");
    assert.isTrue(failed.swap.rolledBack);
    assert.isTrue(failed.ready);
    const dismissed = await t.service.cancel();
    assert.strictEqual(typeof dismissed === "string" ? null : dismissed.swap.state, "idle");
    assert.deepStrictEqual(t.commands, ["swap"]);
  });
});

describe("defaultSwapConfig", () => {
  it("marks the default swap as the pill's click, so the vault tool lets it swap", () => {
    const { swapCommand } = defaultSwapConfig({}, "/state");
    assert.match(swapCommand, /^T3_PERSONAL_SWAP_CLICKED=1 python3 '.+' restart --max-wait 7200$/);
  });

  it("runs an overriding command as given", () => {
    assert.strictEqual(
      defaultSwapConfig({ T3_PERSONAL_SWAP_CMD: "fake-swap" }, "/state").swapCommand,
      "fake-swap",
    );
  });
});
