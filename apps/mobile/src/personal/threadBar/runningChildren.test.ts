import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { formatRunning, runningChildren } from "./runningChildren";

const env = EnvironmentId.make("environment-test");
const otherEnv = EnvironmentId.make("environment-other");
const parent = { environmentId: env, threadId: ThreadId.make("parent") };

const running = (startedAt: string) => ({
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtime: {
    status: "running" as const,
    activeRunId: RunId.make("run"),
    activityStartedAt: startedAt,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    usageLimitResetAt: null,
    updatedAt: startedAt,
  },
});

const subagentOf = (parentId: string) => ({
  lineage: {
    rootThreadId: ThreadId.make("parent"),
    parentThreadId: ThreadId.make(parentId),
    relationshipToParent: "subagent" as const,
  },
});

describe("runningChildren", () => {
  it("lists running subagents and delegated children at any depth, oldest first", () => {
    const shells = [
      makeThreadShellFixture({
        id: ThreadId.make("sub"),
        title: "Subagent",
        ...subagentOf("parent"),
        ...running("2026-01-01T00:05:00.000Z"),
      }),
      makeThreadShellFixture({
        id: ThreadId.make("delegated"),
        environmentId: otherEnv,
        title: "Delegated",
        delegatedFrom: { environmentId: env, threadId: ThreadId.make("parent"), title: "Parent" },
        ...running("2026-01-01T00:01:00.000Z"),
      }),
      makeThreadShellFixture({
        id: ThreadId.make("grandchild"),
        environmentId: otherEnv,
        title: "Grandchild",
        delegatedFrom: {
          environmentId: otherEnv,
          threadId: ThreadId.make("delegated"),
          title: "Delegated",
        },
        ...running("2026-01-01T00:03:00.000Z"),
      }),
    ];
    const result = runningChildren(parent, shells);
    expect(result.map((child) => child.title)).toEqual(["Delegated", "Grandchild", "Subagent"]);
    expect(result[0]).toMatchObject({
      environmentId: otherEnv,
      threadId: "delegated",
      provider: "codex",
      model: "gpt-5.4",
      state: "running",
    });
  });

  it("skips idle, archived, side-chat and unrelated threads", () => {
    const shells = [
      makeThreadShellFixture({ id: ThreadId.make("idle"), ...subagentOf("parent") }),
      makeThreadShellFixture({
        id: ThreadId.make("archived"),
        ...subagentOf("parent"),
        ...running("2026-01-01T00:00:00.000Z"),
        archivedAt: "2026-01-01T00:00:00.000Z",
      }),
      makeThreadShellFixture({
        id: ThreadId.make("side"),
        lineage: { ...subagentOf("parent").lineage, sideChat: true },
        ...running("2026-01-01T00:00:00.000Z"),
      }),
      makeThreadShellFixture({
        id: ThreadId.make("stranger"),
        ...subagentOf("someone-else"),
        ...running("2026-01-01T00:00:00.000Z"),
      }),
    ];
    expect(runningChildren(parent, shells)).toEqual([]);
  });

  it("adds children that need William or finished unseen, needs-you first, and leaves seen idle ones out", () => {
    const shells = [
      makeThreadShellFixture({
        id: ThreadId.make("busy"),
        title: "Busy",
        ...subagentOf("parent"),
        ...running("2026-01-01T00:00:00.000Z"),
      }),
      makeThreadShellFixture({
        id: ThreadId.make("asks"),
        title: "Asks",
        ...subagentOf("parent"),
        modelSelection: running("").modelSelection,
      }),
      makeThreadShellFixture({
        id: ThreadId.make("done"),
        title: "Done",
        ...subagentOf("parent"),
        modelSelection: running("").modelSelection,
      }),
      makeThreadShellFixture({
        id: ThreadId.make("seen"),
        title: "Seen",
        ...subagentOf("parent"),
        modelSelection: running("").modelSelection,
      }),
    ];
    const result = runningChildren(parent, shells, (shell) => ({
      status: shell.id === "asks" ? "input" : "ready",
      unread: shell.id === "done",
      icon: shell.id === "asks" ? { name: "questionmark.bubble" } : null,
    }));
    expect(result.map((child) => [child.title, child.mark, child.icon])).toEqual([
      ["Asks", "needsYou", "questionmark.bubble"],
      ["Busy", "working", null],
      ["Done", "done", null],
    ]);
  });
});

describe("formatRunning", () => {
  it("formats elapsed time", () => {
    const start = 0;
    expect(formatRunning(null, 1)).toBeNull();
    expect(formatRunning(start, 30_000)).toBe("<1m");
    expect(formatRunning(start, 4 * 60_000)).toBe("4m");
    expect(formatRunning(start, 65 * 60_000)).toBe("1h 5m");
  });
});
