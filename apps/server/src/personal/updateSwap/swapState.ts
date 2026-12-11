// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- reads the server tool's slot files and its swap log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * The fork's server runs from two build slots (see the vault's `scripts/t3-personal-server`). Its
 * `state.json` names each slot's sha and the newest build (`staged`); the live slot is wherever the
 * `t3code-personal-server` symlink points.
 */
export interface SlotFiles {
  readonly slotsDir: string;
  readonly liveLink: string;
}

export interface LiveBuild {
  readonly slot: string;
  readonly sha: string;
}

export interface StagedBuild extends LiveBuild {
  readonly builtAt: string | null;
}

export type SwapStateName = "idle" | "waiting" | "swapping" | "failed" | "done";

/** What this server asked for; kept in a file so the server that comes back can finish the story. */
export interface SwapRecord {
  readonly state: Exclude<SwapStateName, "idle">;
  readonly since: string;
  readonly sha: string;
  readonly logPath: string | null;
  readonly message?: string;
  readonly rolledBack?: boolean;
}

/** A finished swap is reported this long, so the window that asked can reload onto it. */
export const DONE_FOR_MS = 10 * 60_000;
/** `restart` with room for a build that is slow to turn healthy and its rollback. */
export const STALLED_AFTER_MS = 30 * 60 * 1000;
/** The server tool ignores turns marked running for longer than this. */
const STALE_TURN_MS = 12 * 3_600_000;

interface SlotState {
  readonly slots?: Record<string, { readonly sha?: string; readonly builtAt?: string }>;
  readonly staged?: string;
}

export async function readSlots(
  files: SlotFiles,
): Promise<{ live: LiveBuild | null; staged: StagedBuild | null }> {
  const state = await NodeFSP.readFile(NodePath.join(files.slotsDir, "state.json"), "utf8")
    .then((text) => JSON.parse(text) as SlotState)
    .catch((): SlotState => ({}));
  const liveSlot = await NodeFSP.readlink(files.liveLink)
    .then((target) => NodePath.basename(target))
    .catch(() => null);
  const slot = (name: string | null | undefined) => {
    const info = name ? state.slots?.[name] : undefined;
    return name && info?.sha ? { slot: name, sha: info.sha, builtAt: info.builtAt ?? null } : null;
  };
  const live = slot(liveSlot);
  return { live: live && { slot: live.slot, sha: live.sha }, staged: slot(state.staged) };
}

export const isReady = (live: LiveBuild | null, staged: StagedBuild | null): boolean =>
  staged !== null && staged.sha !== live?.sha;

/** Running provider turns, counted the way the server tool's idle wait counts them. */
export function countLiveTurns(startedAts: ReadonlyArray<string | null>, now: number): number {
  return startedAts.filter((startedAt) => {
    const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
    return Number.isNaN(started) || now - started <= STALE_TURN_MS;
  }).length;
}

/** The hand-off prints `...; log: <file>` before launchd runs the restart outside the server. */
export function parseLogPath(stdout: string): string | null {
  const matches = [...stdout.matchAll(/log: (\S.*?)\s*$/gm)];
  return matches.at(-1)?.[1] ?? null;
}

type LogProgress =
  | { readonly phase: "waiting" | "swapping" }
  | { readonly exit: number; readonly error: string | null; readonly rolledBack: boolean };

/**
 * Reads the one-shot job's log. The tool logs "restarted on <slot>" once it has swapped, prints
 * "error: ..." on failure ("reverted to slot" when it rolled back), and the job ends with "exit N".
 */
export function readLogProgress(log: string): LogProgress {
  const exit = [...log.matchAll(/^exit (\d+)\s*$/gm)].at(-1);
  if (exit !== undefined) {
    const error = [...log.matchAll(/^error: (.*)$/gm)].at(-1)?.[1]?.trim() ?? null;
    return { exit: Number(exit[1]), error, rolledBack: /reverted to slot/.test(log) };
  }
  return { phase: /restarted on |waiting for health/.test(log) ? "swapping" : "waiting" };
}

const short = (sha: string) => sha.slice(0, 10);

/**
 * The swap's next state from what this server can see: its own live sha and the job's log. A
 * swap is done once the server runs the sha it asked for, whatever the log says.
 */
export function resolveSwap(
  record: SwapRecord | null,
  liveSha: string | null,
  log: string | null,
  now: number,
): SwapRecord | null {
  if (record === null) return null;
  const at = new Date(now).toISOString();
  if (record.state === "done") {
    return now - Date.parse(record.since) > DONE_FOR_MS ? null : record;
  }
  if (record.state === "failed") return record;
  if (liveSha === record.sha) return { ...record, state: "done", since: at };
  if (log === null) {
    return now - Date.parse(record.since) > STALLED_AFTER_MS
      ? { ...record, state: "failed", since: at, message: "The swap stopped without finishing." }
      : record;
  }
  const progress = readLogProgress(log);
  if ("phase" in progress) {
    return progress.phase === record.state ? record : { ...record, state: progress.phase };
  }
  const message =
    progress.exit === 0
      ? `The swap finished, but the server still runs ${liveSha ? short(liveSha) : "another build"}.`
      : (progress.error ?? `The swap exited with code ${progress.exit}.`);
  return { ...record, state: "failed", since: at, message, rolledBack: progress.rolledBack };
}

export async function readRecord(file: string): Promise<SwapRecord | null> {
  return NodeFSP.readFile(file, "utf8")
    .then((text) => JSON.parse(text) as SwapRecord)
    .catch(() => null);
}

export async function writeRecord(file: string, record: SwapRecord | null): Promise<void> {
  if (record === null) {
    await NodeFSP.rm(file, { force: true });
    return;
  }
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, JSON.stringify(record, null, 2));
  await NodeFSP.rename(temporary, file);
}

export async function readLog(logPath: string | null): Promise<string | null> {
  if (logPath === null) return null;
  return NodeFSP.readFile(logPath, "utf8").catch(() => null);
}
