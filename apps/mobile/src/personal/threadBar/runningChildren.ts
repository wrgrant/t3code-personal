import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";

/**
 * The children the phone's subagents button lists (README: phoneThreadBar): subagents (`lineage`)
 * and delegated tasks (`delegatedFrom`, any environment) at any depth that are working by the
 * desktop's test, or, with `statusOf`, need William or finished unseen, marked as rows mark them.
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
  /** The thread rows' quiet mark: working, something that needs William, or done and unseen. */
  readonly mark: ChildMark;
  /** The needs-you mark's symbol, as the thread row draws it. */
  readonly icon: string | null;
}

export type ChildMark = "needsYou" | "working" | "done";

/** A child's quiet status, from `shellRowContent` (the thread rows' rules). */
export type ChildStatus = (shell: EnvironmentThreadShell) => {
  readonly status: string;
  readonly unread: boolean;
  readonly icon: { readonly name: unknown } | null;
};

const MARK_ORDER: Record<ChildMark, number> = { needsYou: 0, working: 1, done: 2 };

const key = (environmentId: string, threadId: string) => `${environmentId}:${threadId}`;
const MAX_DEPTH = 8;

export function runningChildren(
  parent: { readonly environmentId: string; readonly threadId: string },
  shells: ReadonlyArray<EnvironmentThreadShell>,
  statusOf?: ChildStatus,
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
        const marked = markOf(child, statusOf);
        if (marked !== null) running.push(describe(child, marked));
      }
    }
    frontier = next;
  }
  return [...running].sort(
    (a, b) => MARK_ORDER[a.mark] - MARK_ORDER[b.mark] || (a.startedAt ?? 0) - (b.startedAt ?? 0),
  );
}

/** Children that have nothing to show (idle and seen) are left out, as their rows show nothing. */
function markOf(
  shell: EnvironmentThreadShell,
  statusOf: ChildStatus | undefined,
): { readonly mark: ChildMark; readonly icon: string | null } | null {
  const status = statusOf?.(shell);
  if (status?.icon) {
    const name = status.icon.name;
    return {
      mark: "needsYou",
      icon: typeof name === "string" ? name : ((name as { ios?: string }).ios ?? null),
    };
  }
  if (isWorking(shell)) return { mark: "working", icon: null };
  if (status?.unread) return { mark: "done", icon: null };
  return null;
}

const isWorking = (shell: EnvironmentThreadShell) =>
  threadRuntimeIsActive(shell.runtime) && shell.blockedOnThreadWait !== true;

function describe(
  shell: EnvironmentThreadShell,
  marked: { readonly mark: ChildMark; readonly icon: string | null },
): RunningChild {
  const started = shell.runtime?.activityStartedAt ?? shell.latestRun?.startedAt ?? null;
  return {
    environmentId: shell.environmentId,
    threadId: shell.id,
    title: shell.title,
    provider: String(shell.modelSelection.instanceId),
    model: shell.modelSelection.model,
    startedAt: started === null ? null : DateTime.toEpochMillis(DateTime.makeUnsafe(started)),
    state: shell.runtime?.status ?? "running",
    ...marked,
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
