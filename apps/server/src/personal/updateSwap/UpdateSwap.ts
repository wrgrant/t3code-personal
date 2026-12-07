// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- runs the server tool's restart, outside Effect's process layer on purpose.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  countLiveTurns,
  isReady,
  parseLogPath,
  readLog,
  readLogProgress,
  readRecord,
  readSlots,
  resolveSwap,
  type LiveBuild,
  type SlotFiles,
  type StagedBuild,
  type SwapRecord,
  type SwapStateName,
  writeRecord,
} from "./swapState.ts";

export interface UpdateStatus {
  readonly live: LiveBuild | null;
  readonly staged: StagedBuild | null;
  readonly ready: boolean;
  readonly runningTurns: number;
  readonly swap: {
    readonly state: SwapStateName;
    readonly since: string | null;
    readonly sha?: string;
    readonly message?: string;
    readonly rolledBack?: boolean;
  };
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface UpdateSwapDeps {
  readonly files: SlotFiles;
  readonly recordFile: string;
  readonly swapCommand: string;
  readonly cancelCommand: string;
  readonly runCommand: (command: string) => Promise<CommandResult>;
  /** `started_at` of every provider turn the projection marks running. */
  readonly runningTurnStarts: () => Promise<ReadonlyArray<string | null>>;
  readonly now: () => number;
}

export type SwapRefusal = "nothing_staged" | "too_late";

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() ?? "";

export function makeUpdateSwap(deps: UpdateSwapDeps) {
  const current = async (): Promise<{ record: SwapRecord | null; status: UpdateStatus }> => {
    const [{ live, staged }, stored, starts] = await Promise.all([
      readSlots(deps.files),
      readRecord(deps.recordFile),
      deps.runningTurnStarts().catch(() => []),
    ]);
    const inFlight = stored?.state === "waiting" || stored?.state === "swapping";
    const log = inFlight ? await readLog(stored.logPath) : null;
    const record = resolveSwap(stored, live?.sha ?? null, log, deps.now());
    if (JSON.stringify(record) !== JSON.stringify(stored))
      await writeRecord(deps.recordFile, record);
    return {
      record,
      status: {
        live,
        staged,
        ready: isReady(live, staged),
        runningTurns: countLiveTurns(starts, deps.now()),
        swap:
          record === null
            ? { state: "idle", since: null }
            : {
                state: record.state,
                since: record.since,
                sha: record.sha,
                ...(record.message === undefined ? {} : { message: record.message }),
                ...(record.rolledBack ? { rolledBack: true } : {}),
              },
      },
    };
  };

  const status = async () => (await current()).status;

  /** Starts the server tool's `restart`, which waits for running turns and hands itself to launchd. */
  const swap = async (): Promise<UpdateStatus | SwapRefusal> => {
    const { record, status: before } = await current();
    if (record?.state === "waiting" || record?.state === "swapping") return before;
    if (!before.ready || before.staged === null) return "nothing_staged";
    const since = new Date(deps.now()).toISOString();
    // Written before the command runs: the restart may replace this process before it returns.
    const started: SwapRecord = { state: "waiting", since, sha: before.staged.sha, logPath: null };
    await writeRecord(deps.recordFile, started);
    const result = await deps.runCommand(deps.swapCommand);
    const latest = await readRecord(deps.recordFile);
    if (latest?.state !== "waiting") return status();
    await writeRecord(
      deps.recordFile,
      result.code === 0
        ? { ...latest, logPath: parseLogPath(result.stdout) }
        : {
            ...latest,
            state: "failed",
            since: new Date(deps.now()).toISOString(),
            message:
              lastLine(result.stderr) ||
              lastLine(result.stdout) ||
              `The swap command exited ${result.code}.`,
          },
    );
    return status();
  };

  /** Stops a swap that is still waiting for turns, or clears a finished or failed one. */
  const cancel = async (): Promise<UpdateStatus | SwapRefusal> => {
    const { record } = await current();
    if (record === null) return status();
    if (record.state === "swapping") return "too_late";
    if (record.state === "waiting") {
      // The job may have moved on since the record was read.
      const log = await readLog(record.logPath);
      const progress = log === null ? null : readLogProgress(log);
      if (progress !== null && "phase" in progress && progress.phase === "swapping") {
        return "too_late";
      }
      await deps.runCommand(deps.cancelCommand);
    }
    await writeRecord(deps.recordFile, null);
    return status();
  };

  return { status, swap, cancel };
}

const VAULT_TOOL = NodePath.join(
  NodeOS.homedir(),
  "Documents/My vault/scripts/t3-personal-server/t3_personal_server.py",
);

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Every path and command can be pointed at fakes, so a dev server never touches the live slots. */
export function defaultSwapConfig(env: NodeJS.ProcessEnv, stateDir: string) {
  const home = NodeOS.homedir();
  return {
    files: {
      slotsDir:
        env.T3_PERSONAL_SERVER_SLOTS?.trim() ||
        NodePath.join(home, "Code/t3code-personal-server-slots"),
      liveLink:
        env.T3_PERSONAL_SERVER_LIVE?.trim() || NodePath.join(home, "Code/t3code-personal-server"),
    },
    recordFile: NodePath.join(stateDir, "personal", "update-swap.json"),
    // The vault tool swaps only when the pill's click asks; agents can only stage a build.
    swapCommand:
      env.T3_PERSONAL_SWAP_CMD?.trim() ||
      `T3_PERSONAL_SWAP_CLICKED=1 python3 ${quote(VAULT_TOOL)} restart --max-wait 7200`,
    cancelCommand:
      env.T3_PERSONAL_SWAP_CANCEL_CMD?.trim() ||
      `launchctl bootout gui/$(id -u)/local.t3-personal.deploy-once`,
  };
}

/**
 * A login shell, so the launchd job's bare PATH still finds the user's python3. The command must
 * return promptly: the server tool hands its restart to launchd when it runs inside this server.
 */
export const runShellCommand = (command: string): Promise<CommandResult> =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/bin/zsh",
      ["-lc", command],
      { timeout: 120_000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : typeof error.code === "number" ? error.code : 1,
          stdout,
          stderr,
        }),
    );
  });
