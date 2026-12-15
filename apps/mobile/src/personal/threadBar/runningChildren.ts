import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";

/**
 * A thread's running children for the phone's subagents button (README: phoneThreadBar): its
 * subagents (same environment, through `lineage`) and the tasks it delegated (any environment,
 * through `delegatedFrom`), at any depth, that are at work now by the desktop sidebar's test
 * (`delegatedChildIsWorking`, read here from the presented `runtime`).
 */
export interface RunningChild {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly provider: string;
  readonly model: string;
  /** Epoch ms the current run started, when known. */
  readonly startedAt: number | null;
  readonly state: string;
}

const key = (environmentId: string, threadId: string) => `${environmentId}:${threadId}`;
const MAX_DEPTH = 8;

export function runningChildren(
  parent: { readonly environmentId: string; readonly threadId: string },
  shells: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<RunningChild> {
  const childrenOf = new Map<string, Array<EnvironmentThreadShell>>();
  const add = (parentKey: string, child: EnvironmentThreadShell) => {
    const list = childrenOf.get(parentKey);
    if (list) list.push(child);
    else childrenOf.set(parentKey, [child]);
  };
  for (const shell of shells) {
    if (shell.archivedAt !== null) continue;
    const lineage = shell.lineage;
    if (
      lineage.relationshipToParent === "subagent" &&
      lineage.sideChat !== true &&
      lineage.parentThreadId !== null &&
      lineage.parentThreadId !== shell.id
    ) {
      add(key(shell.environmentId, lineage.parentThreadId), shell);
    }
    if (shell.delegatedFrom) {
      add(key(shell.delegatedFrom.environmentId, shell.delegatedFrom.threadId), shell);
    }
  }

  const running: Array<RunningChild> = [];
  const seen = new Set([key(parent.environmentId, parent.threadId)]);
  let frontier = [key(parent.environmentId, parent.threadId)];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
    const next: Array<string> = [];
    for (const parentKey of frontier) {
      for (const child of childrenOf.get(parentKey) ?? []) {
        const childKey = key(child.environmentId, child.id);
        if (seen.has(childKey)) continue;
        seen.add(childKey);
        next.push(childKey);
        if (isWorking(child)) running.push(describe(child));
      }
    }
    frontier = next;
  }
  return [...running].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

const isWorking = (shell: EnvironmentThreadShell) =>
  threadRuntimeIsActive(shell.runtime) && shell.blockedOnThreadWait !== true;

function describe(shell: EnvironmentThreadShell): RunningChild {
  const started = shell.runtime?.activityStartedAt ?? shell.latestRun?.startedAt ?? null;
  return {
    environmentId: shell.environmentId,
    threadId: shell.id,
    title: shell.title,
    provider: String(shell.modelSelection.instanceId),
    model: shell.modelSelection.model,
    startedAt: started === null ? null : DateTime.toEpochMillis(DateTime.makeUnsafe(started)),
    state: shell.runtime?.status ?? "running",
  };
}

/** "4m", "1h 5m": how long a child has run, for its row. */
export function formatRunning(startedAt: number | null, now: number): string | null {
  if (startedAt === null) return null;
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
