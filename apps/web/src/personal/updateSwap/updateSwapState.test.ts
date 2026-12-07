import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../environmentRequest", () => ({
  requestEnvironmentRoute: async () => ({}),
  requestFirstAnswering: async () => null,
}));

import { bannerView, pollDelayMs, type UpdateStatus } from "./updateSwapState";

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

  it("offers the swap, with the running agents it will wait for", () => {
    expect(view({ status: status() })).toEqual({ kind: "ready", runningTurns: 0, sha: NEW });
    expect(view({ status: status({ runningTurns: 2 }) })).toMatchObject({ runningTurns: 2 });
    // A newer build than the one hidden shows again.
    expect(view({ status: status(), dismissedSha: LIVE }).kind).toBe("ready");
  });

  it("waits for agents, then swaps, and reads an unreachable server as the restart", () => {
    const waiting = { state: "waiting", since: "2026-12-07T12:00:00Z", sha: NEW } as const;
    expect(view({ status: status({ runningTurns: 3, swap: waiting }) })).toEqual({
      kind: "waiting",
      runningTurns: 3,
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
