// oxlint-disable effecttsgo/process-env-in-effect -- the test sets the hook command the server reads.
// oxlint-disable effecttsgo/node-builtin-import -- a real file proves a handback survives a restart.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { isUndatedExternalWait } from "./dependencies.ts";
import { workerStateOf } from "./eventRules.ts";
import * as WorkItemHooks from "./orchestratorHooks.ts";
import * as Rules from "./rules.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";
import { wakeBurst } from "./wakeBurst.test-fixture.ts";

// The live server sets this for its agents' shells; a test run from one must not read William's
// real state of play. The turn-context tests set it themselves.
delete process.env.T3_PERSONAL_TURN_CONTEXT_CMD;

interface Sent {
  readonly threadId: string;
  readonly text: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly summary?: string | undefined;
}

const withStore = <A, E, R>(
  effect: (store: WorkItemStore, sent: Sent[], held: Set<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const store = new WorkItemStore(":memory:");
    const sent: Sent[] = [];
    const held = new Set<string>();
    WorkItems.setStoreForTests(store);
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(
          threadId === "gone" || threadId.endsWith(":gone")
            ? null
            : liveThreadShell(threadId, {
                activeRunId: held.has(threadId) ? RunId.make("run:held") : null,
              }),
        ),
      sendToThread: (input) =>
        Effect.sync(() => {
          sent.push({
            threadId: input.threadId,
            text: input.text,
            commandId: input.commandId,
            messageId: input.messageId,
            summary: input.notification?.summary,
          });
          return {} as never;
        }),
    });
    return yield* effect(store, sent, held).pipe(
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
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["worker"],
        );
        assert.include(sent[0]!.text, "Assigned W1 Research pricing");

        yield* WorkItems.updateItem("worker", "W1", { status: "blocked" });
        assert.strictEqual(sent.length, 1);
        yield* WorkItems.updateItem("worker", "W1", { status: "done" });
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["worker", "david"],
        );
        assert.include(sent[1]!.text, `Done ${item.id} Research pricing`);
        assert.strictEqual(store.list("worker").length, 0);
      }),
    ),
  );

  it.effect("replays the W35–W67 backlog as one compact digest when the thread becomes free", () =>
    withStore((store, sent, held) =>
      Effect.gen(function* () {
        const thread = "elm";
        held.add(thread);
        const actions: Array<{ at: number; run: () => void }> = [];
        const completions = new Set([42, 49, 53, 56, 60, 61, 62, 63, 65]);
        for (const [seq, createdAt, updatedAt, status, title] of wakeBurst) {
          const completion = completions.has(seq);
          let itemId: string;
          actions.push({
            at: createdAt,
            run: () => {
              const added = Rules.addItem(
                store,
                {
                  ownerThreadId: completion ? "birch" : thread,
                  requester: completion ? thread : "william",
                  title,
                  wakeOwner: !completion,
                },
                createdAt,
              );
              if (!added.ok) throw new Error(added.message);
              itemId = added.value.id;
            },
          });
          actions.push({
            at: updatedAt,
            run: () => {
              // Waiting on William is set by the card that asks him.
              const updated =
                status === "waiting on William"
                  ? Rules.askOnItem(store, thread, itemId, { needs: "input" }, updatedAt)
                  : Rules.updateItem(store, undefined, itemId, { status }, updatedAt);
              if (!updated.ok) throw new Error(updated.message);
            },
          });
        }
        for (const action of actions.toSorted((a, b) => a.at - b.at)) {
          yield* TestClock.setTime(action.at);
          action.run();
          yield* WorkItems.runDueWakes;
        }
        assert.deepStrictEqual(sent, []);
        held.delete(thread);
        yield* WorkItems.runDueWakes;
        yield* WorkItems.runDueWakes;

        assert.lengthOf(sent, 1);
        const digest = sent[0]!.text;
        assert.isBelow(digest.length, 1_200);
        assert.notInclude(digest, "Paint the gate");
        assert.notInclude(digest, "Patch the sill");
        assert.include(digest, "Prime the door");
        assert.include(digest, "Pick the edging");
        assert.deepStrictEqual(store.queuedWakes(), []);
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

  it.effect("assigns to a thread named by any of its id forms, stored under its own id", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        const foreman =
          "thread:project:5d398b5d-28fd-4a66-9c85-0ce4e060692d:f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e";
        const agent = "mcp:6f04bb6d-e349-4ec3-a3da-1fe45cc1db0f";
        const hash = "cf6431a8dcf241b85fc39bab2fd53489bc978ab75a710b6d217da90aaa2e1e18";
        const launched = `mcp:launch:${hash}`;
        const live = new Set([foreman, agent, launched, "1e7669da-f300-4057-b8cd-b52dce506c6d"]);
        WorkItems.setThreadFinderForTests((query) =>
          Effect.succeed(
            [...live].filter(
              (id) =>
                query.exact.includes(id) ||
                (query.projectScopedSuffix !== null &&
                  id.startsWith("thread:project:") &&
                  id.endsWith(`:${query.projectScopedSuffix}`)),
            ),
          ),
        );
        {
          for (const [input, stored] of [
            ["f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e", foreman],
            [foreman, foreman],
            [" f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e ", foreman],
            ["6f04bb6d-e349-4ec3-a3da-1fe45cc1db0f", agent],
            [agent, agent],
            [hash, launched],
            [launched, launched],
          ] as const) {
            const item = yield* WorkItems.addItem("1e7669da-f300-4057-b8cd-b52dce506c6d", {
              title: `for ${input}`,
              ownerThreadId: input,
              links: { workerThreadId: "f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e" },
            });
            assert.strictEqual(item.ownerThreadId, stored, input);
            assert.strictEqual(item.requester, "1e7669da-f300-4057-b8cd-b52dce506c6d");
            assert.strictEqual(item.links.workerThreadId, foreman);
          }
          // A thread naming itself by its bare uuid keeps the item: William's, no wake.
          const own = yield* WorkItems.addItem(foreman, {
            title: "mine",
            ownerThreadId: "f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e",
          });
          assert.strictEqual(own.requester, "william");
          yield* WorkItems.runDueWakes;
          assert.deepStrictEqual(
            [...new Set(sent.map((s) => s.threadId))].toSorted(),
            [foreman, agent, launched].toSorted(),
          );
          const listed = yield* WorkItems.listItemsFor(
            "f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e",
            true,
          );
          assert.strictEqual(listed.length, store.list(foreman, { includeClosed: true }).length);

          const missing = yield* Effect.flip(
            WorkItems.addItem(foreman, {
              title: "x",
              ownerThreadId: "00000000-0000-4000-8000-000000000000",
            }),
          );
          assert.strictEqual(missing.code, "thread_not_found");
          live.add("thread:project:other:f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e");
          const ambiguous = yield* Effect.flip(
            WorkItems.addItem("david", {
              title: "x",
              ownerThreadId: "f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e",
            }),
          );
          assert.match(ambiguous.message, /more than one thread/);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => WorkItems.setThreadFinderForTests(undefined)))),
    ),
  );

  it.effect("only wakes the current owner at the current deadline", () =>
    withStore((store, sent, held) =>
      Effect.gen(function* () {
        const item = yield* WorkItems.addItem("elm", { title: "Check deploy", wakeAt: 60_000 });
        store.enqueueWake(
          {
            key: "former-assignment",
            threadId: "birch",
            itemId: item.id,
            reason: JSON.stringify({ kind: "assigned", from: "william" }),
          },
          0,
        );
        held.add("elm");
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 0);
        yield* TestClock.adjust("1 minute");
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 0);
        yield* WorkItems.updateItem("elm", item.id, { wakeAt: 120_000 });
        held.delete("elm");
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 0);
        yield* TestClock.adjust("1 minute");
        yield* WorkItems.runDueWakes;
        yield* WorkItems.runDueWakes;
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.threadId, "elm");
        assert.include(sent[0]!.text, "Due W1 Check deploy");
        assert.strictEqual(store.list("elm")[0]!.wakeAt, null);
      }),
    ),
  );

  it.effect(
    "adds the state of play after the user's words, and skips commands and empty threads",
    () =>
      withStore(() =>
        Effect.gen(function* () {
          assert.strictEqual(yield* WorkItems.withTurnContext("david", false, "hi"), "hi");
          yield* WorkItems.addItem("david", { title: "PR 12" });
          yield* WorkItems.askOnItem("david", "W1", { needs: "go" });
          const text = yield* WorkItems.withTurnContext("david", false, "hi");
          assert.match(text, /^hi\n\n<state-of-play>\n/u);
          assert.include(text, "- W1 [waiting on William] PR 12");
          // Asked, but no card is up yet: William can't see it, and its owner is told so (W79).
          assert.include(text, "Waiting on William: none he can answer now");
          assert.include(text, "no current card, so William can't see them");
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
        assert.include(sent[0]!.text, "Assigned W1 Say: call Sam");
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

  describe("events", () => {
    const workerRun = (runId: string, status = "completed") =>
      ({
        type: "run.updated",
        threadId: "worker",
        payload: { id: runId, threadId: "worker", status, startedAt: "2026-12-07T20:00:00Z" },
      }) as unknown as OrchestrationV2DomainEvent;

    const addWorked = WorkItems.addItem("david", {
      title: "Ship the login fix",
      links: { workerThreadId: "worker" },
    });

    it.effect("a finished worker wakes the owner with one line and a quiet row", () =>
      withStore((store, sent) =>
        Effect.gen(function* () {
          yield* addWorked;
          yield* WorkItems.applyEvent(workerRun("run-1"));
          yield* WorkItems.runDueWakes;
          assert.lengthOf(sent, 1);
          assert.strictEqual(sent[0]!.threadId, "david");
          assert.strictEqual(
            sent[0]!.text,
            "Worker finished W1 Ship the login fix. Verify the work, then close or update the item.",
          );
          assert.strictEqual(sent[0]!.summary, "Worker finished W1 Ship the login fix");
          assert.include(store.list("david")[0]!.note, "worker finished");
          // The same run again changes nothing.
          yield* WorkItems.applyEvent(workerRun("run-1"));
          yield* WorkItems.runDueWakes;
          assert.lengthOf(sent, 1);
        }),
      ),
    );

    it.effect("re-renders a queued wake under the thread lock and drops it once stale", () =>
      withStore((store, sent) =>
        Effect.gen(function* () {
          yield* addWorked;
          yield* WorkItems.applyEvent(workerRun("run-1"));
          yield* WorkItems.runDueWakes;
          const wake = sent[0]!;
          const command = {
            type: "message.dispatch",
            commandId: CommandId.make(wake.commandId),
            threadId: ThreadId.make("david"),
            messageId: MessageId.make(wake.messageId),
            text: "outdated text",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          } as const;
          assert.isTrue(WorkItemHooks.allowsNoEvents(command));
          assert.isFalse(WorkItemHooks.isStaleWake(command));
          const refreshed = WorkItemHooks.refreshWake(command);
          assert.strictEqual(refreshed.text, wake.text);
          assert.deepStrictEqual(refreshed.notification?.source, { kind: "system" });
          // A message that is not a work-item wake passes through untouched.
          const other = { ...command, messageId: MessageId.make("other") };
          assert.strictEqual(WorkItemHooks.refreshWake(other), other);
          assert.isFalse(WorkItemHooks.allowsNoEvents(other));

          const item = store.list("david")[0]!;
          yield* WorkItems.updateItem("david", item.ref, { status: "done" });
          assert.isTrue(WorkItemHooks.isStaleWake(command));
        }),
      ),
    );

    it.effect("does not wake for an item closed before the wake went out", () =>
      withStore((store, sent, held) =>
        Effect.gen(function* () {
          yield* addWorked;
          held.add("david");
          yield* WorkItems.applyEvent(workerRun("run-1"));
          yield* WorkItems.runDueWakes;
          yield* WorkItems.updateItem("david", "W1", { status: "done" });
          held.delete("david");
          yield* WorkItems.runDueWakes;
          assert.lengthOf(sent, 0);
          assert.deepStrictEqual(store.queuedWakes(), []);
        }),
      ),
    );

    it.effect("coalesces worker runs that end while the owner is busy", () =>
      withStore((_store, sent, held) =>
        Effect.gen(function* () {
          yield* addWorked;
          held.add("david");
          yield* WorkItems.applyEvent(workerRun("run-1"));
          yield* WorkItems.applyEvent(workerRun("run-2", "failed"));
          yield* WorkItems.runDueWakes;
          held.delete("david");
          yield* WorkItems.runDueWakes;
          assert.lengthOf(sent, 1);
          assert.include(sent[0]!.text, "- Worker finished W1 Ship the login fix");
          assert.include(sent[0]!.text, "- Worker failed W1 Ship the login fix");
          assert.strictEqual(sent[0]!.summary, "2 work item updates");
        }),
      ),
    );

    describe("a worker run that completes", () => {
      // The worker thread's records as the read model holds them after `run-N` completed.
      const records = (
        options: {
          readonly runs?: ReadonlyArray<readonly [string, string]>;
          readonly subagentRun?: string;
          readonly backgroundRun?: string;
          readonly delegatedBy?: string;
        } = {},
      ) =>
        workerStateOf({
          thread: {
            lineage: {
              parentThreadId: options.delegatedBy ?? null,
              relationshipToParent: options.delegatedBy === undefined ? null : "subagent",
              rootThreadId: options.delegatedBy ?? "worker",
            },
          },
          runs: (options.runs ?? [["run-1", "completed"]]).map(([id, status], index) => ({
            id,
            status,
            ordinal: index + 1,
          })),
          subagents:
            options.subagentRun === undefined
              ? []
              : [{ runId: options.subagentRun, status: "running", completionDelivery: null }],
          providerThreads:
            options.backgroundRun === undefined
              ? []
              : [
                  {
                    pendingBackgroundTasks: [
                      { runId: options.backgroundRun, kind: "subagent", awaited: true },
                    ],
                  },
                ],
        } as unknown as Parameters<typeof workerStateOf>[0]);
      const reading = (state: ReturnType<typeof workerStateOf>) => () => Effect.succeed(state);

      it.effect("stays quiet while the worker waits for a subagent or background work", () =>
        withStore((store, sent) =>
          Effect.gen(function* () {
            yield* addWorked;
            yield* WorkItems.applyEvent(
              workerRun("run-1"),
              reading(records({ subagentRun: "run-1" })),
            );
            yield* WorkItems.applyEvent(
              workerRun("run-1"),
              reading(records({ backgroundRun: "run-1" })),
            );
            yield* WorkItems.applyEvent(
              workerRun("run-1"),
              reading(
                records({
                  runs: [
                    ["run-1", "completed"],
                    ["run-2", "queued"],
                  ],
                }),
              ),
            );
            yield* WorkItems.runDueWakes;
            assert.lengthOf(sent, 0);
            assert.strictEqual(store.list("david")[0]!.note, null);
          }),
        ),
      );

      it.effect("wakes the owner once when the worker's last run leaves nothing pending", () =>
        withStore((store, sent) =>
          Effect.gen(function* () {
            yield* addWorked;
            const waiting = records({
              runs: [["run-1", "completed"]],
              subagentRun: "run-1",
            });
            yield* WorkItems.applyEvent(workerRun("run-1"), reading(waiting));
            const done = records({
              runs: [
                ["run-1", "completed"],
                ["run-2", "completed"],
              ],
            });
            yield* WorkItems.applyEvent(workerRun("run-2"), reading(done));
            // The same completion again, as the stream can repeat a run's update.
            yield* WorkItems.applyEvent(workerRun("run-2"), reading(done));
            yield* WorkItems.runDueWakes;
            assert.lengthOf(sent, 1);
            assert.strictEqual(sent[0]!.summary, "Worker finished W1 Ship the login fix");
            assert.strictEqual(store.list("david")[0]!.note!.match(/worker finished/gu)?.length, 1);
          }),
        ),
      );

      it.effect("leaves a worker the owner delegated to its task completion", () =>
        withStore((store, sent) =>
          Effect.gen(function* () {
            yield* addWorked;
            yield* WorkItems.applyEvent(
              workerRun("run-1"),
              reading(records({ delegatedBy: "david" })),
            );
            yield* WorkItems.runDueWakes;
            assert.lengthOf(sent, 0);
            assert.strictEqual(store.list("david")[0]!.note, null);
            // A worker another thread delegated still wakes this item's owner.
            yield* WorkItems.applyEvent(
              workerRun("run-2"),
              reading(records({ delegatedBy: "someone-else" })),
            );
            yield* WorkItems.runDueWakes;
            assert.lengthOf(sent, 1);
          }),
        ),
      );

      it.effect("wakes the owner at once when a run fails or is interrupted, even mid-work", () =>
        withStore((_store, sent, held) =>
          Effect.gen(function* () {
            yield* addWorked;
            held.add("david");
            const busy = reading(records({ subagentRun: "run-1", delegatedBy: "david" }));
            let reads = 0;
            const counted = () => {
              reads += 1;
              return busy();
            };
            yield* WorkItems.applyEvent(workerRun("run-1", "failed"), counted);
            yield* WorkItems.applyEvent(workerRun("run-2", "interrupted"), counted);
            yield* WorkItems.applyEvent(workerRun("run-2", "interrupted"), counted);
            held.delete("david");
            yield* WorkItems.runDueWakes;
            assert.strictEqual(reads, 0);
            assert.lengthOf(sent, 1);
            assert.include(sent[0]!.text, "- Worker failed W1 Ship the login fix");
            assert.include(sent[0]!.text, "- Worker interrupted W1 Ship the login fix");
            assert.strictEqual(sent[0]!.summary, "2 work item updates");
          }),
        ),
      );
    });

    it.effect("ignores events it does not follow", () =>
      withStore((store, sent) =>
        Effect.gen(function* () {
          yield* addWorked;
          yield* WorkItems.applyEvent(workerRun("run-1", "running"));
          yield* WorkItems.applyEvent({
            type: "thread.settled",
            threadId: "worker",
          } as unknown as OrchestrationV2DomainEvent);
          yield* WorkItems.runDueWakes;
          assert.lengthOf(sent, 0);
          assert.strictEqual(store.list("david")[0]!.note, null);
        }),
      ),
    );
  });
});

describe("W85 handback of a dropped assignment", () => {
  it.effect("A assigns B, B drops while A is busy, restart: A gets one current handback", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-handback-"));
    const path = NodePath.join(dir, "items.sqlite");
    return withStore((_memory, sent, held) =>
      Effect.gen(function* () {
        WorkItems.setStoreForTests(new WorkItemStore(path));
        // A's own item waits on the assignment.
        const assignment = yield* WorkItems.addItem("A", {
          title: "Research venue pricing",
          ownerThreadId: "B",
        });
        yield* WorkItems.addItem("A", { title: "Book the venue" });
        yield* WorkItems.updateItem(
          "A",
          "W1",
          { status: "blocked", blockedOn: [{ kind: "item", ref: assignment.id }] },
          { strict: true },
        );
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["B"],
        );

        // A bare drop of someone else's assignment is refused: the requester needs the reason.
        const bare = yield* Effect.flip(
          WorkItems.updateItem("B", "W1", { status: "dropped" }, { strict: true }),
        );
        assert.include(bare.message, "say why in `result`");

        held.add("A");
        yield* WorkItems.updateItem(
          "B",
          "W1",
          {
            status: "dropped",
            result: {
              text: "Venue closed for renovation; the idea lives in the vault project note.",
            },
          },
          { strict: true },
        );
        yield* WorkItems.runDueWakes;
        assert.lengthOf(sent, 1, "A is busy: the handback waits");

        // Restart: a fresh store on the same file, A free again.
        WorkItems.setStoreForTests(undefined);
        WorkItems.setStoreForTests(new WorkItemStore(path));
        held.delete("A");
        yield* WorkItems.runDueWakes;
        yield* WorkItems.runDueWakes;
        const toA = sent.filter((s) => s.threadId === "A");
        assert.lengthOf(toA, 1, "one wake, carrying the dependency too");
        assert.include(toA[0]!.text, `Dropped ${assignment.id} Research venue pricing`);
        assert.include(toA[0]!.text, "reason: Venue closed for renovation");
        assert.include(toA[0]!.text, "your W1 stays blocked on it");
        assert.include(toA[0]!.text, "handed back to replan, not done");
        assert.notInclude(toA[0]!.text, "Dependency dropped");
        // The dependent stays unresolved; William's threads get nothing.
        const dependent = (yield* WorkItems.listItems("A", false))[0]!;
        assert.strictEqual(dependent.status, "blocked");
        assert.isUndefined(dependent.blockedOn[0]?.resolvedAt);
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["B", "A"],
        );
      }),
    ).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  });

  it.effect("a reopened item suppresses the stale drop, and same-thread drops stay quiet", () =>
    withStore((_store, sent, held) =>
      Effect.gen(function* () {
        held.add("A");
        yield* WorkItems.addItem("A", { title: "Draft the post", ownerThreadId: "B" });
        yield* WorkItems.updateItem("B", "W1", {
          status: "dropped",
          result: { text: "duplicate" },
        });
        yield* WorkItems.updateItem("B", "W1", { status: "worker on it" });
        held.delete("A");
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(
          sent.filter((s) => s.threadId === "A"),
          [],
        );

        // A thread dropping its own item, or William's, wakes nobody.
        yield* WorkItems.addItem("A", { title: "Own idea" });
        yield* WorkItems.updateItem("A", "W1", { status: "dropped" }, { strict: true });
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["B"],
        );
      }),
    ),
  );

  it.effect("another thread's dependent on a dropped item wakes once to replan", () =>
    withStore((_store, sent) =>
      Effect.gen(function* () {
        const dep = yield* WorkItems.addItem("A", { title: "Upstream PR", ownerThreadId: "B" });
        yield* WorkItems.addItem("C", { title: "Ship on top" });
        yield* WorkItems.updateItem(
          "C",
          "W1",
          { status: "blocked", blockedOn: [{ kind: "item", ref: dep.id }] },
          { strict: true },
        );
        yield* WorkItems.updateItem(
          "B",
          "W1",
          { status: "dropped", result: { text: "upstream rejected it" } },
          { strict: true },
        );
        yield* WorkItems.runDueWakes;
        const toC = sent.filter((s) => s.threadId === "C");
        assert.lengthOf(toC, 1);
        assert.include(toC[0]!.text, "Dependency dropped W1 Ship on top");
      }),
    ),
  );
});

describe("W81 external waits", () => {
  const TUE = Date.parse("2026-12-15T16:00:00Z");
  const plaid = {
    status: "blocked" as const,
    blockedOn: [{ kind: "person", ref: "Plaid Support", expect: "a secure upload route" }],
  };

  it.effect("a Friday deadline and a Tuesday follow-up both stay; restart sends one check", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-wait-"));
    const path = NodePath.join(dir, "items.sqlite");
    return withStore((_memory, sent) =>
      Effect.gen(function* () {
        WorkItems.setStoreForTests(new WorkItemStore(path));
        yield* TestClock.setTime(TUE - 2 * 86_400_000);
        yield* WorkItems.addItem("david", { title: "Plaid trial KYC" });
        const blocked = yield* WorkItems.updateItem(
          "david",
          "W1",
          { ...plaid, deadline: "2026-12-18", wakeAt: TUE },
          { strict: true },
        );
        assert.strictEqual(blocked.deadline, "2026-12-18");
        assert.strictEqual(blocked.wakeAt, TUE);
        assert.deepStrictEqual(blocked.blockedOn, [
          { kind: "person", ref: "Plaid Support", expect: "a secure upload route" },
        ]);

        // Restart before Tuesday, then reach it: one check, to the owner only.
        WorkItems.setStoreForTests(new WorkItemStore(path));
        yield* TestClock.setTime(TUE + 1000);
        yield* WorkItems.runDueWakes;
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(
          sent.map((s) => s.threadId),
          ["david"],
        );
        assert.include(sent[0]!.text, "Due W1 Plaid trial KYC");
        assert.include(sent[0]!.text, "check: Plaid Support for a secure upload route");
        assert.include(sent[0]!.text, "deadline 2026-12-18");
        const after = (yield* WorkItems.listItems("david", false))[0]!;
        assert.strictEqual(after.deadline, "2026-12-18");
      }),
    ).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  });

  it.effect("a reschedule, an early reply or completion cancels the obsolete check", () =>
    withStore((_store, sent) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TUE - 86_400_000);
        for (const title of ["Reschedule", "Early reply", "Completed"]) {
          yield* WorkItems.addItem("david", { title });
        }
        for (const ref of ["W1", "W2", "W3"]) {
          yield* WorkItems.updateItem("david", ref, { ...plaid, wakeAt: TUE }, { strict: true });
        }
        yield* WorkItems.updateItem("david", "W1", { wakeAt: TUE + 3 * 86_400_000 });
        const replied = yield* WorkItems.updateItem("david", "W2", { status: "worker on it" });
        assert.strictEqual(replied.wakeAt, null);
        yield* WorkItems.updateItem("david", "W3", { status: "done" });
        yield* TestClock.setTime(TUE + 1000);
        yield* WorkItems.runDueWakes;
        assert.deepStrictEqual(sent, []);
      }),
    ),
  );

  it.effect("a wait with no follow-up date needs it said, and is marked for the review", () =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* WorkItems.addItem("david", { title: "Evite details" });
        const refused = yield* Effect.flip(
          WorkItems.updateItem("david", "W1", plaid, { strict: true }),
        );
        assert.include(refused.message, "needs `wakeAt`");
        const undated = yield* WorkItems.updateItem("david", "W1", plaid, {
          strict: true,
          noCheckDate: true,
        });
        assert.isTrue(isUndatedExternalWait(undated));
        assert.strictEqual(store.queuedWakes().length, 0, "no chase, no prompt");
      }),
    ),
  );
});

describe("W87 one item per request, and uptake", () => {
  it.effect(
    "50 retries of one assignment across a restart make one item and one owner wake",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-event-"));
      const path = NodePath.join(dir, "items.sqlite");
      return withStore((_memory, sent) =>
        Effect.gen(function* () {
          WorkItems.setStoreForTests(new WorkItemStore(path));
          const ids = new Set<string>();
          for (let attempt = 0; attempt < 50; attempt++) {
            if (attempt === 25) WorkItems.setStoreForTests(new WorkItemStore(path));
            const item = yield* WorkItems.addItem("david", {
              title: "Draft the coach reminder",
              ownerThreadId: "epsa",
              eventId: "say:2026-12-15T07:30:coach-reminder",
              strict: true,
            });
            ids.add(item.id);
            if (attempt % 10 === 0) yield* WorkItems.runDueWakes;
          }
          yield* WorkItems.runDueWakes;
          assert.strictEqual(ids.size, 1);
          assert.deepStrictEqual(
            sent.map((s) => s.threadId),
            ["epsa"],
          );
          // The same words as a new request are a new item.
          const second = yield* WorkItems.addItem("david", {
            title: "Draft the coach reminder",
            ownerThreadId: "epsa",
            eventId: "say:2026-12-16T07:30:coach-reminder",
          });
          assert.notInclude([...ids], second.id);
          assert.lengthOf(yield* WorkItems.listItems("epsa", false), 2);
        }),
      ).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("delivery alone is not uptake; the owner's worker, wait, card or close is", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        const uptake = (ref: string) => Rules.presentItem(store.find(ref, "epsa")!).uptake;
        for (const title of ["Worker", "Wait", "Close", "Note only", "Card"]) {
          yield* WorkItems.addItem("david", { title, ownerThreadId: "epsa" });
        }
        yield* WorkItems.runDueWakes;
        assert.lengthOf(sent, 1, "delivered");
        assert.strictEqual(uptake("W1"), "not taken up");

        const owner = { strict: true, actor: "epsa" };
        yield* WorkItems.updateItem("epsa", "W1", { links: { workerThreadId: "w" } }, owner);
        yield* WorkItems.updateItem(
          "epsa",
          "W2",
          {
            status: "blocked",
            blockedOn: [{ kind: "person", ref: "Rob", expect: "his roster" }],
            wakeAt: 86_400_000,
          },
          owner,
        );
        yield* WorkItems.updateItem(
          "epsa",
          "W3",
          { status: "done", result: { text: "Sent", proven: "acknowledged" } },
          owner,
        );
        yield* WorkItems.updateItem("epsa", "W4", { note: "read it" }, owner);
        // The requester editing the item is not the owner taking it up.
        yield* WorkItems.updateItem(
          undefined,
          store.find("W5", "epsa")!.id,
          {
            links: { workerThreadId: "x" },
          },
          { strict: true, actor: "david" },
        );
        assert.match(uptake("W1") ?? "", /^taken up /u);
        assert.match(uptake("W2") ?? "", /^taken up /u);
        assert.match(Rules.presentItem(store.find("W3", "epsa")!).uptake ?? "", /^taken up /u);
        assert.strictEqual(uptake("W4"), "not taken up");
        assert.strictEqual(uptake("W5"), "not taken up");
        yield* WorkItems.askOnItem("epsa", "W5", { needs: "input" });
        assert.match(uptake("W5") ?? "", /^taken up /u);
        // William's own items have no uptake to track.
        yield* WorkItems.addItem("epsa", { title: "Own" });
        assert.isUndefined(uptake("W6"));
      }),
    ),
  );
});

describe("W88 a close carries proof of the outcome", () => {
  it.effect(
    "a bare close is refused; a proven one closes once and tells the requester its scope",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-items-proof-"));
      const path = NodePath.join(dir, "items.sqlite");
      return withStore((_memory, sent) =>
        Effect.gen(function* () {
          WorkItems.setStoreForTests(new WorkItemStore(path));
          const item = yield* WorkItems.addItem("personal", {
            title: "Stage the pause-control build",
            ownerThreadId: "worker",
          });
          yield* WorkItems.runDueWakes;
          const owner = { strict: true, actor: "worker" };
          const bare = yield* Effect.flip(
            WorkItems.updateItem("worker", "W1", { status: "done" }, owner),
          );
          assert.include(bare.message, "`proven`");
          assert.include(bare.message, "a staged build is `staged`, not `live`");
          const noEvidence = yield* Effect.flip(
            WorkItems.updateItem(
              "worker",
              "W1",
              { status: "done", result: { text: "Staged", proven: "staged" } },
              owner,
            ),
          );
          assert.include(noEvidence.message, "`evidence`");
          assert.strictEqual(
            (yield* WorkItems.listItems("worker", false))[0]?.status,
            "worker on it",
          );
          yield* WorkItems.runDueWakes;
          assert.lengthOf(sent, 1, "a refused close wakes no one");

          yield* WorkItems.updateItem(
            "worker",
            "W1",
            {
              status: "done",
              result: {
                text: "Build staged in slot b",
                proven: "staged",
                evidence: "t3_personal_server.py build: slot b 56818d20e3 ready",
              },
            },
            owner,
          );
          // Restart before delivery: the requester still gets one wake with the proven scope only.
          WorkItems.setStoreForTests(new WorkItemStore(path));
          yield* WorkItems.runDueWakes;
          yield* WorkItems.runDueWakes;
          const toRequester = sent.filter((s) => s.threadId === "personal");
          assert.lengthOf(toRequester, 1);
          assert.include(
            toRequester[0]!.text,
            `Done ${item.id} Stage the pause-control build · staged: Build staged in slot b (evidence: t3_personal_server.py build: slot b 56818d20e3 ready)`,
          );
          assert.notInclude(toRequester[0]!.text, "live");
        }),
      ).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("decisions, drops, acknowledgments, legacy items and outside jobs need no proof", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const owner = { strict: true, actor: "a" };
        for (const title of ["Ack", "Drop", "Decided"]) yield* WorkItems.addItem("a", { title });
        yield* WorkItems.updateItem(
          "a",
          "W1",
          { status: "done", result: { text: "Replied to Rob", proven: "acknowledged" } },
          owner,
        );
        yield* WorkItems.updateItem("a", "W2", { status: "dropped" }, owner);
        // A decision William answered closes on his answer, by the card's path.
        yield* WorkItems.askOnItem("a", "W3", { needs: "input" });
        const asked = store.find("W3", "a")!;
        yield* WorkItems.closeDecision("a", { itemId: asked.id, revision: asked.revision }, "Yes");
        assert.strictEqual(store.find("W3", "a")?.status, "done");

        // Outside jobs (the CLI, not strict) close as before; items from before the rule are
        // covered in WorkItemStore.test.ts.
        const job = store.add({ ownerThreadId: "a", requester: "ea-jobs", title: "Job" }, 1);
        yield* WorkItems.updateItem("a", "W4", { status: "done" });
        assert.strictEqual(store.get(job.id)?.status, "done");
      }),
    ),
  );
});

describe("W82 pausing is a drop with a vault pointer", () => {
  it.effect("W14 and W15 pause quietly, resume by reopening or by a linked new item", () =>
    withStore((store, sent) =>
      Effect.gen(function* () {
        const DAY = 86_400_000;
        const owner = { strict: true, actor: "david" };
        const someday = {
          text: "Paused by William Dec 8; the idea lives in ! GTD/5 - Someday-Maybe.md (soccer phone prototypes).",
        };
        const refs = [
          { kind: "project", ref: "soccer - coach sub app reliability and small roster workflow" },
        ];
        for (const title of [
          "One-handed substitution flow",
          "Phone board inspector",
          "Coach handbook",
        ]) {
          yield* WorkItems.addItem("david", { title, wakeAt: DAY, vaultRefs: refs });
        }
        for (const ref of ["W1", "W2"]) {
          yield* WorkItems.updateItem("david", ref, { status: "dropped", result: someday }, owner);
        }
        // No daily nag, no auto-resume: a week of wake checks sends nothing for the paused two.
        for (let day = 1; day <= 7; day++) {
          yield* TestClock.setTime(day * DAY + 1);
          yield* WorkItems.runDueWakes;
        }
        assert.deepStrictEqual(
          sent.map((s) => s.text.includes("Coach handbook")),
          [true],
          "only the unrelated open item in the same project woke",
        );
        assert.deepStrictEqual(
          (yield* WorkItems.listItems("david", true)).map((item) => [item.ref, item.status]),
          [
            ["W1", "dropped"],
            ["W2", "dropped"],
            ["W3", "worker on it"],
          ],
        );

        // Resume W1 by reopening: same id, history kept, the next revision.
        const paused = store.find("W1", "david")!;
        const reopened = yield* WorkItems.updateItem(
          "david",
          "W1",
          { status: "worker on it" },
          owner,
        );
        assert.strictEqual(reopened.id, paused.id);
        assert.strictEqual(reopened.revision, paused.revision + 1);
        assert.strictEqual(reopened.result?.text, someday.text);
        // Resume W2 as a new item that links it.
        const fresh = yield* WorkItems.addItem("david", {
          title: "Phone board inspector, round two",
          links: { resumes: "W2" },
        });
        assert.strictEqual(fresh.links.resumes, store.find("W2", "david")!.id);
        const notPaused = yield* Effect.flip(
          WorkItems.addItem("david", { title: "x", links: { resumes: "W3" } }),
        );
        assert.include(notPaused.message, "no dropped item (it is worker on it)");
      }),
    ),
  );
});
