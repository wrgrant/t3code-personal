import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeArmingsFile, settleDecision, shellIsRunning } from "./settleWhenDone.ts";

type Shell = Parameters<typeof settleDecision>[0] & {};

const shell = (overrides: Partial<Shell> = {}): Shell => ({
  status: "completed",
  activityRunStatus: null,
  latestRunId: "run-1" as OrchestrationV2ThreadShell["latestRunId"],
  pendingRuntimeRequest: null,
  pendingGuestMessageCount: 0,
  pendingBackgroundTasks: [],
  blockedOnThreadWait: false,
  settledOverride: null,
  ...overrides,
});

const request = (kind: string) =>
  ({
    id: "req",
    kind,
    createdAt: "2026-01-01T00:00:00Z",
  }) as unknown as Shell["pendingRuntimeRequest"];

describe("settle when done on the server", () => {
  it("waits while the run works, and until it has seen a run", () => {
    assert.strictEqual(settleDecision(shell({ status: "running" }), true), "wait");
    assert.strictEqual(settleDecision(shell({ activityRunStatus: "waiting" }), true), "wait");
    assert.strictEqual(settleDecision(shell({ blockedOnThreadWait: true }), true), "wait");
    assert.strictEqual(settleDecision(shell(), false), "wait");
    assert.isTrue(shellIsRunning(shell({ status: "queued" })));
    assert.isFalse(shellIsRunning(shell()));
  });

  it("settles a run that completed with nothing pending", () => {
    assert.strictEqual(settleDecision(shell(), true), "settle");
    assert.strictEqual(settleDecision(shell({ status: "idle" }), true), "settle");
  });

  it("lets go when the run ends asking, failing or stopped", () => {
    for (const kind of ["user_input", "command_approval"]) {
      assert.strictEqual(
        settleDecision(shell({ pendingRuntimeRequest: request(kind) }), true),
        "release",
      );
    }
    assert.strictEqual(settleDecision(shell({ pendingGuestMessageCount: 1 }), true), "release");
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      assert.strictEqual(settleDecision(shell({ status }), true), "release");
    }
    // Settled by hand, or deleted: nothing left to do.
    assert.strictEqual(settleDecision(shell({ settledOverride: "settled" }), false), "release");
    assert.strictEqual(settleDecision(null, true), "release");
  });

  it("keeps a question that predates the run from releasing it", () => {
    assert.strictEqual(
      settleDecision(shell({ pendingRuntimeRequest: request("user_input") }), false),
      "wait",
    );
  });

  it.effect("keeps armed threads across restarts in its own file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-when-done-" });
      const filePath = `${root}/personal/settle-when-done.json`;
      const first = yield* makeArmingsFile(filePath);
      yield* first.set("thread-a", { sawRun: false });
      yield* first.set("thread-b", { sawRun: true });
      yield* first.remove("thread-a");
      const reopened = yield* makeArmingsFile(filePath);
      assert.deepStrictEqual(reopened.list(), { "thread-b": { sawRun: true } });
      yield* fs.writeFileString(filePath, "not json");
      assert.deepStrictEqual((yield* makeArmingsFile(filePath)).list(), {});
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
