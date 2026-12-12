import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, isListedThreadLineage } from "@t3tools/contracts";

import { requestEnvironmentRoute, requestFirstAnswering } from "../environmentRequest";

/** Mirrors the server's `UpdateStatus` (apps/server/src/personal/updateSwap); the route is fork-only. */
export interface UpdateStatus {
  readonly live: { readonly slot: string; readonly sha: string } | null;
  readonly staged: {
    readonly slot: string;
    readonly sha: string;
    readonly builtAt: string | null;
  } | null;
  readonly ready: boolean;
  readonly runningTurns: number;
  readonly swap: {
    readonly state: "idle" | "waiting" | "swapping" | "failed" | "done";
    readonly since: string | null;
    readonly sha?: string;
    readonly message?: string;
    readonly rolledBack?: boolean;
  };
}

const ROUTE = "/api/personal/update";

/**
 * The status from the first of `candidates` whose server is a fork server, or null when none
 * answers (no fork server, or it is restarting). The window may have no local environment, so the
 * fork server can be any connected one.
 */
export const fetchUpdateStatus = (candidates: ReadonlyArray<EnvironmentId>) =>
  requestFirstAnswering(candidates, ROUTE) as Promise<{
    readonly environmentId: EnvironmentId;
    readonly body: UpdateStatus;
  } | null>;
export const postUpdateAction = (environmentId: EnvironmentId, action: "swap" | "cancel") =>
  requestEnvironmentRoute(environmentId, `${ROUTE}/${action}`, { method: "POST", body: "{}" });

export type BannerView =
  | { readonly kind: "hidden" }
  | { readonly kind: "ready"; readonly runningTurns: number; readonly sha: string }
  | { readonly kind: "swapping" }
  | { readonly kind: "reload"; readonly sha: string }
  | { readonly kind: "updated"; readonly sha: string }
  | { readonly kind: "failed"; readonly message: string | null; readonly rolledBack: boolean };

export interface BannerInputs {
  /** The last status read, or null while the server does not answer. */
  readonly status: UpdateStatus | null;
  /** Whether this page saw a swap in flight: only that page reloads onto the new build. */
  readonly sawSwap: boolean;
  /** Set by the reload, so the new page says what it updated to. */
  readonly updatedTo: string | null;
  /** The staged sha the user hid the banner for, this session. */
  readonly dismissedSha: string | null;
}

const HIDDEN: BannerView = { kind: "hidden" };

export function bannerView({ status, sawSwap, updatedTo, dismissedSha }: BannerInputs): BannerView {
  if (updatedTo !== null) return { kind: "updated", sha: updatedTo };
  if (status === null) return sawSwap ? { kind: "swapping" } : HIDDEN;
  const { swap } = status;
  if (swap.state === "done" && sawSwap && swap.sha) return { kind: "reload", sha: swap.sha };
  switch (swap.state) {
    // The job restarts at once; running turns resume after it.
    case "waiting":
    case "swapping":
      return { kind: "swapping" };
    case "failed":
      return {
        kind: "failed",
        message: swap.message ?? null,
        rolledBack: swap.rolledBack === true,
      };
    // A finished swap this page did not watch is old news; offer whatever is staged now.
    case "done":
    case "idle":
      if (!status.ready || status.staged === null || status.staged.sha === dismissedSha) {
        return HIDDEN;
      }
      return { kind: "ready", runningTurns: status.runningTurns, sha: status.staged.sha };
  }
}

/** A swap this page watches polls fast, so the reload follows the restart closely. */
export const pollDelayMs = (view: BannerView): number =>
  view.kind === "swapping" ? 2_000 : 15_000;

export const isSwapInFlight = (view: BannerView): boolean => view.kind === "swapping";

export const shortSha = (sha: string) => sha.slice(0, 7);

export interface RunningThread {
  readonly thread: EnvironmentThreadShell;
  /** The listed ancestor's title when the thread has no sidebar row of its own. */
  readonly under: string | null;
  readonly archived: boolean;
}

/** Every thread with a turn of its own at work, hidden children and archived threads included. */
export function runningThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<RunningThread> {
  const byKey = new Map(shells.map((shell) => [`${shell.environmentId}:${shell.id}`, shell]));
  const running: RunningThread[] = [];
  for (const thread of shells) {
    if (!threadRuntimeIsActive(thread.runtime) || thread.blockedOnThreadWait === true) continue;
    let ancestor: EnvironmentThreadShell | undefined = thread;
    for (let hops = 0; ancestor && !isListedThreadLineage(ancestor.lineage) && hops < 32; hops++) {
      const parentId: string | null = ancestor.lineage.parentThreadId;
      ancestor = parentId === null ? undefined : byKey.get(`${thread.environmentId}:${parentId}`);
    }
    running.push({
      thread,
      under: ancestor === undefined || ancestor === thread ? null : ancestor.title,
      archived: (ancestor ?? thread).archivedAt !== null,
    });
  }
  return running;
}
