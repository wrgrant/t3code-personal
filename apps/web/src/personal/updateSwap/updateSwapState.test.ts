import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../environmentRequest", () => ({
  requestEnvironmentRoute: async () => ({}),
  requestFirstAnswering: async () => null,
}));

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { bannerView, pollDelayMs, runningThreads, type UpdateStatus } from "./updateSwapState";

const NEW = "a".repeat(40);
const LIVE = "b".repeat(40);

const status = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
  live: { slot: "b", sha: LIVE },
  staged: { slot: "a", sha: NEW, builtAt: "2026-12-07T12:00:00" },
  ready: true,
  runningTurns: 0,
  swap: { state: "idle", since: null },
  ...overrides,
});

const view = (input: Partial<Parameters<typeof bannerView>[0]> & { status: UpdateStatus | null }) =>
  bannerView({ sawSwap: false, updatedTo: null, dismissedSha: null, ...input });

describe("update banner state", () => {
  it("stays hidden with nothing newer staged, or when hidden for that build", () => {
    expect(view({ status: status({ ready: false }) })).toEqual({ kind: "hidden" });
    expect(view({ status: null })).toEqual({ kind: "hidden" });
    expect(view({ status: status(), dismissedSha: NEW })).toEqual({ kind: "hidden" });
  });

  it("offers the swap now, with the running agents that will resume after it", () => {
    expect(view({ status: status() })).toEqual({ kind: "ready", runningTurns: 0, sha: NEW });
    expect(view({ status: status({ runningTurns: 2 }) })).toMatchObject({ runningTurns: 2 });
    // A newer build than the one hidden shows again.
    expect(view({ status: status(), dismissedSha: LIVE }).kind).toBe("ready");
  });

  it("swaps at once, agents running or not, and reads an unreachable server as the restart", () => {
    const waiting = { state: "waiting", since: "2026-12-07T12:00:00Z", sha: NEW } as const;
    expect(view({ status: status({ runningTurns: 3, swap: waiting }) })).toEqual({
      kind: "swapping",
    });
    expect(view({ status: status({ swap: waiting }) }).kind).toBe("swapping");
    expect(view({ status: null, sawSwap: true }).kind).toBe("swapping");
    expect(pollDelayMs({ kind: "swapping" })).toBeLessThan(pollDelayMs({ kind: "hidden" }));
  });

  it("reloads only the page that watched the swap, then says what it updated to", () => {
    const done = status({
      ready: false,
      live: { slot: "a", sha: NEW },
      swap: { state: "done", since: "2026-12-07T12:05:00Z", sha: NEW },
    });
    expect(view({ status: done, sawSwap: true })).toEqual({ kind: "reload", sha: NEW });
    expect(view({ status: done })).toEqual({ kind: "hidden" });
    expect(view({ status: done, updatedTo: NEW })).toEqual({ kind: "updated", sha: NEW });
    // A newer build staged while the last swap is still reported as done is offered as usual.
    const newer = { slot: "b", sha: "c".repeat(40), builtAt: null };
    expect(view({ status: { ...done, ready: true, staged: newer } }).kind).toBe("ready");
  });

  it("shows a failure and whether the tool rolled back", () => {
    const failed = status({
      swap: { state: "failed", since: null, message: "did not come up healthy", rolledBack: true },
    });
    expect(view({ status: failed })).toEqual({
      kind: "failed",
      message: "did not come up healthy",
      rolledBack: true,
    });
  });
});

describe("runningThreads", () => {
  const shell = (
    id: string,
    options: { parent?: string; running?: boolean; archived?: boolean } = {},
  ): EnvironmentThreadShell => {
    const lineage = {
      rootThreadId: options.parent ?? id,
      parentThreadId: options.parent ?? null,
      relationshipToParent: options.parent === undefined ? null : "subagent",
    };
    return {
      environmentId: "env",
      id,
      title: `Thread ${id}`,
      lineage,
      archivedAt: options.archived ? "2026-12-12T00:00:00.000Z" : null,
      runtime: { status: options.running ? "running" : "completed" },
      blockedOnThreadWait: false,
    } as unknown as EnvironmentThreadShell;
  };

  it("lists hidden workers under their listed ancestor, so a worker of an archived thread is reachable", () => {
    const running = runningThreads([
      shell("archived-parent", { archived: true }),
      shell("child", { parent: "archived-parent" }),
      shell("grandchild", { parent: "child", running: true }),
      shell("top", { running: true }),
      shell("idle"),
    ]);
    expect(
      running.map(({ thread, under, archived }) => ({ id: thread.id, under, archived })),
    ).toEqual([
      { id: "grandchild", under: "Thread archived-parent", archived: true },
      { id: "top", under: null, archived: false },
    ]);
  });
});
