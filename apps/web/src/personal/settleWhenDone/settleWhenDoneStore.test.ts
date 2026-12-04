import { describe, expect, it } from "vite-plus/test";

import { settleDecision } from "./settleWhenDoneStore";

describe("settle when done", () => {
  it("waits until it has seen the run, and through a dropped connection", () => {
    expect(settleDecision({ status: "ready", sawRun: false, latestRunStatus: "completed" })).toBe(
      "wait",
    );
    expect(settleDecision({ status: "working", sawRun: true, latestRunStatus: "running" })).toBe(
      "wait",
    );
    expect(settleDecision({ status: "waiting", sawRun: true, latestRunStatus: "waiting" })).toBe(
      "wait",
    );
    expect(settleDecision({ status: "offline", sawRun: true, latestRunStatus: "completed" })).toBe(
      "wait",
    );
  });

  it("settles a run that completed with nothing pending", () => {
    expect(settleDecision({ status: "ready", sawRun: true, latestRunStatus: "completed" })).toBe(
      "settle",
    );
  });

  it("lets go when the run ends asking, failing or stopped", () => {
    for (const status of ["input", "approval", "request", "failed", "limited"] as const) {
      expect(settleDecision({ status, sawRun: true, latestRunStatus: "completed" })).toBe(
        "release",
      );
    }
    // A failure already looked at reads as ready, so the run status decides.
    expect(settleDecision({ status: "ready", sawRun: true, latestRunStatus: "failed" })).toBe(
      "release",
    );
    expect(settleDecision({ status: "ready", sawRun: true, latestRunStatus: "interrupted" })).toBe(
      "release",
    );
  });
});
