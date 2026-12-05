// @effect-diagnostics processEnvInEffect:off -- the test sets the hook command the server reads.
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Rules from "./rules.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

interface Sent {
  readonly threadId: string;
  readonly text: string;
  readonly commandId: string;
}

const withStore = <A, E, R>(
  effect: (store: WorkItemStore, sent: Sent[]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const store = new WorkItemStore(":memory:");
    const sent: Sent[] = [];
    WorkItems.setStoreForTests(store);
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(threadId === "gone" ? null : liveThreadShell(threadId)),
      sendToThread: (input) =>
        Effect.sync(() => {
          sent.push({ threadId: input.threadId, text: input.text, commandId: input.commandId });
          return {} as never;
        }),
    });
    return yield* effect(store, sent).pipe(
      Effect.provide(threads),
      Effect.ensuring(Effect.sync(() => WorkItems.setStoreForTests(undefined))),
    );
  });

describe("WorkItems", () => {
  it.effect("assigning an item to another thread wakes it, and done wakes the requester", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        const item = yield* WorkItems.addItem("david", {
          title: "Research pricing",
          ownerThreadId: "worker",
        });
        assert.strictEqual(item.requester, "david");
        assert.strictEqual(item.ownerThreadId, "worker");
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["worker"],
        );
        assert.include(sent[0]!.text, "Thread david assigned you W1");

        yield* WorkItems.updateItem("worker", "W1", { status: "blocked" });
        assert.strictEqual(sent.length, 1);
        yield* WorkItems.updateItem("worker", "W1", { status: "done" });
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["worker", "david"],
        );
        assert.include(sent[1]!.text, "W1 you requested from thread worker is done");
        assert.strictEqual(store.list("worker").length, 0);
      }),
    ),
  );

  it.effect("an item a thread keeps for itself is William's and wakes no one", () =>
    withStore((_store, sent) =>
      Effect.gen(function* () {
        const item = yield* WorkItems.addItem("david", { title: "PR 12" });
        assert.strictEqual(item.requester, "william");
        yield* WorkItems.updateItem("david", item.id, { status: "done" });
        assert.strictEqual(sent.length, 0);
      }),
    ),
  );

  it.effect("refuses an unknown owner thread and an unknown ref", () =>
    withStore(() =>
      Effect.gen(function* () {
        const assigned = yield* Effect.flip(
          WorkItems.addItem("david", { title: "x", ownerThreadId: "gone" }),
        );
        assert.strictEqual(assigned.code, "thread_not_found");
        const missing = yield* Effect.flip(WorkItems.updateItem("david", "W9", { status: "done" }));
        assert.strictEqual(missing.code, "invalid_request");
      }),
    ),
  );

  it.effect("wakes the owner when wakeAt comes, once, with the item", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        yield* WorkItems.addItem("david", { title: "Check deploy", wakeAt: 60_000 });
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 0);
        yield* TestClock.adjust("1 minute");
        yield* WorkItems.runDueWakes;
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.threadId, "david");
        assert.include(sent[0]!.text, "W1 is due");
        assert.strictEqual(store.list("david")[0]!.wakeAt, null);
      }),
    ),
  );

  it.effect(
    "adds the state of play after the user's words, and skips commands and empty threads",
    () =>
      withStore(() =>
        Effect.gen(function* () {
          assert.strictEqual(yield* WorkItems.withTurnContext("david", false, "hi"), "hi");
          yield* WorkItems.addItem("david", { title: "PR 12", status: "waiting on William" });
          const text = yield* WorkItems.withTurnContext("david", false, "hi");
          assert.match(text, /^hi\n\n<state-of-play>\n/u);
          assert.include(text, "- W1 [waiting on William] PR 12");
          assert.include(text, "Waiting on William: W1");
          assert.strictEqual(
            yield* WorkItems.withTurnContext("david", true, "/compact"),
            "/compact",
          );
          assert.strictEqual(yield* WorkItems.withTurnContext("david", false, ""), "");
        }),
      ),
  );

  it.effect("sends a wake another process queued in the file, once", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        // What the CLI does: write the item and queue the owner's wake, with no server call.
        const added = Rules.addItem(
          store,
          { ownerThreadId: "david", requester: "william", title: "Say: call Sam", wakeOwner: true },
          0,
        );
        assert.isTrue(added.ok);
        yield* WorkItems.runDueWakes;
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 1);
        assert.include(sent[0]!.text, "William assigned you W1");
        assert.deepStrictEqual(store.queuedWakes(), []);
      }),
    ),
  );

  it.effect("drops a queued wake whose thread is gone", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        Rules.addItem(
          store,
          { ownerThreadId: "gone", requester: "william", title: "x", wakeOwner: true },
          0,
        );
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 0);
        assert.deepStrictEqual(store.queuedWakes(), []);
      }),
    ),
  );

  it.effect("shows an item William closed in the next turn's block", () =>
    withStore(() =>
      Effect.gen(function* () {
        yield* WorkItems.addItem("david", { title: "PR 12" });
        yield* WorkItems.addItem("david", { title: "PR 13" });
        yield* WorkItems.withTurnContext("david", false, "first");
        yield* TestClock.adjust("1 second");
        yield* WorkItems.updateItem("david", "W1", { status: "done" });
        yield* TestClock.adjust("1 second");
        const text = yield* WorkItems.withTurnContext("david", false, "next");
        assert.notInclude(text, "- W1");
        assert.include(text, "- W2 [worker on it] PR 13");
        assert.include(text, "Closed since last turn: W1 done");
      }),
    ),
  );

  it.effect("appends the turn-context command's output, and ignores a failing command", () =>
    withStore(() =>
      Effect.gen(function* () {
        const previous = process.env.T3_PERSONAL_TURN_CONTEXT_CMD;
        try {
          process.env.T3_PERSONAL_TURN_CONTEXT_CMD = "/bin/echo";
          assert.strictEqual(
            yield* WorkItems.runTurnContextCommand(ThreadId.make("thread-7")),
            "thread-7\n",
          );
          const text = yield* WorkItems.withTurnContext("thread-7", false, "hi");
          assert.strictEqual(text, "hi\n\n<state-of-play>\nthread-7\n</state-of-play>");
          process.env.T3_PERSONAL_TURN_CONTEXT_CMD = "/usr/bin/false";
          assert.strictEqual(yield* WorkItems.runTurnContextCommand("thread-7"), "");
          assert.strictEqual(yield* WorkItems.withTurnContext("thread-7", false, "hi"), "hi");
        } finally {
          if (previous === undefined) delete process.env.T3_PERSONAL_TURN_CONTEXT_CMD;
          else process.env.T3_PERSONAL_TURN_CONTEXT_CMD = previous;
        }
      }),
    ),
  );
});
