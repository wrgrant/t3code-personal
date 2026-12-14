import { describe, expect, it } from "vite-plus/test";

import { hasRunningWorkers, personalRowStatus, waitsOnWorkers } from "./rowStatus";

const subagent = { taskId: "node:delegated-task:a", kind: "subagent" as const, description: "W66" };
const command = { taskId: "b0y3", kind: "shell" as const, description: "suites", awaited: true };

// The live shape of "T3 Personalization" with three workers: its own runtime idle (status
// "waiting"), the workers as pending subagent tasks, and remoteWorking off because its own
// runtime is idle.
const parentWaitingOnWorkers = {
  remoteWorking: false,
  pendingBackgroundTasks: [subagent, subagent, command],
};

describe("running workers", () => {
  it("counts a thread whose own runtime waits on delegated subagents", () => {
    expect(waitsOnWorkers("waiting", parentWaitingOnWorkers)).toBe(true);
    expect(hasRunningWorkers("waiting", parentWaitingOnWorkers)).toBe(true);
  });

  it("keeps upstream's remote and hidden-descendant flag", () => {
    expect(hasRunningWorkers("ready", { remoteWorking: true, pendingBackgroundTasks: [] })).toBe(
      true,
    );
  });

  it("does not count a thread waiting only on its own command or monitor", () => {
    const own = { remoteWorking: false, pendingBackgroundTasks: [command] };
    expect(waitsOnWorkers("waiting", own)).toBe(false);
    expect(hasRunningWorkers("waiting", own)).toBe(false);
  });

  it("leaves the thread's own turn to its own working state", () => {
    expect(waitsOnWorkers("working", parentWaitingOnWorkers)).toBe(false);
  });
});

describe("personalRowStatus", () => {
  it("shows a thread waiting on its workers as working", () => {
    expect(personalRowStatus("waiting", parentWaitingOnWorkers, false)).toBe("working");
  });

  it("keeps a plain waiting thread waiting", () => {
    expect(personalRowStatus("waiting", { pendingBackgroundTasks: [command] }, false)).toBe(
      "waiting",
    );
  });

  it("shows an open decision card as a pending input request", () => {
    for (const status of [
      "ready",
      "working",
      "waiting",
      "preparing",
      "failed",
      "limited",
      "action",
      "request",
      "offline",
    ] as const) {
      expect(personalRowStatus(status, parentWaitingOnWorkers, true)).toBe("input");
    }
  });

  it("never hides an approval behind a card", () => {
    expect(personalRowStatus("approval", {}, true)).toBe("approval");
  });

  it("changes nothing without a card or workers", () => {
    for (const status of ["ready", "working", "failed", "input", "approval"] as const) {
      expect(personalRowStatus(status, {}, false)).toBe(status);
    }
  });
});
